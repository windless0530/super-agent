import fs from "node:fs";
import path from "node:path";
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
  WorkflowRunRow,
} from "../../store/sqlite-store.js";
import { buildFeishuDocStyleGuidance } from "./feishu-doc-style.js";
import type { LarkCliClient } from "./lark-cli-client.js";

export interface ChatDocumentEditParams {
  binding: DocumentBindingRow;
  instruction: string;
  /** Which bot the user talked to (`commander`, `planner`, `spec_writer`, etc.) */
  sourceRole: RoleName;
  /**
   * When true (already routed by SA-先知 as `edit_doc`), the author executes the document revision directly.
   * When false (direct chat with SA-方案-导师/SA-研发-导师), the same single LLM call decides NO_CHANGE (pure Q&A) vs edit.
   */
  forceEdit?: boolean;
  attachmentPaths?: string[];
  intentStylePrompt?: string;
}

export interface ChatDocumentEditResult {
  changed: boolean;
  replyText: string;
  summary?: string;
  docUrl: string;
  fileToken: string;
}

export class DocCommentEditService {
  private readonly docQueue = new KeyedSerialQueue();
  private polling = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly config: RuntimeConfig;
  private readonly store: SqliteStore;
  private readonly larkCli: LarkCliClient;
  private readonly agents: AgentRegistry;
  private readonly notifyFn?: (params: {
    runId: string;
    fileToken: string;
    summary: string;
  }) => Promise<void>;
  private readonly metricsStore?: MetricsStore;

  constructor(
    config: RuntimeConfig,
    store: SqliteStore,
    larkCli: LarkCliClient,
    agents: AgentRegistry,
    notifyFn?: (params: {
      runId: string;
      fileToken: string;
      summary: string;
    }) => Promise<void>,
    metricsStore?: MetricsStore,
  ) {
    this.config = config;
    this.store = store;
    this.larkCli = larkCli;
    this.agents = agents;
    this.notifyFn = notifyFn;
    this.metricsStore = metricsStore;
  }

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

