import type { AgentRegistry } from "../../agents/registry.js";
import type { RoleName, RuntimeConfig } from "../../config/schema.js";
import { runDetached } from "../../runtime/detached.js";
import { KeyedSerialQueue } from "../../runtime/semaphore.js";
import { defaultScopeForRole } from "../../runtime/tool-registry.js";
import type {
  CommentEditTaskRow,
  DocumentBindingRow,
  SqliteStore,
} from "../../store/sqlite-store.js";
import { buildFeishuDocStyleGuidance } from "./feishu-doc-style.js";
import type { LarkCliClient } from "./lark-cli-client.js";

const PURE_ACK_COMMENT_RE =
  /^(?:收到|好的|ok|okay|lgtm|赞|不错|同意|可以|辛苦了|谢谢|thx|thanks|👍|👌)[!！。\s~]*$/i;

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

          if (PURE_ACK_COMMENT_RE.test(c.text)) {
            await this.larkCli.replyToComment(
              role,
              doc.file_token,
              c.commentId,
              "👌 收到确认。",
              cwd,
            );
            this.store.markCommentHandled(doc.file_token, c.commentId, "ack");
            continue;
          }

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
            await this.larkCli.replyToComment(
              role,
              doc.file_token,
              c.commentId,
              "📝 已采纳修改意见，已加入文档串行改稿队列，完成后将在此回复摘要。",
              cwd,
            );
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
      const currentDoc = await this.larkCli
        .fetchDocumentContent(role, binding.file_token, cwd)
        .catch(() => "");

      const scope = defaultScopeForRole(role, cwd, {
        scopedDocToken: binding.file_token,
        commentEditMode: true,
      });

      const editRes = await this.agents.getByRole(role).run({
        label: `comment-edit:${binding.file_token}:${task.comment_id}`,
        scope,
        workspaceDir: cwd,
        systemPrompt: [
          `你是文档 ${binding.title}（token=${binding.file_token}）的责任作者（${role}）。`,
          "你当前处于【受控单文档评论改稿模式】：只能修改这一篇绑定文档与该任务工作区。",
          "请根据用户评论意见输出修订后的完整文档正文（保持飞书原生 XML 格式），并在最后附一行 `SUMMARY: <一句话修改摘要>`。",
          "",
          buildFeishuDocStyleGuidance("comment_edit", binding.title),
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: [
              `=== 当前在线文档内容 ===\n${currentDoc.slice(0, 60_000)}`,
              `=== 用户评论修改意见 (comment_id=${task.comment_id}) ===\n${task.comment_text}`,
            ].join("\n\n"),
          },
        ],
      });

      const summaryMatch = editRes.text.match(/SUMMARY:\s*(.+)$/im);
      const summary =
        summaryMatch?.[1]?.trim() ||
        `已根据评论「${task.comment_text.slice(0, 30)}」完成在线文档更新`;
      const updatedBody = editRes.text.replace(/\n*SUMMARY:\s*.+$/im, "").trim();

      if (updatedBody) {
        await this.larkCli.publishOrUpdateTaskDocument({
          runId: binding.run_id,
          projectName: run?.project_name || binding.title,
          docType: binding.doc_type,
          authorRole: role,
          content: updatedBody,
          workspaceDir: cwd,
        });
      }

      await this.larkCli.replyToComment(
        role,
        binding.file_token,
        task.comment_id,
        `✅ 已完成修改：${summary}`,
        cwd,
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
