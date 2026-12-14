import type { AgentRegistry } from "../../agents/registry.js";
import type { RoleName, RuntimeConfig } from "../../config/schema.js";
import { runDetached } from "../../runtime/detached.js";
import { KeyedSerialQueue } from "../../runtime/semaphore.js";
import { defaultScopeForRole } from "../../runtime/tool-registry.js";
import {
  measureOtherOperation,
  type MetricsStore,
} from "../../store/metrics-store.js";
import type {
  CommentEditTaskRow,
  DocumentBindingRow,
  SqliteStore,
} from "../../store/sqlite-store.js";
import { buildFeishuDocStyleGuidance } from "./feishu-doc-style.js";
import type { LarkCliClient } from "./lark-cli-client.js";

export class DocCommentEditService {
  private readonly docQueue = new KeyedSerialQueue();
  private polling = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: SqliteStore,
    private readonly larkCli: LarkCliClient,
    private readonly agents: AgentRegistry,
    private readonly notifyFn?: (params: {
      runId: string;
      fileToken: string;
      summary: string;
    }) => Promise<void>,
    private readonly metricsStore?: MetricsStore,
  ) {}

  startPolling(): void {
    if (this.timer) return;
    const intervalMs = this.config.concurrency.comment_poll_interval_ms || 45_000;
    this.timer = setInterval(() => {
      runDetached("comment-poll", () => this.pollAllBoundDocuments());
    }, intervalMs);
    this.timer.unref?.();
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private getAllBotOpenIds(): Set<string> {
    const ids = new Set<string>();
    for (const bot of Object.values(this.config.feishu.bots)) {
      if (bot.open_id) ids.add(bot.open_id);
    }
    return ids;
  }

  async pollAllBoundDocuments(): Promise<{ polled: number; enqueued: number }> {
    if (this.polling) return { polled: 0, enqueued: 0 };
    this.polling = true;
    let polled = 0;
    let enqueued = 0;

    try {
      const docs = this.store.listActiveDocumentBindings(14);
      const botOpenIds = this.getAllBotOpenIds();

      for (const doc of docs) {
        polled += 1;
        const run = this.store.getWorkflowRun(doc.run_id);
        const cwd = run?.workspace_dir || this.config.server.workspace_root;
        const role = doc.author_role as RoleName;
        const comments = await this.larkCli.listUnresolvedComments(
          role,
          doc.file_token,
          cwd,
        );
        this.store.touchDocumentPollTime(doc.file_token);

        let docHasNewTask = false;
        for (const c of comments) {
          // Bot self-reply loop prevention
          if (botOpenIds.has(c.userId)) continue;
          if (this.store.isCommentHandled(doc.file_token, c.commentId)) continue;

          const { inserted } = this.store.enqueueCommentEditTask({
            id: `ce_${doc.file_token}_${c.commentId}`,
            file_token: doc.file_token,
            run_id: doc.run_id,
            author_role: doc.author_role,
            comment_id: c.commentId,
            comment_text: c.text,
            requester_open_id:
              c.userId || run?.requester_open_id || this.config.feishu.owner_open_id,
          });
          if (inserted) {
            enqueued += 1;
            docHasNewTask = true;
            this.store.markCommentHandled(doc.file_token, c.commentId, "queued_edit");
          }
        }

        if (docHasNewTask) {
          runDetached(`drain-doc:${doc.file_token}`, () =>
            this.drainDocumentQueue(doc.file_token),
          );
        }
      }
    } finally {
      this.polling = false;
    }

    return { polled, enqueued };
  }

  /**
   * Enforces strict per-document FIFO serial execution of comment edits.
   */
  async drainDocumentQueue(fileToken: string): Promise<{ processed: number }> {
    return this.docQueue.enqueue(fileToken, async () => {
      const binding = this.store.getDocumentBinding(fileToken);
      if (!binding) return { processed: 0 };

      const completedSummaries: string[] = [];
      let processed = 0;

      while (true) {
        const queued = this.store
          .listQueuedCommentEdits(fileToken)
          .filter((t) => t.status === "queued");
        if (queued.length === 0) break;

        const task = queued[0];
        if (!task) break;
        processed += 1;
        await this.executeSingleCommentEdit(binding, task, completedSummaries);
      }

      if (completedSummaries.length > 0 && this.notifyFn) {
        await this.notifyFn({
          runId: binding.run_id,
          fileToken: binding.file_token,
          summary: [
            `✅ **文档评论改稿队列已完成**（${binding.title}）`,
            ...completedSummaries.map((s, i) => `${i + 1}. ${s}`),
            `📄 文档链接：${binding.url}`,
          ].join("\n"),
        });
      }

      return { processed };
    });
  }

  async recoverPendingQueues(): Promise<void> {
    // Reset any tasks left in 'running' state by a crash back to 'queued' so they can be re-drained
    const resetCount = this.store.resetRunningCommentEditsToQueued();
    if (resetCount > 0) {
      console.log(
        `[DocCommentEditService] Reset ${resetCount} stale running comment edit task(s) to queued`,
      );
    }
    const pending = this.store.listQueuedCommentEdits();
    const tokens = Array.from(new Set(pending.map((p) => p.file_token)));
    for (const token of tokens) {
      runDetached(`recover-doc:${token}`, () => this.drainDocumentQueue(token));
    }
  }

  private async executeSingleCommentEdit(
    binding: DocumentBindingRow,
    task: CommentEditTaskRow,
    completedSummaries: string[],
  ): Promise<void> {
    const run = this.store.getWorkflowRun(binding.run_id);
    const cwd = run?.workspace_dir || this.config.server.workspace_root;
    const role = binding.author_role as RoleName;

    this.store.updateCommentEditTask(task.id, "running");

    try {
      const currentDoc = await measureOtherOperation(
        this.metricsStore,
        {
          name: "feishu_doc_fetch",
          runId: binding.run_id,
          stage: "comment_edit",
          role,
        },
        () =>
          this.larkCli
            .fetchDocumentContent(role, binding.file_token, cwd)
            .catch(() => ""),
      );

      const scope = defaultScopeForRole(role, cwd, {
        scopedDocToken: binding.file_token,
        commentEditMode: true,
      });

      const editRes = await this.agents.getByRole(role).run({
        label: `comment-edit:${binding.file_token}:${task.comment_id}`,
        runId: binding.run_id,
        stage: "comment_edit",
        scope,
        workspaceDir: cwd,
        systemPrompt: [
          `你是文档 ${binding.title}（token=${binding.file_token}）的责任作者（${role}）。`,
          "你当前处于【受控单文档评论处理模式】：只能查看/修改这一篇绑定文档与该任务工作区。",
          "请先语义判断用户这条评论的真实意图：",
          "1. **无需修改文档**（例如纯礼貌确认/赞许“收到、好的、写得不错、LGTM、👍”，或仅提出简单疑问而未要求改稿）：",
          "   直接只输出一行 `NO_CHANGE: <给评论者的简短友好回复或解答>`，严禁输出文档正文！",
          "2. **需要修订文档**（指出错误、要求补充、调整结构、润色、补图或改写）：",
          "   输出修订后的完整文档正文（保持飞书原生 XML 格式），并在最后附一行 `SUMMARY: <一句话修改摘要>`。",
          "",
          buildFeishuDocStyleGuidance("comment_edit", binding.title),
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: [
              `=== 当前在线文档内容 ===\n${currentDoc.slice(0, 60_000)}`,
              `=== 用户评论内容 (comment_id=${task.comment_id}) ===\n${task.comment_text}`,
            ].join("\n\n"),
          },
        ],
      });

      const trimmedOut = editRes.text.trim();
      const noChangeMatch = trimmedOut.match(/^NO_CHANGE:\s*([\s\S]+)$/i);
      if (noChangeMatch) {
        const ackReply = noChangeMatch[1]?.trim() || "👌 收到确认。";
        await this.larkCli.replyToComment(
          role,
          binding.file_token,
          task.comment_id,
          ackReply,
          cwd,
        );
        this.store.updateCommentEditTask(task.id, "done", `NO_CHANGE: ${ackReply.slice(0, 120)}`);
        return;
      }

      const summaryMatch = trimmedOut.match(/SUMMARY:\s*(.+)$/im);
      const summary =
        summaryMatch?.[1]?.trim() ||
        `已根据评论「${task.comment_text.slice(0, 30)}」完成在线文档更新`;
      const updatedBody = trimmedOut.replace(/\n*SUMMARY:\s*.+$/im, "").trim();

      if (updatedBody) {
        await measureOtherOperation(
          this.metricsStore,
          {
            name: "feishu_doc_publish",
            runId: binding.run_id,
            stage: "comment_edit",
            role,
          },
          () =>
            this.larkCli.publishOrUpdateTaskDocument({
              runId: binding.run_id,
              projectName: run?.project_name || binding.title,
              docType: binding.doc_type,
              authorRole: role,
              content: updatedBody,
              workspaceDir: cwd,
            }),
        );
      }

      await measureOtherOperation(
        this.metricsStore,
        {
          name: "feishu_comment_reply",
          runId: binding.run_id,
          stage: "comment_edit",
          role,
        },
        () =>
          this.larkCli.replyToComment(
            role,
            binding.file_token,
            task.comment_id,
            `✅ 已完成修改：${summary}`,
            cwd,
          ),
      );

      this.store.updateCommentEditTask(task.id, "done", summary);
      completedSummaries.push(summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.updateCommentEditTask(task.id, "failed", msg);
      await this.larkCli
        .replyToComment(
          role,
          binding.file_token,
          task.comment_id,
          `⚠️ 改稿执行异常：${msg.slice(0, 200)}`,
          cwd,
        )
        .catch(() => {});
    }
  }
}
