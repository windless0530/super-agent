import crypto from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import type { DevDeliveryGate } from "../../collaboration/dev-delivery.js";
import type { DevelopmentOrchestrator } from "../../collaboration/orchestrator.js";
import {
  extractRepoHintFromText,
  type RepoProvisioner,
} from "../../collaboration/repo-provisioner.js";
import type { ResearchWorkflow } from "../../collaboration/research-workflow.js";
import { loadFeishuBotCredentials } from "../../config/loader.js";
import {
  ALL_ROLES,
  type BotCredentials,
  type RoleName,
  type RuntimeConfig,
} from "../../config/schema.js";
import type { AgentRegistry } from "../../agents/registry.js";
import { AgentAbortError } from "../../agents/types.js";
import { runDetached } from "../../runtime/detached.js";
import type { Semaphore } from "../../runtime/semaphore.js";
import type {
  ArbitrationRow,
  DashboardStatus,
  OutboxMessageRow,
  SqliteStore,
  StageDecisionKind,
  WorkflowKind,
  WorkflowRunRow,
} from "../../store/sqlite-store.js";
import {
  buildIntentContract,
  IntentClarifier,
  isExplicitSkipClarification,
  type ClarificationQuestion,
} from "./intent-clarifier.js";
import {
  deriveProjectName,
  routeBoundThreadMessage,
  routeNewIntent,
  stripUrlsAndMentions,
} from "./intent-router.js";
import type { LarkCliClient } from "./lark-cli-client.js";

export interface FeishuInboundEvent {
  eventId: string;
  botRole: RoleName;
  chatId: string;
  chatType?: string;
  messageId: string;
  rootId?: string | null;
  parentId?: string | null;
  senderOpenId: string;
  senderUnionId?: string;
  text: string;
  mentions?: Array<{ openId: string; name?: string }>;
  raw?: unknown;
}

export interface FeishuCardAction {
  actionValue: Record<string, unknown>;
  operatorOpenId: string;
  operatorUnionId?: string;
  openMessageId?: string;
  openChatId?: string;
}

export interface FeishuBotRuntime {
  role: RoleName;
  creds: BotCredentials;
  client: lark.Client;
  wsClient?: lark.WSClient;
  connected: boolean;
  cardCallbackReady: boolean;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function assertFeishuOk(res: unknown, context: string): void {
  const rec = asRecord(res);
  if (rec && typeof rec.code === "number" && rec.code !== 0) {
    throw new Error(`${context} failed: code=${rec.code} msg=${String(rec.msg ?? "")}`);
  }
}

export function shouldRenderAsRichPost(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n")) return true;
  return /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/|^#{1,6}\s|^\s*[-*]\s)/m.test(
    trimmed,
  );
}

/**
 * Normalizes Markdown text for Feishu `post` rich-text (`{"tag": "md"}`) rendering:
 * - Maps H1 -> H4 and H2..H6 -> H5 per Feishu IM post markdown rules
 * - Ensures blank lines around headings and compresses excessive blank lines
 * - Closes any dangling fenced code blocks left by excerpt truncation
 */