  private readLocalDraftFallback(
    run: WorkflowRunRow | undefined,
    binding: DocumentBindingRow,
  ): string {
    const ws = run?.workspace_dir;
    if (!ws) return "";
    const candidates =
      binding.doc_type === "research"
        ? [
            path.join(ws, "research", "final-plan.md"),
            path.join(ws, "research", "round-3-plan.md"),
            path.join(ws, "research", "round-2-plan.md"),
            path.join(ws, "research", "round-1-plan.md"),
          ]
        : binding.doc_type === "spec"
          ? [path.join(ws, "dev", "spec-lock.md")]
          : [];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const content = fs.readFileSync(p, "utf8").trim();
          if (content) return content;
        }
      } catch {
        // ignore read error
      }
    }
    return "";
  }

  private syncLocalDraftMirror(
    run: WorkflowRunRow | undefined,
    binding: DocumentBindingRow,
    updatedBody: string,
  ): void {
    const ws = run?.workspace_dir;
    if (!ws || !updatedBody.trim()) return;
    try {
      if (binding.doc_type === "research") {
        const researchDir = path.join(ws, "research");
        fs.mkdirSync(researchDir, { recursive: true });
        fs.writeFileSync(path.join(researchDir, "final-plan.md"), updatedBody, "utf8");
        const cpPath = path.join(researchDir, "research-state.json");
        if (fs.existsSync(cpPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(cpPath, "utf8")) as Record<string, unknown>;
            parsed.draftMarkdown = updatedBody;
            parsed.updatedAt = new Date().toISOString();
            fs.writeFileSync(cpPath, JSON.stringify(parsed, null, 2), "utf8");
          } catch {
            // ignore malformed checkpoint
          }
        }
      } else if (binding.doc_type === "spec") {
        const devDir = path.join(ws, "dev");
        fs.mkdirSync(devDir, { recursive: true });
        fs.writeFileSync(path.join(devDir, "spec-lock.md"), updatedBody, "utf8");
      }
    } catch {
      // non-fatal mirror error
    }
  }

  /**
   * Executes a chat-initiated document revision (via SA-先知 or SA-方案-导师/SA-研发-导师)
   * on the EXACT same per-document FIFO serial queue as Feishu document comments.
   */
  async applyChatDocumentEdit(
    params: ChatDocumentEditParams,
  ): Promise<ChatDocumentEditResult> {
    const { binding } = params;
    return this.docQueue.enqueue(binding.file_token, async () => {
      const run = this.store.getWorkflowRun(binding.run_id);
      const cwd = run?.workspace_dir || this.config.server.workspace_root;
      const role = (binding.author_role || "planner") as RoleName;

      let currentDoc = await measureOtherOperation(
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
      if (!currentDoc.trim()) {
        currentDoc = this.readLocalDraftFallback(run, binding);
      }

      const existingAttachments = (params.attachmentPaths ?? []).filter((p) =>
        Boolean(p && fs.existsSync(p)),
      );
      const addDirs =
        existingAttachments.length > 0
          ? Array.from(new Set(existingAttachments.map((p) => path.dirname(p))))
          : undefined;

      const scope = defaultScopeForRole(role, cwd, {
        scopedDocToken: binding.file_token,
        commentEditMode: true,
      });

      const modeInstructions = params.forceEdit
        ? [
            "用户已在对话中明确要求对这篇已发布文档进行整体/局部修改，请基于当前在线文档最新正文，充分落实用户的全部修改意见（可按需检索补充事实，保持已有有效内容与飞书原生 XML 格式）。",
            "1. **若确实需要修订文档（绝大多数情况）**：直接输出修订后的完整飞书原生 XML 文档正文（禁止输出前导寒暄），并在最后另起一行附 `SUMMARY: <一句话修改摘要>`。",
            "2. **仅当用户意见完全无需改稿或仅作确认时**：直接只输出一行 `NO_CHANGE: <简短友好中文回复>`。",
          ]
        : [
            "你当前处于【受控单文档对话处理模式】（与飞书文档评论处理同源）：只能查看/修改这一篇绑定文档与该任务工作区。",
            "请先语义判断用户这条对话消息的真实意图：",
            "1. **无需修改文档**（例如仅针对文档细节提问咨询、闲聊确认、赞许“写得不错/收到”，未要求改动文档内容）：",
            "   直接只输出一行 `NO_CHANGE: <基于文档与任务事实的简明准确中文回复>`，严禁输出文档正文！",
            "2. **需要整体或局部修改文档**（要求调整结构/篇幅/文风、增删章节、重写段落、补图、润色、修正数据/错误等）：",
            "   基于当前在线文档最新正文完成修订（可按需使用检索工具补充硬证据），直接输出修订后的完整飞书原生 XML 文档正文（禁止前导寒暄），并在最后另起一行附 `SUMMARY: <一句话修改摘要>`。",
          ];

      const editRes = await this.agents.getByRole(role).run({
        label: `chat-doc-edit:${binding.run_id}:${binding.file_token}`,
        runId: binding.run_id,
        stage: "comment_edit",
        scope,
        workspaceDir: cwd,
        addDirs,
        systemPrompt: [
          `你是文档 ${binding.title}（token=${binding.file_token}）的责任作者（${role}）。`,
          ...modeInstructions,
          "严禁自行调用 `lark-cli docs +create` 另建重复文档——系统会自动将你输出的正文原地更新到原文档！",
          ...(params.intentStylePrompt ? ["", params.intentStylePrompt] : []),
          "",
          buildFeishuDocStyleGuidance("comment_edit", binding.title),
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: [
              `任务编号：${binding.run_id}｜文档标题：${binding.title}`,
              run?.prompt ? `任务原始需求：\n${run.prompt.slice(0, 1200)}` : "",
              `=== 当前在线文档最新正文 ===\n${currentDoc.slice(0, 80_000) || "（未能拉取在线正文，请结合工作区草稿与指令重构完整文档）"}`,
              existingAttachments.length > 0
                ? `=== 本轮用户附带参考文件 ===\n${existingAttachments.map((p, i) => `${i + 1}. ${p}`).join("\n")}`
                : "",
              `=== 用户对话指令（来源：${params.sourceRole}） ===\n${params.instruction}`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
      });

      const trimmedOut = editRes.text.trim();
      const noChangeMatch = trimmedOut.match(/^NO_CHANGE:\s*([\s\S]+)$/i);
      if (noChangeMatch) {
        const replyText = noChangeMatch[1]?.trim() || "👌 已收到。";
        return {
          changed: false,
          replyText,
          docUrl: binding.url,
          fileToken: binding.file_token,
        };
      }

      const summaryMatch = trimmedOut.match(/SUMMARY:\s*(.+)$/im);
      const summary =
        summaryMatch?.[1]?.trim() ||
        `已根据对话意见「${params.instruction.slice(0, 30)}」完成在线文档更新`;
      const updatedBody = trimmedOut.replace(/\n*SUMMARY:\s*.+$/im, "").trim();

      let finalUrl = binding.url;
      if (updatedBody) {
        const pub = await measureOtherOperation(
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
        finalUrl = pub.url || binding.url;
        this.syncLocalDraftMirror(run, binding, updatedBody);
      }

      const replyText = [
        `✅ **已按对话要求原地更新文档**（${binding.title}）`,
        `- **修改摘要**：${summary}`,
        `- **文档链接**：${finalUrl}`,
      ].join("\n");

      return {
        changed: true,
        replyText,
        summary,
        docUrl: finalUrl,
        fileToken: binding.file_token,
      };
    });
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
        this.syncLocalDraftMirror(run, binding, updatedBody);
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