export function normalizeMarkdownForFeishuPost(rawMarkdown: string): string {
  const lines = rawMarkdown.replace(/\r\n/g, "\n").split("\n");
  const hasH1 = lines.some((l) => /^#\s+/.test(l));
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch?.[1] && headingMatch[2]) {
        const level = headingMatch[1].length;
        const normalizedHashes = hasH1
          ? level === 1
            ? "####"
            : "#####"
          : level <= 2
            ? "####"
            : "#####";
        if (out.length > 0 && out[out.length - 1]?.trim() !== "") {
          out.push("");
        }
        out.push(`${normalizedHashes} ${headingMatch[2].trim()}`);
        out.push("");
        continue;
      }
    }

    out.push(line);
  }

  if (inFence) {
    out.push("```");
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Builds a Feishu `msg_type: "post"` rich-text payload (`zh_cn.title` + `md` block).
 * When no explicit `title` is provided on a multi-line message, promotes a concise
 * first line (non-list/non-fence, <= 64 chars) into the native bold post title.
 */
export function buildFeishuPostPayload(
  rawText: string,
  opts?: { title?: string; rolePrefix?: string },
): {
  zh_cn: {
    title?: string;
    content: Array<Array<{ tag: "md"; text: string }>>;
  };
} {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  let title = opts?.title?.trim() || "";
  let body = cleaned;

  if (!title && cleaned.includes("\n")) {
    const lines = cleaned.split("\n");
    const firstIdx = lines.findIndex((l) => l.trim().length > 0);
    const firstLine = firstIdx >= 0 ? (lines[firstIdx]?.trim() ?? "") : "";
    const rest = firstIdx >= 0 ? lines.slice(firstIdx + 1).join("\n").trim() : "";
    const looksLikeTitle =
      firstLine.length > 0 &&
      firstLine.length <= 64 &&
      rest.length > 0 &&
      !/^(?:[-*+]\s|\d+\.\s|```|>|\|)/.test(firstLine);

    if (looksLikeTitle) {
      title = firstLine
        .replace(/^#{1,6}\s+/, "")
        .replace(/^\*\*(.+)\*\*$/, "$1")
        .replace(/[：:]\s*$/, "")
        .trim();
      body = rest;
    }
  }

  if (opts?.rolePrefix) {
    title = title ? `${opts.rolePrefix} ${title}` : opts.rolePrefix;
  }

  const mdText = normalizeMarkdownForFeishuPost(body || cleaned);
  const zhCn: {
    title?: string;
    content: Array<Array<{ tag: "md"; text: string }>>;
  } = {
    content: [[{ tag: "md", text: mdText }]],
  };
  if (title) {
    zhCn.title = title;
  }
  return { zh_cn: zhCn };
}

function mergeMetadataJson(
  existingJson: string | null | undefined,
  patch: Record<string, unknown>,
): string {
  let base: Record<string, unknown> = {};
  if (existingJson) {
    try {
      const parsed = asRecord(JSON.parse(existingJson));
      if (parsed) base = { ...parsed };
    } catch {
      // ignore corrupt metadata
    }
  }
  return JSON.stringify({ ...base, ...patch });
}

export class FeishuChannel {
  private readonly bots = new Map<RoleName, FeishuBotRuntime>();
  private readonly reconnectTimers = new Map<RoleName, ReturnType<typeof setTimeout>>();
  private readonly decisionLocks = new Set<string>();
  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private drainingOutbox = false;
  private stopped = false;

  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: SqliteStore,
    private readonly workflowSemaphore: Semaphore,
    private readonly agents: AgentRegistry,
    private readonly clarifier: IntentClarifier,
    private readonly researchWorkflow: ResearchWorkflow,
    private readonly devOrchestrator: DevelopmentOrchestrator,
    private readonly repoProvisioner: RepoProvisioner,
    private readonly deliveryGate: DevDeliveryGate,
    private readonly larkCli: LarkCliClient,
  ) {}

  getBotStatuses(): Record<
    string,
    {
      appId: string;
      openId: string;
      displayName: string;
      connected: boolean;
      cardCallbackReady: boolean;
    }
  > {
    const out: Record<
      string,
      {
        appId: string;
        openId: string;
        displayName: string;
        connected: boolean;
        cardCallbackReady: boolean;
      }
    > = {};
    for (const role of ALL_ROLES) {
      const cfg = this.config.feishu.bots[role];
      const rt = this.bots.get(role);
      out[role] = {
        appId: cfg.app_id,
        openId: rt?.creds.open_id || cfg.open_id,
        displayName: cfg.display_name,
        connected: Boolean(rt?.connected),
        cardCallbackReady: Boolean(rt?.cardCallbackReady),
      };
    }
    return out;
  }

  async start(): Promise<void> {
    const credsMap = loadFeishuBotCredentials(this.config);

    for (const role of ALL_ROLES) {
      const creds = credsMap[role];
      if (!creds) {
        console.warn(
          `[FeishuChannel] No credentials found for role=${role}, skipping WS connection.`,
        );
        continue;
      }

      const client = new lark.Client({
        appId: creds.app_id,
        appSecret: creds.app_secret,
        appType: lark.AppType.SelfBuild,
        domain: lark.Domain.Feishu,
      });

      const rt: FeishuBotRuntime = {
        role,
        creds,
        client,
        connected: false,
        cardCallbackReady: false,
      };
      this.bots.set(role, rt);

      // Auto-discover open_id via /open-apis/bot/v3/info if not configured
      if (!creds.open_id) {
        try {
          const infoRaw: unknown = await client.request({
            method: "GET",
            url: "/open-apis/bot/v3/info",
          });
          const info = asRecord(infoRaw);
          const botObj = asRecord(info?.bot) ?? asRecord(asRecord(info?.data)?.bot);
          const discovered = botObj?.open_id;
          if (typeof discovered === "string" && discovered) {
            creds.open_id = discovered;
            this.config.feishu.bots[role].open_id = discovered;
          }
        } catch {
          // non-fatal
        }
      }

      this.startWsForBot(rt, 0);
    }

    // Start ordered outbox delivery loop
    this.outboxTimer = setInterval(() => {
      runDetached("outbox-drain", () => this.drainOutbox());
    }, this.config.concurrency.outbox_poll_interval_ms || 2000);
    this.outboxTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const rt of this.bots.values()) {
      try {
        const ws = rt.wsClient as unknown as { close?: () => void } | undefined;
        ws?.close?.();
      } catch {
        // ignore
      }
      rt.connected = false;
    }
  }

  private startWsForBot(rt: FeishuBotRuntime, attempt = 0): void {
    if (this.stopped) return;
    const prevTimer = this.reconnectTimers.get(rt.role);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.reconnectTimers.delete(rt.role);
    }

    const handlers: Record<string, (data: unknown) => Promise<unknown>> = {
      "im.message.receive_v1": async (dataRaw: unknown) => {
        const data = asRecord(dataRaw);
        const msg = asRecord(data?.message);
        const sender = asRecord(data?.sender);
        const senderId = asRecord(sender?.sender_id);
        if (!msg?.message_id) return;
        if (sender?.sender_type === "app") return; // ignore bot messages

        const text = parseFeishuMessageText(
          String(msg.message_type || ""),
          String(msg.content || ""),
        );
        const mentions = Array.isArray(msg.mentions)
          ? msg.mentions.map((mRaw) => {
              const m = asRecord(mRaw);
              const mId = asRecord(m?.id);
              return {
                openId: String(mId?.open_id || ""),
                name: typeof m?.name === "string" ? m.name : undefined,
              };
            })
          : [];

        await this.handleInboundEvent({
          eventId: String(data?.event_id || `${rt.role}:${String(msg.message_id)}`),
          botRole: rt.role,
          chatId: String(msg.chat_id || ""),
          chatType: typeof msg.chat_type === "string" ? msg.chat_type : undefined,
          messageId: String(msg.message_id),
          rootId: msg.root_id ? String(msg.root_id) : null,
          parentId: msg.parent_id ? String(msg.parent_id) : null,
          senderOpenId: String(senderId?.open_id || ""),
          senderUnionId: senderId?.union_id ? String(senderId.union_id) : undefined,
          text,
          mentions,
          raw: dataRaw,
        });
      },
    };

    if (rt.role === "commander") {
      handlers["card.action.trigger"] = async (dataRaw: unknown) => {
        rt.cardCallbackReady = true;
        try {
          const data = asRecord(dataRaw);
          const actionObj = asRecord(data?.action);
          const opObj = asRecord(data?.operator);
          const ctxObj = asRecord(data?.context);
          return await this.handleCardAction({
            actionValue: asRecord(actionObj?.value) ?? {},
            operatorOpenId: String(opObj?.open_id || ""),
            operatorUnionId: opObj?.union_id ? String(opObj.union_id) : undefined,
            openMessageId:
              typeof ctxObj?.open_message_id === "string"
                ? ctxObj.open_message_id
                : undefined,
            openChatId:
              typeof ctxObj?.open_chat_id === "string" ? ctxObj.open_chat_id : undefined,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[FeishuChannel] card.action.trigger error: ${msg}`);
          return {
            toast: { type: "error", content: `操作处理失败：${msg.slice(0, 120)}` },
          };
        }
      };
    }

    const dispatcher = new lark.EventDispatcher({}).register(
      handlers as Parameters<lark.EventDispatcher["register"]>[0],
    );
    const wsClient = new lark.WSClient({
      appId: rt.creds.app_id,
      appSecret: rt.creds.app_secret,
      domain: lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.error,
    });
    rt.wsClient = wsClient;

    wsClient
      .start({ eventDispatcher: dispatcher })
      .then(() => {
        rt.connected = true;
        if (rt.role === "commander") {
          rt.cardCallbackReady = true;
        }
      })
      .catch((err: unknown) => {
        rt.connected = false;
        const backoffMs = Math.min(60_000, 5_000 * Math.pow(2, Math.min(attempt, 4)));
        console.warn(
          `[FeishuChannel] WSClient connect error for role=${rt.role} (attempt ${attempt + 1}, retry in ${Math.round(backoffMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!this.stopped) {
          const timer = setTimeout(() => {
            this.reconnectTimers.delete(rt.role);
            this.startWsForBot(rt, attempt + 1);
          }, backoffMs);
          timer.unref?.();
          this.reconnectTimers.set(rt.role, timer);
        }
      });
  }

  private isOwnerAuthorized(openId?: string, unionId?: string): boolean {
    const cfgUnion = this.config.feishu.owner_union_id;
    const cfgOpen = this.config.feishu.owner_open_id;
    if (!cfgUnion && !cfgOpen) return true;
    if (cfgUnion && unionId) {
      return unionId === cfgUnion;
    }
    if (cfgOpen && openId) {
      return openId === cfgOpen;
    }
    return false;
  }

  // =========================================================================
  // Inbound Message Handling (also callable via POST /api/feishu/replay & E2E)
  // =========================================================================
  async handleInboundEvent(
    evt: FeishuInboundEvent,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    // 1. Owner whitelist authentication (cross-app union_id preferred, open_id fallback)
    if (!this.isOwnerAuthorized(evt.senderOpenId, evt.senderUnionId)) {
      return { accepted: false, reason: "non_owner_ignored" };
    }

    // 2. Deduplicate immediately into inbox_events
    const { inserted } = this.store.recordInboxEvent({
      event_id: evt.eventId,
      source: "feishu_ws",
      bot_role: evt.botRole,
      chat_id: evt.chatId,
      message_id: evt.messageId,
      root_id: evt.rootId ?? null,
      parent_id: evt.parentId ?? null,
      sender_open_id: evt.senderOpenId,
      text_content: evt.text,
      raw_json: JSON.stringify(evt.raw ?? evt),
    });
    if (!inserted) {
      return { accepted: false, reason: "duplicate_event" };
    }

    // 3. Check if message belongs to an already-bound task (Thread A or any stage Worker Group)
    const rootKey = evt.rootId || evt.messageId;
    const boundRun = this.store.findRunByChannel(evt.chatId, rootKey);

    if (boundRun) {
      const isWorkerGroup = this.isWorkerGroupChat(boundRun, evt.chatId);
      const mentions = evt.mentions ?? [];

      // In Worker Group: if user @mentions a specific non-commander bot, respond under that bot's persona
      if (isWorkerGroup && evt.botRole !== "commander") {
        const myOpenId = this.config.feishu.bots[evt.botRole]?.open_id;
        const mentionedMe =
          Boolean(myOpenId) && mentions.some((m) => m.openId === myOpenId);
        if (mentionedMe) {
          await this.addReactionGet(evt.botRole, evt.messageId);
          runDetached(`contextual-qa:${boundRun.run_id}:${evt.botRole}`, () =>
            this.handleContextualQa(evt.botRole, boundRun, evt.text, evt.messageId),
          );
          this.store.updateInboxStatus(evt.eventId, "done");
          return { accepted: true, runId: boundRun.run_id };
        }
        this.store.updateInboxStatus(evt.eventId, "ignored");
        return { accepted: false, reason: "other_bot_mentioned" };
      }

      // In Worker Group: if user explicitly @mentions another worker bot (and NOT commander), commander yields
      if (isWorkerGroup && evt.botRole === "commander" && mentions.length > 0) {
        const commanderOpenId = this.config.feishu.bots.commander?.open_id;
        const otherWorkerOpenIds = new Set(
          ALL_ROLES.filter((r) => r !== "commander")
            .map((r) => this.config.feishu.bots[r]?.open_id)
            .filter((id): id is string => Boolean(id)),
        );
        const mentionedCommander =
          Boolean(commanderOpenId) && mentions.some((m) => m.openId === commanderOpenId);
        const mentionedOtherWorker = mentions.some((m) => otherWorkerOpenIds.has(m.openId));
        if (mentionedOtherWorker && !mentionedCommander) {
          this.store.updateInboxStatus(evt.eventId, "ignored");
          return { accepted: false, reason: "other_bot_mentioned" };
        }
      }

      // Non-commander bot in Thread A (not worker group) should ignore
      if (!isWorkerGroup && evt.botRole !== "commander") {
        this.store.updateInboxStatus(evt.eventId, "ignored");
        return { accepted: false, reason: "thread_a_non_commander" };
      }

      // Owned by this bot -> instant native `Get` reaction ACK before any LLM call
      await this.addReactionGet(evt.botRole, evt.messageId);

      const pendingArb = this.store.findPendingArbitrationForRun(boundRun.run_id);
      const pendingClar = this.store.getWaitingClarificationForRun(boundRun.run_id);
      const pendingSetup = this.store.getPendingDevSetup(boundRun.run_id);

      const boundRoute = routeBoundThreadMessage({
        rawText: evt.text,
        run: boundRun,
        pendingArbitrationId: pendingArb?.id,
        pendingClarificationId: pendingClar?.id,
        hasPendingDevSetup: Boolean(pendingSetup),
      });

      this.store.updateInboxStatus(evt.eventId, "processing");
      await this.dispatchBoundRoute(boundRun, boundRoute, evt);
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true, runId: boundRun.run_id };
    }

    // Only commander accepts new unbound task dispatches
    if (evt.botRole !== "commander") {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "unbound_non_commander" };
    }

    // Commander accepted new unbound message -> instant native `Get` reaction ACK
    await this.addReactionGet(evt.botRole, evt.messageId);

    // 5. Unbound thread: backfill root message history from inbox_events
    const history = evt.rootId
      ? this.store.getThreadInboxHistory(evt.chatId, evt.rootId)
      : [];
    const route = routeNewIntent(evt.text, history);

    if (route.action === "greeting") {
      this.enqueueReply("commander", evt.messageId, route.replyHint, null, 10);
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true };
    }

    // 6. Summarize a concise ≤20-char task title via commander (with fast fallback)
    const summarizedTitle = await this.summarizeProjectTitle(route.effectivePrompt);

    // 7. Create workflow run and bind Thread A
    const run = this.createRunAndBindThread({
      prompt: route.effectivePrompt,
      projectName: summarizedTitle,
      kind: route.kind,
      chatId: evt.chatId,
      rootMessageId: rootKey,
    });

    this.store.updateInboxStatus(evt.eventId, "done");

    // 7. Non-intrusive pre-dispatch intent clarification
    const assessment = await this.clarifier.assess({
      prompt: route.effectivePrompt,
      kind: route.kind,
      workspaceDir: run.workspace_dir,
      currentRound: 0,
    });

    if (assessment.needsClarification && assessment.questions.length > 0) {
      const clarId = `clar_${run.run_id}_r1`;
      this.store.upsertPendingClarification({
        id: clarId,
        run_id: run.run_id,
        chat_id: evt.chatId,
        root_message_id: rootKey,
        round: 1,
        questions_json: JSON.stringify(assessment.questions),
        defaults_json: JSON.stringify(
          assessment.questions.map((q) => ({ id: q.id, default: q.recommendedDefault })),
        ),
      });
      this.store.updateWorkflowRun(run.run_id, {
        status: "等待澄清",
        phase: "clarification_round_1",
      });
      const msg = this.clarifier.formatClarificationMessage(
        run.run_id,
        1,
        assessment.questions,
      );
      this.enqueueReply("commander", evt.messageId, msg, run.run_id, 5);
      return { accepted: true, runId: run.run_id };
    }

    // Clear intent -> freeze contract & dispatch immediately
    const contract = buildIntentContract({
      prompt: route.effectivePrompt,
      kind: route.kind,
    });
    this.store.updateWorkflowRun(run.run_id, { intent_contract: contract });
    await this.launchDispatchedRun(run.run_id, evt.messageId);
    return { accepted: true, runId: run.run_id };
  }

  createRunAndBindThread(params: {
    prompt: string;
    projectName?: string;
    kind: WorkflowKind;
    chatId?: string | null;
    rootMessageId?: string | null;
    repoUrl?: string | null;
  }): WorkflowRunRow {
    const runId = this.store.nextRunId();
    const workspaceDir = this.repoProvisioner.getTaskWorkspaceDir(runId);
    const projectName = params.projectName || deriveProjectName(params.prompt);
    const repoHint = params.repoUrl ?? extractRepoHintFromText(params.prompt);
    const initialStatus: DashboardStatus =
      params.kind === "development" ? "研发中" : "调研中";

    const run = this.store.createWorkflowRun({
      run_id: runId,
      project_name: projectName,
      kind: params.kind,
      status: initialStatus,
      phase: params.kind === "development" ? "dev_queued" : "research_queued",
      prompt: params.prompt,
      intent_contract: null,
      workspace_dir: workspaceDir,
      repo_url: repoHint,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: params.chatId ?? null,
      thread_a_root_msg_id: params.rootMessageId ?? null,
      worker_chat_id: null,
      current_round: 0,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    if (params.chatId && params.rootMessageId) {
      this.store.bindChannel({
        id: `bind_ta_${runId}`,
        run_id: runId,
        binding_type: "thread_a",
        chat_id: params.chatId,
        root_message_id: params.rootMessageId,
      });
    }

    return run;
  }

  async summarizeProjectTitle(prompt: string): Promise<string> {
    const fallback = deriveProjectName(prompt);
    if (fallback.length <= 16 && prompt.trim().length <= 24) {
      return fallback;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    timer.unref?.();
    try {
      const res = await this.agents.getByRole("commander").run({
        label: "summarize-project-title",
        systemPrompt:
          "将用户任务需求概括为一个精炼的中文任务标题，严格不超过 20 个字，不要带引号、标点或前缀解释，只输出标题本身。",
        messages: [{ role: "user", content: prompt.slice(0, 1200) }],
        workspaceDir: this.config.server.workspace_root,
        signal: controller.signal,
      });
      const candidate = res.text
        .replace(/[\r\n"“”'‘’《》【】[\]]+/g, "")
        .replace(/^标题[:：]\s*/, "")
        .trim();
      if (candidate.length >= 2) {
        return candidate.length > 20 ? candidate.slice(0, 20) : candidate;
      }
    } catch {
      // fallback cleanly
    } finally {
      clearTimeout(timer);
    }
    return fallback;
  }

  getStageChatId(
    run: WorkflowRunRow,
    stage: "research" | "development",
  ): string | null {
    try {
      const meta = run.metadata_json ? asRecord(JSON.parse(run.metadata_json)) : null;
      const key = stage === "research" ? "research_chat_id" : "dev_chat_id";
      const val = meta?.[key];
      if (typeof val === "string" && val) return val;
    } catch {
      // ignore
    }
    return null;
  }

  private isWorkerGroupChat(run: WorkflowRunRow, chatId: string): boolean {
    if (!chatId) return false;
    return (
      run.worker_chat_id === chatId ||
      this.getStageChatId(run, "research") === chatId ||
      this.getStageChatId(run, "development") === chatId
    );
  }

  private async ensureStageWorkerGroup(
    runId: string,
    stage: "research" | "development",
    replyToMessageId?: string | null,
  ): Promise<string | null> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return null;

    const existing = this.getStageChatId(run, stage);
    if (existing) return existing;

    const groupName = formatWorkerGroupName(stage, run.run_id, run.project_name);
    const createdChatId = await this.createStageWorkerTopicGroup(run, stage, groupName);
    if (createdChatId) {
      const key = stage === "research" ? "research_chat_id" : "dev_chat_id";
      this.store.updateWorkflowRun(runId, {
        worker_chat_id: createdChatId,
        metadata_json: mergeMetadataJson(run.metadata_json, { [key]: createdChatId }),
      });
      this.store.bindChannel({
        id: `bind_wg_${stage}_${runId}`,
        run_id: runId,
        binding_type: "worker_group",
        chat_id: createdChatId,
        root_message_id: "",
      });
    }

    const targetMsg = replyToMessageId || run.thread_a_root_msg_id;
    const card = buildDispatchCard({
      runId: run.run_id,
      projectName: run.project_name,
      kind: stage === "research" ? "research" : "development",
      groupName,
      workerChatId: createdChatId,
      dashboardUrl: `${this.config.server.public_url}/?q=${encodeURIComponent(run.run_id)}`,
    });

    if (targetMsg) {
      this.store.enqueueOutbox({
        id: `ob_card_${stage}_${runId}_${Date.now()}`,
        idempotency_key: `dispatch_card:${stage}:${runId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "card",
        target_id: targetMsg,
        payload_json: JSON.stringify(card),
        priority: 5,
        depends_on_id: null,
      });
    } else if (this.config.feishu.owner_open_id) {
      this.store.enqueueOutbox({
        id: `ob_dmcard_${stage}_${runId}_${Date.now()}`,
        idempotency_key: `dispatch_dm_card:${stage}:${runId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "dm_card",
        target_id: this.config.feishu.owner_open_id,
        payload_json: JSON.stringify(card),
        priority: 5,
        depends_on_id: null,
      });
    }

    await this.drainOutbox();
    return createdChatId;
  }

  async launchDispatchedRun(
    runId: string,
    replyToMessageId?: string | null,
  ): Promise<void> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;

    const initialStage: "research" | "development" =
      run.kind === "development" ? "development" : "research";
    await this.ensureStageWorkerGroup(runId, initialStage, replyToMessageId);

    // Run workflow asynchronously under global workflow semaphore
    runDetached(`workflow:${runId}`, () =>
      this.workflowSemaphore.run(async () => {
        if (run.kind === "development") {
          await this.executeDevPhase(runId);
        } else {
          await this.executeResearchPhase(runId);
        }
      }),
    );
  }

  async executeResearchPhase(
    runId: string,
    humanRevisionInstruction?: string,
  ): Promise<void> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;

    const researchChatId = await this.ensureStageWorkerGroup(runId, "research");

    try {
      const result = await this.researchWorkflow.run({
        runId: run.run_id,
        projectName: run.project_name,
        prompt: run.prompt,
        intentContract: run.intent_contract,
        workspaceDir: run.workspace_dir,
        humanRevisionInstruction,
        onRoleMessage: async (role, msg) => {
          if (researchChatId) {
            this.enqueueChat(role, researchChatId, msg, runId, 15);
            await this.drainOutbox();
          }
        },
      });

      // Publish or update Feishu research document in-place
      let docUrl = run.research_doc_url || "";
      try {
        const pub = await this.larkCli.publishOrUpdateTaskDocument({
          runId: run.run_id,
          projectName: run.project_name,
          docType: "research",
          authorRole: "planner",
          content: result.finalMarkdown,
          workspaceDir: run.workspace_dir,
        });
        if (pub.url) docUrl = pub.url;
      } catch (err) {
        console.warn(`[ResearchPhase] Doc publish fallback warning: ${String(err)}`);
      }

      // Check conditional combo: research_then_development
      if (
        run.kind === "research_then_development" &&
        result.consensusReached &&
        !result.hasBlockingOpenQuestions
      ) {
        this.store.updateWorkflowRun(runId, {
          research_doc_url: docUrl || null,
          status: "研发中",
          phase: "auto_transition_to_dev",
        });
        if (run.thread_a_root_msg_id) {
          this.enqueueReply(
            "commander",
            run.thread_a_root_msg_id,
            `✅ **调研已达成一致且无阻塞项（${runId}）**\n📄 方案文档：${docUrl || "已生成于本地工作区"}\n🚀 按组合指令自动转入研发阶段（将严格执行 Spec 评审与分支门禁）。`,
            runId,
            10,
          );
        }
        await this.executeDevPhase(runId, result.finalMarkdown);
        return;
      }

      // Transition atomically to 调研待验收 with interactive acceptance card (manual confirm/reject buttons)
      const latestRun = this.store.getWorkflowRun(runId) ?? run;
      const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(run.run_id)}`;
      const acceptanceCard = buildStageAcceptanceCard({
        stage: "research",
        runId: run.run_id,
        projectName: run.project_name,
        summaryLines: [
          result.consensusReached
            ? `✅ **SA-方案-导师** 与 **SA-方案-圣裁** 已在第 ${result.roundsExecuted} 轮达成一致。`
            : `⚠️ 满 ${result.roundsExecuted} 轮仍有未决分歧，已在文档末尾保留「未决分歧」待您拍板。`,
          result.openQuestions.length > 0
            ? `📌 **待决项**：${result.openQuestions.map((q) => `${q.id}${q.blocking ? "[BLOCKING]" : ""}`).join("、")}`
            : "📌 **待决项**：无阻塞项",
          docUrl
            ? `📄 **方案文档**：[打开飞书方案文档](${docUrl})`
            : `📁 **本地产物**：\`${run.workspace_dir}/research/final-plan.md\``,
          "💡 请点击下方按钮手动确认验收或驳回（也可在文档内评论自动改稿）。",
        ],
        docUrl: docUrl || undefined,
        dashboardUrl,
      });

      if (researchChatId) {
        this.store.enqueueOutbox({
          id: `ob_res_grp_card_${runId}_${Date.now()}`,
          idempotency_key: `research_ready_grp_card:${runId}:r${result.roundsExecuted}:${Date.now()}`,
          run_id: runId,
          bot_role: "commander",
          target_type: "chat_card",
          target_id: researchChatId,
          payload_json: JSON.stringify(acceptanceCard),
          priority: 11,
          depends_on_id: null,
        });
      }

      const auditCtx = {
        triggerSource: "research_workflow",
        actor: "planner",
        reason: result.consensusReached
          ? `调研第 ${result.roundsExecuted} 轮达成一致，等待人工验收`
          : `调研满 ${result.roundsExecuted} 轮未决，提交人工验收拍板`,
      };

      if (latestRun.thread_a_root_msg_id) {
        this.store.transitionStageWithOutbox(
          runId,
          {
            status: "调研待验收",
            phase: "research_awaiting_acceptance",
            research_doc_url: docUrl || null,
          },
          {
            id: `ob_res_done_${runId}_${Date.now()}`,
            idempotency_key: `research_ready_card:${runId}:r${result.roundsExecuted}:${Date.now()}`,
            run_id: runId,
            bot_role: "commander",
            target_type: "card",
            target_id: latestRun.thread_a_root_msg_id,
            payload_json: JSON.stringify(acceptanceCard),
            priority: 10,
            depends_on_id: null,
          },
          auditCtx,
        );
      } else if (this.config.feishu.owner_open_id) {
        this.store.transitionStageWithOutbox(
          runId,
          {
            status: "调研待验收",
            phase: "research_awaiting_acceptance",
            research_doc_url: docUrl || null,
          },
          {
            id: `ob_res_dm_${runId}_${Date.now()}`,
            idempotency_key: `research_ready_dm_card:${runId}:r${result.roundsExecuted}:${Date.now()}`,
            run_id: runId,
            bot_role: "commander",
            target_type: "dm_card",
            target_id: this.config.feishu.owner_open_id,
            payload_json: JSON.stringify(acceptanceCard),
            priority: 10,
            depends_on_id: null,
          },
          auditCtx,
        );
      } else {
        this.store.updateWorkflowRun(
          runId,
          {
            status: "调研待验收",
            phase: "research_awaiting_acceptance",
            research_doc_url: docUrl || null,
          },
          auditCtx,
        );
      }
      await this.drainOutbox();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.stopped || (err instanceof AgentAbortError && /shutting down/i.test(msg))) {
        console.log(
          `[FeishuChannel] Research workflow ${runId} interrupted by service shutdown; keeping status for resume.`,
        );
        return;
      }
      const latest = this.store.getWorkflowRun(runId) ?? run;
      this.store.updateWorkflowRun(runId, {
        status: "调研失败",
        phase: "research_failed",
        metadata_json: mergeMetadataJson(latest.metadata_json, { lastError: msg }),
      });
      if (run.thread_a_root_msg_id) {
        this.enqueueReply(
          "commander",
          run.thread_a_root_msg_id,
          `❌ 调研执行失败（${runId}）：${msg.slice(0, 300)}`,
          runId,
          10,
        );
      }
    }
  }

  async executeDevPhase(
    runId: string,
    researchMarkdown?: string | null,
    opts?: { startFromPhase?: "phase1" | "phase2"; humanDecisionNote?: string },
  ): Promise<void> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;

    const devChatId = await this.ensureStageWorkerGroup(runId, "development");

    try {
      const res = await this.devOrchestrator.run({
        runId: run.run_id,
        projectName: run.project_name,
        prompt: run.prompt,
        intentContract: run.intent_contract,
        researchMarkdown,
        repoHint: run.repo_url,
        workspaceDir: run.workspace_dir,
        startFromPhase: opts?.startFromPhase,
        humanDecisionNote: opts?.humanDecisionNote,
        onRoleMessage: async (role, msg) => {
          if (devChatId) {
            this.enqueueChat(role, devChatId, msg, runId, 15);
            await this.drainOutbox();
          }
        },
        onArbitrationCreated: async (arbId, phase, summary) => {
          const card = buildArbitrationCard(run.run_id, arbId, phase, summary);
          if (run.thread_a_root_msg_id) {
            this.store.enqueueOutbox({
              id: `ob_arb_${arbId}`,
              idempotency_key: `arb_card:${arbId}`,
              run_id: runId,
              bot_role: "commander",
              target_type: "card",
              target_id: run.thread_a_root_msg_id,
              payload_json: JSON.stringify(card),
              priority: 5,
              depends_on_id: null,
            });
          }
        },
      });

      if (res.status === "needs_repo_setup") {
        if (run.thread_a_root_msg_id) {
          this.enqueueReply(
            "commander",
            run.thread_a_root_msg_id,
            `📦 **研发前需要确认代码仓库（${runId}）**\n${res.setupReason}\n请直接在本话题回复目标仓库地址（如 \`windless0530/my-repo\` 或完整 Git URL），收到后自动继续。`,
            runId,
            8,
          );
        }
        return;
      }

      if (res.status === "suspended_arbitration") {
        return;
      }

      // Publish Spec & Acceptance Report docs in-place
      let specUrl = run.spec_doc_url || "";
      let accUrl = run.acceptance_doc_url || "";
      if (res.specMarkdown) {
        try {
          const pubSpec = await this.larkCli.publishOrUpdateTaskDocument({
            runId: run.run_id,
            projectName: run.project_name,
            docType: "spec",
            authorRole: "spec_writer",
            content: res.specMarkdown,
            workspaceDir: run.workspace_dir,
          });
          if (pubSpec.url) specUrl = pubSpec.url;
        } catch {
          // non-fatal
        }
      }
      if (res.acceptanceMarkdown) {
        try {
          const pubAcc = await this.larkCli.publishOrUpdateTaskDocument({
            runId: run.run_id,
            projectName: run.project_name,
            docType: "acceptance",
            authorRole: "developer",
            content: res.acceptanceMarkdown,
            workspaceDir: run.workspace_dir,
          });
          if (pubAcc.url) accUrl = pubAcc.url;
        } catch {
          // non-fatal
        }
      }

      this.store.updateWorkflowRun(runId, {
        spec_doc_url: specUrl || null,
        acceptance_doc_url: accUrl || null,
      });

      const latestDevRun = this.store.getWorkflowRun(runId) ?? run;
      if (res.delivery) {
        const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(runId)}`;
        const summaryText = this.deliveryGate.formatFeishuAcceptanceSummary(
          latestDevRun.project_name,
          res.delivery,
          accUrl,
        );
        const devAcceptanceCard = buildStageAcceptanceCard({
          stage: "development",
          runId: latestDevRun.run_id,
          projectName: latestDevRun.project_name,
          summaryLines: [
            summaryText,
            "💡 请点击下方按钮手动确认验收通过、打回返工或驳回。",
          ],
          docUrl: accUrl || undefined,
          previewUrl: res.delivery.previewUrl,
          dashboardUrl,
        });

        if (devChatId) {
          this.store.enqueueOutbox({
            id: `ob_dev_grp_card_${runId}_${Date.now()}`,
            idempotency_key: `dev_ready_grp_card:${runId}:${Date.now()}`,
            run_id: runId,
            bot_role: "commander",
            target_type: "chat_card",
            target_id: devChatId,
            payload_json: JSON.stringify(devAcceptanceCard),
            priority: 9,
            depends_on_id: null,
          });
        }
        if (latestDevRun.thread_a_root_msg_id) {
          this.store.enqueueOutbox({
            id: `ob_dev_card_${runId}_${Date.now()}`,
            idempotency_key: `dev_ready_card:${runId}:${Date.now()}`,
            run_id: runId,
            bot_role: "commander",
            target_type: "card",
            target_id: latestDevRun.thread_a_root_msg_id,
            payload_json: JSON.stringify(devAcceptanceCard),
            priority: 8,
            depends_on_id: null,
          });
        } else if (this.config.feishu.owner_open_id) {
          this.store.enqueueOutbox({
            id: `ob_dev_dm_${runId}_${Date.now()}`,
            idempotency_key: `dev_ready_dm_card:${runId}:${Date.now()}`,
            run_id: runId,
            bot_role: "commander",
            target_type: "dm_card",
            target_id: this.config.feishu.owner_open_id,
            payload_json: JSON.stringify(devAcceptanceCard),
            priority: 8,
            depends_on_id: null,
          });
        }
        await this.drainOutbox();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.stopped || (err instanceof AgentAbortError && /shutting down/i.test(msg))) {
        console.log(
          `[FeishuChannel] Dev workflow ${runId} interrupted by service shutdown; keeping status for resume.`,
        );
        return;
      }
      const latest = this.store.getWorkflowRun(runId) ?? run;
      this.store.updateWorkflowRun(runId, {
        status: "研发失败",
        phase: "dev_failed",
        metadata_json: mergeMetadataJson(latest.metadata_json, { lastError: msg }),
      });
      if (run.thread_a_root_msg_id) {
        this.enqueueReply(
          "commander",
          run.thread_a_root_msg_id,
          `❌ 研发流程失败（${runId}）：${msg.slice(0, 300)}`,
          runId,
          10,
        );
      }
    }
  }

  // =========================================================================
  // Bound Thread Actions, Arbitrations & Dashboard Stage Decisions
  // =========================================================================
  private async dispatchBoundRoute(
    run: WorkflowRunRow,
    route: ReturnType<typeof routeBoundThreadMessage>,
    evt: FeishuInboundEvent,
  ): Promise<void> {
    switch (route.action) {
      case "explicit_command": {
        if (route.command === "status") {
          const msg = [
            `📊 **任务进度｜${run.run_id} ${run.project_name}**`,
            `- 当前状态：${run.status}（${run.phase}，第 ${run.current_round} 轮）`,
            run.branch_name ? `- 开发分支：\`${run.branch_name}\`` : "",
            run.preview_url ? `- 体验环境：${run.preview_url}` : "",
            run.research_doc_url ? `- 方案文档：${run.research_doc_url}` : "",
            run.spec_doc_url ? `- Spec 文档：${run.spec_doc_url}` : "",
            run.acceptance_doc_url ? `- 验收文档：${run.acceptance_doc_url}` : "",
          ]
            .filter(Boolean)
            .join("\n");
          this.enqueueReply("commander", evt.messageId, msg, run.run_id, 5);
          return;
        }
        if (route.command === "cancel") {
          const nextStatus: DashboardStatus = run.status.startsWith("研发")
            ? "研发失败"
            : "调研失败";
          this.store.updateWorkflowRun(run.run_id, {
            status: nextStatus,
            phase: "cancelled_by_owner",
          });
          this.enqueueReply(
            "commander",
            evt.messageId,
            `🛑 已取消任务 ${run.run_id}（状态更新为 ${nextStatus}）。`,
            run.run_id,
            5,
          );
          return;
        }
        if (route.command === "start_dev") {
          const repoHint = extractRepoHintFromText(route.text) || run.repo_url;
          this.store.updateWorkflowRun(run.run_id, {
            kind: "development",
            status: "研发中",
            phase: "dev_starting",
            repo_url: repoHint,
          });
          this.enqueueReply(
            "commander",
            evt.messageId,
            `🚀 收到开工指令！正在为 ${run.run_id} 启动 SARA 两阶段研发工作流...`,
            run.run_id,
            5,
          );
          runDetached(`start-dev:${run.run_id}`, () =>
            this.workflowSemaphore.run(() => this.executeDevPhase(run.run_id)),
          );
          return;
        }
        return;
      }

      case "resolve_arbitration": {
        await this.resolveArbitration(
          route.arbitrationId,
          route.decisionText,
          evt.senderOpenId,
        );
        return;
      }

      case "answer_clarification": {
        const clar = this.store.getWaitingClarificationForRun(run.run_id);
        if (!clar) return;
        const questions = JSON.parse(clar.questions_json) as ClarificationQuestion[];
        const useDefaults = isExplicitSkipClarification(route.answerText);
        this.store.resolvePendingClarification(
          clar.id,
          useDefaults ? "skipped" : "resolved",
          JSON.stringify({ text: route.answerText }),
        );
        const contract = buildIntentContract({
          prompt: run.prompt,
          kind: run.kind,
          questions,
          userAnswers: route.answerText,
          usedDefaults: useDefaults,
        });
        this.store.updateWorkflowRun(run.run_id, {
          intent_contract: contract,
          status: run.kind === "development" ? "研发中" : "调研中",
          phase: "clarification_resolved",
        });
        await this.launchDispatchedRun(run.run_id, evt.messageId);
        return;
      }

      case "supply_repo_setup": {
        const repoHint = extractRepoHintFromText(route.repoHint) || route.repoHint;
        this.store.resolvePendingDevSetup(run.run_id, "resolved");
        this.store.updateWorkflowRun(run.run_id, {
          repo_url: repoHint,
          status: "研发中",
          phase: "dev_repo_supplied",
        });
        this.enqueueReply(
          "commander",
          evt.messageId,
          `✅ 已收到仓库配置 \`${repoHint}\`，正在恢复 ${run.run_id} 研发流程...`,
          run.run_id,
          8,
        );
        runDetached(`supply-repo:${run.run_id}`, () =>
          this.workflowSemaphore.run(() => this.executeDevPhase(run.run_id)),
        );
        return;
      }

      case "revise_research": {
        this.enqueueReply(
          "commander",
          evt.messageId,
          `🔄 收到方案修订指令，正在续跑 ${run.run_id} 调研工作流并原地更新原文档...`,
          run.run_id,
          8,
        );
        runDetached(`revise-research:${run.run_id}`, () =>
          this.workflowSemaphore.run(() =>
            this.executeResearchPhase(run.run_id, route.instruction),
          ),
        );
        return;
      }

      case "contextual_qa": {
        await this.handleContextualQa("commander", run, route.question, evt.messageId);
        return;
      }
    }
  }

  async resolveArbitration(
    arbitrationId: string,
    decision: string,
    decidedBy: string,
  ): Promise<{ ok: boolean; arbitration?: ArbitrationRow }> {
    const resolved = this.store.resolveArbitration(arbitrationId, decision, decidedBy);
    if (!resolved) return { ok: false };
    const run = this.store.getWorkflowRun(resolved.run_id);
    if (!run) return { ok: true, arbitration: resolved };

    if (/取消|终止|cancel|fail/i.test(decision)) {
      this.store.updateWorkflowRun(run.run_id, {
        status: "研发失败",
        phase: "arbitration_cancelled",
      });
    } else if (resolved.phase === "dev_phase1") {
      const startFromPhase = /批准|进入开发|通过/i.test(decision) ? "phase2" : "phase1";
      runDetached(`arb-resume:${run.run_id}`, () =>
        this.workflowSemaphore.run(() =>
          this.executeDevPhase(run.run_id, null, {
            startFromPhase,
            humanDecisionNote: `人工仲裁决定：${decision}`,
          }),
        ),
      );
    } else {
      runDetached(`arb-resume:${run.run_id}`, () =>
        this.workflowSemaphore.run(() =>
          this.executeDevPhase(run.run_id, null, {
            startFromPhase: "phase2",
            humanDecisionNote: `人工仲裁决定：${decision}`,
          }),
        ),
      );
    }

    if (run.thread_a_root_msg_id) {
      this.enqueueReply(
        "commander",
        run.thread_a_root_msg_id,
        `⚖️ 仲裁 ${arbitrationId} 已裁决：**${decision}**，流程已自动恢复执行。`,
        run.run_id,
        8,
      );
    }
    return { ok: true, arbitration: resolved };
  }

  async applyStageDecision(params: {
    runId: string;
    decision: StageDecisionKind;
    feedback?: string;
    repoUrl?: string;
    decidedBy: string;
    triggerSource?: string;
  }): Promise<WorkflowRunRow | undefined> {
    if (this.decisionLocks.has(params.runId)) {
      return this.store.getWorkflowRun(params.runId);
    }
    this.decisionLocks.add(params.runId);

    try {
      let scheduleFn: (() => void) | null = null;

      const updated = this.store.transaction(() => {
        const run = this.store.getWorkflowRun(params.runId);
        if (!run) return undefined;

        const isDevStage =
          run.status.startsWith("研发") || run.phase.startsWith("dev_");
        const stage: "research" | "development" =
          params.decision === "start_dev"
            ? "development"
            : isDevStage
              ? "development"
              : "research";

        // CAS idempotency guards: prevent duplicate concurrent workflows from double-clicks
        if (params.decision === "start_dev" && run.status === "研发中") {
          return run;
        }
        if (
          (params.decision === "rework" || params.decision === "reopen") &&
          ((stage === "research" && run.status === "调研中") ||
            (stage === "development" && run.status === "研发中"))
        ) {
          return run;
        }
        if (
          (params.decision === "approve" || params.decision === "override_approve") &&
          ((stage === "research" && run.status === "调研成功") ||
            (stage === "development" && run.status === "研发成功"))
        ) {
          return run;
        }

        const audit = {
          triggerSource: params.triggerSource || "dashboard",
          actor: params.decidedBy,
          reason: params.feedback || `阶段决策: ${params.decision}`,
          metadata: { stage, decision: params.decision },
        };

        this.store.recordStageReview({
          id: `rev_${run.run_id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          run_id: run.run_id,
          stage,
          decision: params.decision,
          feedback: params.feedback ?? null,
          decided_by: params.decidedBy,
        });

        if (params.decision === "approve" || params.decision === "override_approve") {
          const nextStatus: DashboardStatus =
            stage === "research" ? "调研成功" : "研发成功";
          return this.store.updateWorkflowRun(
            run.run_id,
            {
              status: nextStatus,
              phase:
                params.decision === "override_approve"
                  ? `${stage}_override_approved`
                  : `${stage}_approved`,
            },
            audit,
          );
        }

        if (params.decision === "fail") {
          const nextStatus: DashboardStatus =
            stage === "research" ? "调研失败" : "研发失败";
          return this.store.updateWorkflowRun(
            run.run_id,
            {
              status: nextStatus,
              phase: `${stage}_rejected`,
            },
            audit,
          );
        }

        if (params.decision === "start_dev") {
          const repoHint =
            params.repoUrl?.trim() ||
            extractRepoHintFromText(params.feedback || "") ||
            run.repo_url;
          const next = this.store.updateWorkflowRun(
            run.run_id,
            {
              kind: "development",
              status: "研发中",
              phase: "dev_starting",
              repo_url: repoHint,
            },
            audit,
          );
          scheduleFn = () =>
            runDetached(`decision-start-dev:${run.run_id}`, () =>
              this.workflowSemaphore.run(() => this.executeDevPhase(run.run_id)),
            );
          return next;
        }

        // rework or reopen
        const feedback =
          params.feedback?.trim() ||
          (params.decision === "reopen"
            ? "人工重开任务，请复核并继续完善"
            : "请根据验收反馈继续完善修改");

        if (stage === "research") {
          const next = this.store.updateWorkflowRun(
            run.run_id,
            {
              status: "调研中",
              phase:
                params.decision === "reopen" ? "research_reopened" : "research_rework",
            },
            audit,
          );
          scheduleFn = () =>
            runDetached(`decision-research:${run.run_id}`, () =>
              this.workflowSemaphore.run(() =>
                this.executeResearchPhase(run.run_id, feedback),
              ),
            );
          return next;
        } else {
          const next = this.store.updateWorkflowRun(
            run.run_id,
            {
              status: "研发中",
              phase: params.decision === "reopen" ? "dev_reopened" : "dev_rework",
            },
            audit,
          );
          scheduleFn = () =>
            runDetached(`decision-dev:${run.run_id}`, () =>
              this.workflowSemaphore.run(() =>
                this.executeDevPhase(run.run_id, null, {
                  startFromPhase: "phase2",
                  humanDecisionNote: `验收操作（${params.decision}）：${feedback}`,
                }),
              ),
            );
          return next;
        }
      });

      if (scheduleFn) {
        (scheduleFn as () => void)();
      }
      return updated;
    } finally {
      this.decisionLocks.delete(params.runId);
    }
  }

  async resolveFeishuDeepLink(
    runId: string,
    target: "thread" | "group",
  ): Promise<{
    ok: boolean;
    url: string;
    source: "lark_cli" | "fallback";
    threadId?: string;
    diagnostic?: string;
  }> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) {
      return { ok: false, url: "", source: "fallback", diagnostic: "run not found" };
    }
    return this.larkCli.resolveFeishuAppLink({
      target,
      chatId: target === "thread" ? run.thread_a_chat_id : run.worker_chat_id,
      rootMessageId: target === "thread" ? run.thread_a_root_msg_id : null,
      cwd: run.workspace_dir || this.config.server.workspace_root,
    });
  }

  async handleCardAction(action: FeishuCardAction): Promise<Record<string, unknown>> {
    if (!this.isOwnerAuthorized(action.operatorOpenId, action.operatorUnionId)) {
      return { toast: { type: "warning", content: "仅 Owner 可执行该操作" } };
    }
    const actor = action.operatorOpenId || action.operatorUnionId || "feishu_card";
    const kind = String(action.actionValue.action || "");

    if (kind === "resolve_arbitration") {
      try {
        await this.resolveArbitration(
          String(action.actionValue.arbitrationId || ""),
          String(action.actionValue.decision || ""),
          actor,
        );
        return { toast: { type: "success", content: "仲裁决定已生效，任务正在续跑" } };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { toast: { type: "error", content: `仲裁处理失败：${msg.slice(0, 120)}` } };
      }
    }

    if (kind === "stage_decision") {
      const runId = String(action.actionValue.runId || "");
      const rawDecision = String(action.actionValue.decision || "");
      const stage = action.actionValue.stage === "development" ? "development" : "research";
      const run = this.store.getWorkflowRun(runId);
      if (!run) {
        return { toast: { type: "error", content: `未找到任务 ${runId}` } };
      }

      const buildUpdatedCard = (targetRun: WorkflowRunRow, banner: string) => {
        const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(runId)}`;
        return buildStageAcceptanceCard({
          stage,
          runId,
          projectName: targetRun.project_name,
          summaryLines: [
            `**当前状态**：${targetRun.status}`,
            targetRun.research_doc_url && stage === "research"
              ? `📄 **方案文档**：[打开方案文档](${targetRun.research_doc_url})`
              : "",
            targetRun.acceptance_doc_url && stage === "development"
              ? `📄 **验收报告**：[打开验收报告](${targetRun.acceptance_doc_url})`
              : "",
          ].filter(Boolean),
          docUrl:
            (stage === "research"
              ? targetRun.research_doc_url
              : targetRun.acceptance_doc_url) || undefined,
          previewUrl: targetRun.preview_url || undefined,
          dashboardUrl,
          resolvedBanner: banner,
        });
      };

      let resolvedLabel = "";
      try {
        if (rawDecision === "approve_and_start_dev") {
          await this.applyStageDecision({
            runId,
            decision: "approve",
            feedback: "飞书卡片点击验收通过并启动研发",
            decidedBy: actor,
            triggerSource: "feishu_card",
          });
          await this.applyStageDecision({
            runId,
            decision: "start_dev",
            feedback: "飞书卡片一键启动研发",
            decidedBy: actor,
            triggerSource: "feishu_card",
          });
          resolvedLabel = "✅ 已确认验收通过，并已自动启动研发阶段";
        } else if (["approve", "rework", "fail"].includes(rawDecision)) {
          await this.applyStageDecision({
            runId,
            decision: rawDecision as StageDecisionKind,
            feedback:
              rawDecision === "approve"
                ? "飞书卡片手动确认验收通过"
                : rawDecision === "rework"
                  ? "飞书卡片点击打回返工，请按意见继续完善"
                  : "飞书卡片点击驳回",
            decidedBy: actor,
            triggerSource: "feishu_card",
          });
          resolvedLabel =
            rawDecision === "approve"
              ? "✅ 已手动确认：验收通过"
              : rawDecision === "rework"
                ? "🔄 已打回返工，团队正在继续修订"
                : "❌ 已驳回该阶段产物";
        } else {
          return { toast: { type: "warning", content: `不支持的操作: ${rawDecision}` } };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const latest = this.store.getWorkflowRun(runId) ?? run;
        const alreadyResolved =
          (stage === "research" &&
            ["调研成功", "调研失败", "研发中", "研发待验收", "研发成功", "研发失败"].includes(
              latest.status,
            )) ||
          (stage === "development" &&
            ["研发成功", "研发失败"].includes(latest.status));
        if (alreadyResolved) {
          const infoBanner = `ℹ️ 当前状态已是「${latest.status}」（已处理）`;
          return {
            toast: { type: "info", content: `任务当前已是「${latest.status}」，无需重复操作` },
            card: {
              type: "raw",
              data: buildUpdatedCard(latest, infoBanner),
            },
          };
        }
        return {
          toast: { type: "error", content: msg.slice(0, 120) },
        };
      }

      const updated = this.store.getWorkflowRun(runId) ?? run;
      return {
        toast: { type: "success", content: resolvedLabel },
        card: {
          type: "raw",
          data: buildUpdatedCard(updated, resolvedLabel),
        },
      };
    }

    return { toast: { type: "info", content: "操作已收到" } };
  }

  private async handleContextualQa(
    role: RoleName,
    run: WorkflowRunRow,
    question: string,
    replyToMessageId: string,
  ): Promise<void> {
    try {
      const res = await this.agents.getByRole(role).run({
        label: `contextual-qa:${run.run_id}`,
        systemPrompt: [
          `你是 ${this.config.feishu.bots[role].display_name}（${role}）。`,
          `当前上下文任务：${run.run_id}「${run.project_name}」，状态=${run.status}，分支=${run.branch_name || "无"}。`,
          "请基于当前任务事实简明回答用户问题。",
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: `任务原始需求：${run.prompt}\n\n用户追问：${stripUrlsAndMentions(question)}`,
          },
        ],
        workspaceDir: run.workspace_dir,
      });
      this.enqueueReply(role, replyToMessageId, res.text || "已收到。", run.run_id, 20);
    } catch (err) {
      this.enqueueReply(
        role,
        replyToMessageId,
        `回答异常：${err instanceof Error ? err.message : String(err)}`,
        run.run_id,
        20,
      );
    }
  }

  // =========================================================================
  // Feishu REST Primitives & Ordered Outbox Dispatcher
  // =========================================================================
  async addReactionGet(role: RoleName, messageId: string): Promise<void> {
    const bot = this.bots.get(role);
    if (!bot) return;
    try {
      await bot.client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: "Get" } },
      });
    } catch {
      // graceful degradation if bot lacks reaction permission
    }
  }

  async createStageWorkerTopicGroup(
    run: WorkflowRunRow,
    stage: "research" | "development",
    groupName: string,
  ): Promise<string | null> {
    const cmd = this.bots.get("commander");
    if (!cmd) return null;

    const stageRoles: RoleName[] =
      stage === "research"
        ? ["planner", "plan_reviewer"]
        : ["spec_writer", "developer", "dev_reviewer"];
    const botIds = stageRoles
      .map((r) => this.config.feishu.bots[r].app_id)
      .filter(Boolean);

    const baseData = {
      name: groupName,
      description: `Super Agent ${stage === "research" ? "研究" : "研发"}协作话题群 (${run.run_id})`,
      chat_mode: "topic" as const,
      chat_type: "private" as const,
      owner_id: this.config.feishu.owner_open_id || undefined,
      user_id_list: this.config.feishu.owner_open_id
        ? [this.config.feishu.owner_open_id]
        : [],
    };

    const finalizeCreatedGroup = async (
      chatId: string,
      needUserBotInvite: boolean,
    ): Promise<string> => {
      if (needUserBotInvite) {
        await this.larkCli
          .inviteBotsAsUser(chatId, botIds, run.workspace_dir)
          .catch(() => {});
      }
      const labelName =
        stage === "research"
          ? this.config.feishu.chat_group_labels?.research
          : this.config.feishu.chat_group_labels?.development;
      if (labelName) {
        const tagRes = await this.larkCli
          .assignChatToFeedGroupByName(chatId, labelName, run.workspace_dir)
          .catch((e: unknown) => ({
            ok: false,
            diagnostic: e instanceof Error ? e.message : String(e),
          }));
        if (!tagRes.ok && tagRes.diagnostic) {
          console.warn(
            `[FeishuChannel] Feed group tag "${labelName}" skipped for ${chatId}: ${tagRes.diagnostic}`,
          );
        }
      }
      return chatId;
    };

    try {
      const resp = await cmd.client.im.chat.create({
        params: { user_id_type: "open_id", set_bot_manager: true },
        data: { ...baseData, bot_id_list: botIds },
      });
      if (resp?.data?.chat_id) {
        return await finalizeCreatedGroup(String(resp.data.chat_id), false);
      }
      // Graceful personal-edition fallback when 230003 blocks bot-to-bot invite:
      // 1) Create true topic group with owner; 2) Try inviting stage bots via `--as user` (lark-cli)
      const fallbackResp = await cmd.client.im.chat.create({
        params: { user_id_type: "open_id", set_bot_manager: true },
        data: baseData,
      });
      const chatId = fallbackResp?.data?.chat_id;
      if (chatId) {
        return await finalizeCreatedGroup(String(chatId), true);
      }
      return null;
    } catch (err: unknown) {
      try {
        const fallbackResp = await cmd.client.im.chat.create({
          params: { user_id_type: "open_id", set_bot_manager: true },
          data: baseData,
        });
        const chatId = fallbackResp?.data?.chat_id;
        if (chatId) {
          return await finalizeCreatedGroup(String(chatId), true);
        }
      } catch {
        // log original error below
      }
      const errRec = asRecord(err);
      const errResp = asRecord(errRec?.response);
      console.warn(
        `[FeishuChannel] createStageWorkerTopicGroup failed: ${JSON.stringify(errResp?.data || (err instanceof Error ? err.message : err)).slice(0, 300)}`,
      );
      return null;
    }
  }

  enqueueReply(
    botRole: RoleName,
    messageId: string,
    text: string,
    runId: string | null,
    priority = 20,
  ): string {
    const id = `ob_${crypto.randomUUID()}`;
    return this.store.enqueueOutbox({
      id,
      idempotency_key: `reply:${botRole}:${messageId}:${crypto.createHash("sha1").update(text).digest("hex").slice(0, 12)}`,
      run_id: runId,
      bot_role: botRole,
      target_type: "reply",
      target_id: messageId,
      payload_json: JSON.stringify({ text }),
      priority,
      depends_on_id: null,
    });
  }

  enqueueChat(
    botRole: RoleName,
    chatId: string,
    text: string,
    runId: string | null,
    priority = 30,
  ): string {
    const id = `ob_${crypto.randomUUID()}`;
    return this.store.enqueueOutbox({
      id,
      idempotency_key: `chat:${botRole}:${chatId}:${crypto.createHash("sha1").update(text).digest("hex").slice(0, 12)}:${Math.floor(Date.now() / 5000)}`,
      run_id: runId,
      bot_role: botRole,
      target_type: "chat",
      target_id: chatId,
      payload_json: JSON.stringify({ text }),
      priority,
      depends_on_id: null,
    });
  }

  async drainOutbox(): Promise<number> {
    if (this.drainingOutbox) return 0;
    this.drainingOutbox = true;
    let sent = 0;

    try {
      const ready = this.store.listReadyOutbox(20);
      for (const row of ready) {
        await this.deliverOutboxRow(row);
        sent += 1;
      }
    } finally {
      this.drainingOutbox = false;
    }
    return sent;
  }

  private async deliverOutboxRow(row: OutboxMessageRow): Promise<void> {
    const bot = this.bots.get(row.bot_role as RoleName) || this.bots.get("commander");
    if (!bot) {
      // No live Feishu credentials (e.g. local/offline test mode) -> leave pending or skip cleanly
      return;
    }

    try {
      const payload = asRecord(JSON.parse(row.payload_json)) ?? {};
      if (row.target_type === "reply") {
        const text = String(payload.text || "");
        const title = typeof payload.title === "string" ? payload.title : undefined;
        const useRich = shouldRenderAsRichPost(text);
        const postContent = useRich
          ? JSON.stringify(buildFeishuPostPayload(text, { title }))
          : "";
        const plainContent = JSON.stringify({ text });
        try {
          const res = await bot.client.im.message.reply({
            path: { message_id: row.target_id },
            data: {
              msg_type: useRich ? "post" : "text",
              content: useRich ? postContent : plainContent,
              reply_in_thread: true,
            },
          });
          assertFeishuOk(res, "Feishu reply");
        } catch {
          const fbRes = await bot.client.im.message.reply({
            path: { message_id: row.target_id },
            data: { msg_type: "text", content: plainContent },
          });
          assertFeishuOk(fbRes, "Feishu reply fallback");
        }
      } else if (row.target_type === "chat") {
        const text = String(payload.text || "");
        const title = typeof payload.title === "string" ? payload.title : undefined;
        const postContent = JSON.stringify(buildFeishuPostPayload(text, { title }));
        const plainContent = JSON.stringify({ text });
        try {
          try {
            const res = await bot.client.im.message.create({
              params: { receive_id_type: "chat_id" },
              data: {
                receive_id: row.target_id,
                msg_type: "post",
                content: postContent,
              },
            });
            assertFeishuOk(res, "Feishu chat post");
          } catch (postErr) {
            const errStr = postErr instanceof Error ? postErr.message : String(postErr);
            // If bot is blocked from group (e.g. 230003), bubble to commander relay below;
            // otherwise retry as plain text before failing.
            if (errStr.includes("230003") || errStr.includes("230002")) {
              throw postErr;
            }
            const textRes = await bot.client.im.message.create({
              params: { receive_id_type: "chat_id" },
              data: {
                receive_id: row.target_id,
                msg_type: "text",
                content: plainContent,
              },
            });
            assertFeishuOk(textRes, "Feishu chat text fallback");
          }
        } catch (chatErr) {
          // Graceful personal-edition relay: if a worker bot wasn't allowed into the group (230003),
          // relay via commander (group manager) with clear role attribution in rich post format!
          const cmd = this.bots.get("commander");
          if (cmd && row.bot_role !== "commander") {
            const roleLabel =
              this.config.feishu.bots[row.bot_role as RoleName]?.display_name ||
              row.bot_role;
            const relayPost = JSON.stringify(
              buildFeishuPostPayload(text, {
                title,
                rolePrefix: `【${roleLabel}】`,
              }),
            );
            try {
              const relayRes = await cmd.client.im.message.create({
                params: { receive_id_type: "chat_id" },
                data: {
                  receive_id: row.target_id,
                  msg_type: "post",
                  content: relayPost,
                },
              });
              assertFeishuOk(relayRes, "Commander relay post");
            } catch {
              const relayTextRes = await cmd.client.im.message.create({
                params: { receive_id_type: "chat_id" },
                data: {
                  receive_id: row.target_id,
                  msg_type: "text",
                  content: JSON.stringify({ text: `【${roleLabel}】\n${text}` }),
                },
              });
              assertFeishuOk(relayTextRes, "Commander relay text fallback");
            }
          } else {
            throw chatErr;
          }
        }
      } else if (row.target_type === "chat_card") {
        const res = await bot.client.im.message.create({
          params: { receive_id_type: "chat_id" },
          data: {
            receive_id: row.target_id,
            msg_type: "interactive",
            content: JSON.stringify(payload),
          },
        });
        assertFeishuOk(res, "Feishu chat_card");
      } else if (row.target_type === "card") {
        const content = JSON.stringify(payload);
        try {
          const res = await bot.client.im.message.reply({
            path: { message_id: row.target_id },
            data: {
              msg_type: "interactive",
              content,
              reply_in_thread: true,
            },
          });
          assertFeishuOk(res, "Feishu card reply");
        } catch {
          const fbRes = await bot.client.im.message.reply({
            path: { message_id: row.target_id },
            data: { msg_type: "interactive", content },
          });
          assertFeishuOk(fbRes, "Feishu card reply fallback");
        }
      } else if (row.target_type === "dm_card") {
        const res = await bot.client.im.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: row.target_id,
            msg_type: "interactive",
            content: JSON.stringify(payload),
          },
        });
        assertFeishuOk(res, "Feishu dm_card");
      } else if (row.target_type === "dm_text") {
        const text = String(payload.text || "");
        const title = typeof payload.title === "string" ? payload.title : undefined;
        const useRich = shouldRenderAsRichPost(text);
        try {
          const res = await bot.client.im.message.create({
            params: { receive_id_type: "open_id" },
            data: {
              receive_id: row.target_id,
              msg_type: useRich ? "post" : "text",
              content: useRich
                ? JSON.stringify(buildFeishuPostPayload(text, { title }))
                : JSON.stringify({ text }),
            },
          });
          assertFeishuOk(res, "Feishu dm_text");
        } catch {
          const fbRes = await bot.client.im.message.create({
            params: { receive_id_type: "open_id" },
            data: {
              receive_id: row.target_id,
              msg_type: "text",
              content: JSON.stringify({ text }),
            },
          });
          assertFeishuOk(fbRes, "Feishu dm_text fallback");
        }
      } else if (row.target_type === "reaction") {
        await this.addReactionGet(row.bot_role as RoleName, row.target_id);
      }
      this.store.markOutboxSent(row.id);
    } catch (err) {
      this.store.markOutboxRetry(
        row.id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

function parseFeishuMessageText(msgType: string, rawContent: string): string {
  try {
    const obj = asRecord(JSON.parse(rawContent || "{}"));
    if (!obj) return String(rawContent || "");
    if (msgType === "text" && typeof obj.text === "string") {
      return obj.text;
    }
    if (msgType === "post" && Array.isArray(obj.content)) {
      return obj.content
        .map((line: unknown) =>
          Array.isArray(line)
            ? line
                .map((elRaw: unknown) => {
                  const el = asRecord(elRaw);
                  return String(el?.text || el?.href || "");
                })
                .join("")
            : "",
        )
        .join("\n");
    }
    return JSON.stringify(obj);
  } catch {
    return String(rawContent || "");
  }
}

export function formatWorkerGroupName(
  stage: "research" | "development",
  runId: string,
  projectName: string,
): string {
  const stageTag = stage === "research" ? "研究" : "研发";
  const prefix = `Agent Worker-${stageTag}-${runId}-`;
  const maxTitleLen = Math.min(20, Math.max(4, 60 - prefix.length));
  const title =
    projectName.length > maxTitleLen
      ? projectName.slice(0, maxTitleLen)
      : projectName;
  return `${prefix}${title}`;
}

export function buildDispatchCard(params: {
  runId: string;
  projectName: string;
  kind: WorkflowKind;
  groupName?: string;
  workerChatId?: string | null;
  dashboardUrl: string;
}): Record<string, unknown> {
  const kindLabel =
    params.kind === "research"
      ? "方案研究"
      : params.kind === "development"
        ? "研发实现"
        : "研究→研发组合";
  const actions: Array<Record<string, unknown>> = [];
  if (params.workerChatId) {
    actions.push({
      tag: "button",
      text: {
        tag: "plain_text",
        content:
          params.kind === "development" ? "一键进入研发跟进群" : "一键进入研究跟进群",
      },
      type: "primary",
      url: `https://applink.feishu.cn/client/chat/open?openChatId=${params.workerChatId}`,
    });
  }
  actions.push({
    tag: "button",
    text: { tag: "plain_text", content: "打开项目看板" },
    type: "default",
    url: params.dashboardUrl,
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template: params.kind === "development" ? "indigo" : "blue",
      title: {
        tag: "plain_text",
        content: `🚀 已接单派发｜${params.runId} ${params.projectName}`,
      },
    },
    elements: [
      {
        tag: "markdown",
        content: [
          `**任务编号**：\`${params.runId}\``,
          `**任务标题**：${params.projectName}`,
          `**当前阶段**：${kindLabel}`,
          params.groupName ? `**协作话题群**：\`${params.groupName}\`` : "",
          "已拉起协作话题群并通知执行与审裁角色入场，请点击下方按钮直达话题群查看实时交互过程。",
        ]
          .filter(Boolean)
          .join("\n"),
      },
      {
        tag: "action",
        actions,
      },
    ],
  };
}

export function buildStageAcceptanceCard(params: {
  stage: "research" | "development";
  runId: string;
  projectName: string;
  summaryLines: string[];
  docUrl?: string;
  previewUrl?: string;
  dashboardUrl: string;
  resolvedBanner?: string;
}): Record<string, unknown> {
  const isDev = params.stage === "development";
  const headerTitle = params.resolvedBanner
    ? `${isDev ? "研发验收已处理" : "方案验收已处理"}｜${params.runId} ${params.projectName}`
    : `${isDev ? "🎉 研发交付待验收" : "📋 方案调研待验收"}｜${params.runId} ${params.projectName}`;

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: params.summaryLines.join("\n"),
    },
  ];

  if (params.resolvedBanner) {
    elements.push({
      tag: "markdown",
      content: `---\n**${params.resolvedBanner}**`,
    });
  } else {
    const decisionButtons: Array<Record<string, unknown>> = [
      {
        tag: "button",
        text: { tag: "plain_text", content: "验收通过" },
        type: "primary",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "approve",
        },
      },
    ];
    if (!isDev) {
      decisionButtons.push({
        tag: "button",
        text: { tag: "plain_text", content: "通过并启动研发" },
        type: "default",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "approve_and_start_dev",
        },
      });
    }
    decisionButtons.push(
      {
        tag: "button",
        text: { tag: "plain_text", content: "打回返工" },
        type: "default",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "rework",
        },
      },
      {
        tag: "button",
        text: { tag: "plain_text", content: "驳回" },
        type: "danger",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "fail",
        },
      },
    );
    elements.push({ tag: "action", actions: decisionButtons });
  }

  const linkButtons: Array<Record<string, unknown>> = [];
  if (params.previewUrl) {
    linkButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开体验环境" },
      type: "default",
      url: params.previewUrl,
    });
  }
  if (params.docUrl) {
    linkButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: isDev ? "查看验收报告" : "查看方案文档" },
      type: "default",
      url: params.docUrl,
    });
  }
  linkButtons.push({
    tag: "button",
    text: { tag: "plain_text", content: "打开项目看板" },
    type: "default",
    url: params.dashboardUrl,
  });
  elements.push({ tag: "action", actions: linkButtons });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: params.resolvedBanner
        ? "green"
        : isDev
          ? "indigo"
          : "orange",
      title: {
        tag: "plain_text",
        content: headerTitle,
      },
    },
    elements,
  };
}

export function buildArbitrationCard(
  runId: string,
  arbitrationId: string,
  phase: string,
  summary: string,
): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "orange",
      title: { tag: "plain_text", content: `⚖️ 需要人工仲裁｜${runId} (${phase})` },
    },
    elements: [
      { tag: "markdown", content: summary },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "批准当前版本继续" },
            type: "primary",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "批准当前版本继续",
            },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "继续修改一轮" },
            type: "default",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "继续修改一轮",
            },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消任务" },
            type: "danger",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "取消任务",
            },
          },
        ],
      },
      {
        tag: "note",
        elements: [
          {
            tag: "plain_text",
            content: "若卡片按钮暂不可用，可直接在本话题回复文字决定，系统会自动识别并续跑。",
          },
        ],
      },
    ],
  };
}
