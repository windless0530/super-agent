import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as lark from "@larksuiteoapi/node-sdk";
import type { DevDeliveryGate } from "../../collaboration/dev-delivery.js";
import type { DevelopmentOrchestrator } from "../../collaboration/orchestrator.js";
import {
  extractRepoHintFromText,
  type RepoProvisioner,
} from "../../collaboration/repo-provisioner.js";
import type { ResearchWorkflow } from "../../collaboration/research-workflow.js";
import type { IntentCatalog } from "../../config/intents.js";
import { loadFeishuBotCredentials } from "../../config/loader.js";
import {
  ALL_ROLES,
  type BotCredentials,
  type RoleName,
  type RuntimeConfig,
} from "../../config/schema.js";
import {
  requiredPermissionsForWorkflowKind,
  userHasAllPermissions,
  userHasPermission,
  type ConfiguredUser,
  type UserDirectory,
} from "../../config/users.js";
import type { AgentRegistry } from "../../agents/registry.js";
import { AgentAbortError } from "../../agents/types.js";
import { runDetached } from "../../runtime/detached.js";
import type { Semaphore } from "../../runtime/semaphore.js";
import {
  measureOtherOperation,
  type MetricsStore,
} from "../../store/metrics-store.js";
import type {
  ArbitrationRow,
  DashboardStatus,
  DocumentBindingRow,
  InboxEventRow,
  OutboxMessageRow,
  SqliteStore,
  StageDecisionKind,
  WorkflowKind,
  WorkflowRunRow,
} from "../../store/sqlite-store.js";
import {
  buildArbitrationCard,
  buildClarificationCard,
  buildDispatchCard,
  buildFeishuPostPayload,
  buildRepoSetupCard,
  buildStageAcceptanceCard,
  formatCardMentionLine,
  formatDecisionBanner,
  formatWorkerGroupName,
  normalizeMarkdownForFeishuPost,
  shouldRenderAsRichPost,
} from "./feishu-cards.js";
export {
  buildArbitrationCard,
  buildClarificationCard,
  buildDispatchCard,
  buildFeishuPostPayload,
  buildRepoSetupCard,
  buildStageAcceptanceCard,
  formatCardMentionLine,
  formatDecisionBanner,
  formatWorkerGroupName,
  normalizeMarkdownForFeishuPost,
  shouldRenderAsRichPost,
};
import type { DocCommentEditService } from "./doc-edit-tools.js";
import {
  buildIntentContract,
  type IntentClarifier,
  type ArbitrationOutcomeKind,
  type ClarificationQuestion,
  type UnifiedBoundThreadResult,
} from "./intent-clarifier.js";
import {
  buildEffectivePromptFromHistory,
  deriveProjectName,
  GREETING_REPLY_HINT,
  sanitizeSummarizedTitle,
  stripUrlsAndMentions,
} from "./intent-router.js";
import { formatTaskDocTitle, type LarkCliClient } from "./lark-cli-client.js";
import {
  archiveAttachmentsIntoRunWorkspace,
  buildAttachmentDestPath,
  deduplicateAttachmentRefs,
  extractAttachmentRefsFromInboxHistory,
  extractAttachmentRefsFromRawEvent,
  extractFeishuAttachmentRefs,
  normalizeLegacyImageRefs,
  parseFeishuMessageText,
  understandInboundAttachments,
  type FeishuResourceDownloader,
  type InboundAttachmentRef,
  type InboundImageRef,
  type MultimodalIntakeResult,
} from "./multimodal-intake.js";

export {
  extractFeishuAttachmentRefs,
  parseFeishuMessageText,
  type FeishuResourceDownloader,
  type InboundAttachmentRef,
  type InboundImageRef,
  type MultimodalIntakeResult,
};

export type FeishuImageDownloader = (
  messageId: string,
  imageKey: string,
  destPath: string,
) => Promise<void>;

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
  images?: InboundImageRef[];
  attachments?: InboundAttachmentRef[];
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

export interface TrackedInteractiveCard {
  messageId: string;
  role: RoleName;
  kind: "stage_acceptance" | "arbitration" | "clarification";
  stage?: "research" | "development";
  arbitrationId?: string;
  clarificationId?: string;
  resolved?: boolean;
  createdAt: string;
}

export type FeishuCardPatcher = (
  role: RoleName,
  messageId: string,
  card: Record<string, unknown>,
) => Promise<void>;

function extractFeishuMessageId(res: unknown): string | null {
  const rec = asRecord(res);
  const data = asRecord(rec?.data);
  const id = data?.message_id ?? rec?.message_id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

function readTrackedCards(metadataJson: string | null | undefined): TrackedInteractiveCard[] {
  if (!metadataJson) return [];
  try {
    const parsed = asRecord(JSON.parse(metadataJson));
    const list = parsed?.interactive_cards;
    if (!Array.isArray(list)) return [];
    const out: TrackedInteractiveCard[] = [];
    for (const item of list) {
      const rec = asRecord(item);
      if (rec && typeof rec.messageId === "string" && typeof rec.kind === "string") {
        out.push({
          messageId: rec.messageId,
          role: (typeof rec.role === "string" ? rec.role : "commander") as RoleName,
          kind:
            rec.kind === "arbitration"
              ? "arbitration"
              : rec.kind === "clarification"
                ? "clarification"
                : "stage_acceptance",
          stage:
            rec.stage === "development"
              ? "development"
              : rec.stage === "research"
                ? "research"
                : undefined,
          arbitrationId:
            typeof rec.arbitrationId === "string" ? rec.arbitrationId : undefined,
          clarificationId:
            typeof rec.clarificationId === "string" ? rec.clarificationId : undefined,
          resolved: Boolean(rec.resolved),
          createdAt:
            typeof rec.createdAt === "string"
              ? rec.createdAt
              : new Date().toISOString(),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function inferCardTrackingMeta(
  row: OutboxMessageRow,
  payload: Record<string, unknown>,
): {
  kind: "stage_acceptance" | "arbitration" | "clarification";
  stage?: "research" | "development";
  arbitrationId?: string;
  clarificationId?: string;
} {
  const payloadStr = JSON.stringify(payload);
  const clarKeyMatch = row.idempotency_key.match(/^clar_card:(.+)$/);
  if (clarKeyMatch?.[1] || payloadStr.includes('"resolve_clarification"')) {
    const clarMatch = payloadStr.match(/"clarificationId"\s*:\s*"([^"]+)"/);
    return {
      kind: "clarification",
      clarificationId: clarKeyMatch?.[1] || clarMatch?.[1],
    };
  }
  const arbKeyMatch = row.idempotency_key.match(/^arb_(?:grp_)?card:(.+)$/);
  if (arbKeyMatch?.[1] || payloadStr.includes('"resolve_arbitration"')) {
    const arbMatch = payloadStr.match(/"arbitrationId"\s*:\s*"([^"]+)"/);
    return {
      kind: "arbitration",
      arbitrationId: arbKeyMatch?.[1] || arbMatch?.[1],
    };
  }
  if (
    row.idempotency_key.startsWith("dev_ready_") ||
    payloadStr.includes('"stage":"development"')
  ) {
    return { kind: "stage_acceptance", stage: "development" };
  }
  return { kind: "stage_acceptance", stage: "research" };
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
  private cardPatcher: FeishuCardPatcher | null = null;
  private resourceDownloader: FeishuResourceDownloader | null = null;
  private docCommentService: DocCommentEditService | null = null;
  private readonly config: RuntimeConfig;
  private readonly store: SqliteStore;
  private readonly workflowSemaphore: Semaphore;
  private readonly agents: AgentRegistry;
  private readonly clarifier: IntentClarifier;
  private readonly researchWorkflow: ResearchWorkflow;
  private readonly devOrchestrator: DevelopmentOrchestrator;
  private readonly repoProvisioner: RepoProvisioner;
  private readonly deliveryGate: DevDeliveryGate;
  private readonly larkCli: LarkCliClient;
  private readonly intentCatalog?: IntentCatalog;
  private readonly userDirectory?: UserDirectory;
  private readonly metricsStore?: MetricsStore;

  constructor(
    config: RuntimeConfig,
    store: SqliteStore,
    workflowSemaphore: Semaphore,
    agents: AgentRegistry,
    clarifier: IntentClarifier,
    researchWorkflow: ResearchWorkflow,
    devOrchestrator: DevelopmentOrchestrator,
    repoProvisioner: RepoProvisioner,
    deliveryGate: DevDeliveryGate,
    larkCli: LarkCliClient,
    intentCatalog?: IntentCatalog,
    userDirectory?: UserDirectory,
    metricsStore?: MetricsStore,
  ) {
    this.config = config;
    this.store = store;
    this.workflowSemaphore = workflowSemaphore;
    this.agents = agents;
    this.clarifier = clarifier;
    this.researchWorkflow = researchWorkflow;
    this.devOrchestrator = devOrchestrator;
    this.repoProvisioner = repoProvisioner;
    this.deliveryGate = deliveryGate;
    this.larkCli = larkCli;
    this.intentCatalog = intentCatalog;
    this.userDirectory = userDirectory;
    this.metricsStore = metricsStore;
    this.syncConfiguredUsersToStore();
  }

  syncConfiguredUsersToStore(): void {
    if (!this.userDirectory) return;
    const snap = this.userDirectory.getSnapshot();
    for (const u of snap.users) {
      this.store.upsertUser({
        id: u.id,
        union_id: u.unionId,
        open_id: u.openId || null,
        display_name: u.displayName,
        avatar_url: u.avatarUrl ?? null,
        role: u.role,
        status: u.status,
        is_external: u.isExternal,
        quota_json: JSON.stringify(u.quota),
      });
    }
    const owner = this.userDirectory.getOwnerUser();
    if (owner) {
      this.store.backfillLegacyRunRequester({
        id: owner.id,
        union_id: owner.unionId,
        open_id: owner.openId || this.config.feishu.owner_open_id || null,
      });
    }
  }

  private async cacheAvatarLocally(
    userId: string,
    avatarRemoteUrl: string,
    avatarDir: string,
  ): Promise<string | undefined> {
    try {
      const resp = await fetch(avatarRemoteUrl);
      if (!resp.ok) return undefined;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length === 0 || buf.length >= 2 * 1024 * 1024) return undefined;
      const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, "");
      const fileName = `${safeId}.png`;
      fs.writeFileSync(path.join(avatarDir, fileName), buf);
      return `/assets/avatars/${fileName}`;
    } catch {
      return undefined;
    }
  }

  private async syncInternalUserProfile(
    cmd: FeishuBotRuntime,
    u: ConfiguredUser,
    avatarDir: string,
  ): Promise<void> {
    if (u.isExternal || !u.openId) return;
    try {
      const res = await cmd.client.contact.user.get({
        path: { user_id: u.openId },
        params: { user_id_type: "open_id" },
      });
      const userObj = asRecord(asRecord(asRecord(res)?.data)?.user);
      const name = typeof userObj?.name === "string" ? userObj.name.trim() : undefined;
      const avatarObj = asRecord(userObj?.avatar);
      const avatarRemoteUrl =
        typeof avatarObj?.avatar_72 === "string"
          ? avatarObj.avatar_72
          : typeof avatarObj?.avatar_origin === "string"
            ? avatarObj.avatar_origin
            : undefined;
      const localAvatarRoute = avatarRemoteUrl
        ? await this.cacheAvatarLocally(u.id, avatarRemoteUrl, avatarDir)
        : undefined;
      this.store.updateUserProfile(u.id, {
        display_name: name || u.displayName,
        avatar_url: localAvatarRoute ?? u.avatarUrl ?? null,
        open_id: u.openId,
      });
    } catch {
      // graceful degradation if contact scope missing
    }
  }

  private async syncExternalIntakeChatMembers(cmd: FeishuBotRuntime, chatId: string): Promise<void> {
    if (!this.userDirectory) return;
    try {
      const membersUnion = await cmd.client.im.chatMembers.get({
        path: { chat_id: chatId },
        params: { member_id_type: "union_id" },
      });
      const items = Array.isArray(membersUnion?.data?.items) ? membersUnion.data.items : [];
      for (const item of items) {
        const unionId = typeof item.member_id === "string" ? item.member_id.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!unionId || !name) continue;
        const matched = this.userDirectory.findByFeishuIdentity(undefined, unionId);
        if (matched) {
          this.store.updateUserProfile(matched.id, { display_name: name });
        }
      }
    } catch {
      // non-fatal
    }
  }

  /**
   * Refreshes cached user nicknames & avatars from Feishu:
   * - Internal users: `contact.user.get` (name + 72px avatar cached locally in `<workspace_root>/avatars/`)
   * - External intake group members: `im.chatMembers.get` (name + open_id/union_id sync)
   */
  async syncFeishuUserProfiles(): Promise<void> {
    if (!this.userDirectory) return;
    const cmd = this.bots.get("commander");
    if (!cmd) return;
    this.syncConfiguredUsersToStore();

    const snap = this.userDirectory.getSnapshot();
    const avatarDir = path.join(this.config.server.workspace_root, "avatars");
    fs.mkdirSync(avatarDir, { recursive: true });

    for (const u of snap.users) {
      await this.syncInternalUserProfile(cmd, u, avatarDir);
    }
    for (const chatId of snap.externalIntakeChats) {
      await this.syncExternalIntakeChatMembers(cmd, chatId);
    }
  }

  setCardPatcher(patcher: FeishuCardPatcher | null): void {
    this.cardPatcher = patcher;
  }

  setDocCommentService(service: DocCommentEditService | null): void {
    this.docCommentService = service;
  }

  setResourceDownloader(downloader: FeishuResourceDownloader | null): void {
    this.resourceDownloader = downloader;
  }

  setImageDownloader(downloader: FeishuImageDownloader | null): void {
    this.resourceDownloader = downloader
      ? async (ref, destPath) => {
          await downloader(ref.messageId, ref.fileKey ?? "", destPath);
        }
      : null;
  }

  trackInteractiveCard(runId: string, card: TrackedInteractiveCard): void {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;
    const existing = readTrackedCards(run.metadata_json).filter(
      (c) => c.messageId !== card.messageId,
    );
    const updatedList = [...existing, card].slice(-20);
    this.store.updateWorkflowRun(runId, {
      metadata_json: mergeMetadataJson(run.metadata_json, {
        interactive_cards: updatedList,
      }),
    });
  }

  private markTrackedCardsResolved(runId: string, messageIds: Set<string>): void {
    if (messageIds.size === 0) return;
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;
    const cards = readTrackedCards(run.metadata_json);
    if (cards.length === 0) return;
    const nextCards = cards.map((c) =>
      messageIds.has(c.messageId) ? { ...c, resolved: true } : c,
    );
    this.store.updateWorkflowRun(runId, {
      metadata_json: mergeMetadataJson(run.metadata_json, {
        interactive_cards: nextCards,
      }),
    });
  }

  private async patchFeishuCard(
    role: RoleName,
    messageId: string,
    card: Record<string, unknown>,
  ): Promise<boolean> {
    if (this.cardPatcher) {
      await this.cardPatcher(role, messageId, card);
      return true;
    }
    const bot = this.bots.get(role) || this.bots.get("commander");
    if (!bot) return false;
    const res = await bot.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    assertFeishuOk(res, "Feishu card patch");
    return true;
  }

  private async syncInteractiveCardsForStageDecision(
    run: WorkflowRunRow,
    opts: {
      stage: "research" | "development";
      decision: StageDecisionKind;
      triggerSource?: string;
      excludeMessageId?: string;
      awaitingReworkInput?: boolean;
    },
  ): Promise<void> {
    const cards = readTrackedCards(run.metadata_json);
    const matching = cards.filter((c) => {
      if (c.kind !== "stage_acceptance" || c.resolved) return false;
      if (opts.decision === "start_dev") {
        // Starting dev resolves any lingering research acceptance card too
        return !c.stage || c.stage === "research" || c.stage === opts.stage;
      }
      return !c.stage || c.stage === opts.stage;
    });
    if (matching.length === 0) return;

    const resolvedIds = new Set<string>();
    const banner = formatDecisionBanner(opts.decision, opts.triggerSource, {
      awaitingReworkInput: opts.awaitingReworkInput,
    });
    const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(run.run_id)}`;
    const cardCaps = this.getCardCapabilitiesForRun(run);

    await Promise.allSettled(
      matching.map(async (card) => {
        if (opts.excludeMessageId && card.messageId === opts.excludeMessageId) {
          resolvedIds.add(card.messageId);
          return;
        }
        const cardStage = card.stage ?? opts.stage;
        const updatedCard = buildStageAcceptanceCard({
          stage: cardStage,
          runId: run.run_id,
          projectName: run.project_name,
          summaryLines: [
            `**当前状态**：${run.status}`,
            run.research_doc_url && cardStage === "research"
              ? `📄 **方案文档**：[打开方案文档](${run.research_doc_url})`
              : "",
            run.acceptance_doc_url && cardStage === "development"
              ? `📄 **验收报告**：[打开验收报告](${run.acceptance_doc_url})`
              : "",
          ].filter(Boolean),
          docUrl:
            (cardStage === "research"
              ? run.research_doc_url
              : run.acceptance_doc_url) || undefined,
          previewUrl: run.preview_url || undefined,
          dashboardUrl,
          allowStartDev: cardCaps.allowStartDev,
          allowDashboard: cardCaps.allowDashboard,
          resolvedBanner: banner,
        });
        try {
          const patched = await this.patchFeishuCard(card.role, card.messageId, updatedCard);
          if (patched) resolvedIds.add(card.messageId);
        } catch (err) {
          console.warn(
            `[FeishuChannel] Failed to sync stage card ${card.messageId} for ${run.run_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    this.markTrackedCardsResolved(run.run_id, resolvedIds);
  }

  private async syncInteractiveCardsForArbitration(
    run: WorkflowRunRow,
    arbitration: ArbitrationRow,
    decision: string,
    opts?: { triggerSource?: string; excludeMessageId?: string },
  ): Promise<void> {
    const cards = readTrackedCards(run.metadata_json);
    const matching = cards.filter(
      (c) =>
        c.kind === "arbitration" &&
        !c.resolved &&
        (!c.arbitrationId || c.arbitrationId === arbitration.id),
    );
    if (matching.length === 0) return;

    const sourceSuffix =
      opts?.triggerSource === "dashboard"
        ? "（来自项目看板）"
        : opts?.triggerSource === "feishu_text"
          ? "（来自飞书消息指令）"
          : "";
    const banner = `✅ 已完成仲裁：${decision}${sourceSuffix}`;
    const resolvedCard = buildArbitrationCard(
      run.run_id,
      arbitration.id,
      arbitration.phase,
      arbitration.summary,
      banner,
    );
    const resolvedIds = new Set<string>();

    await Promise.allSettled(
      matching.map(async (card) => {
        if (opts?.excludeMessageId && card.messageId === opts.excludeMessageId) {
          resolvedIds.add(card.messageId);
          return;
        }
        try {
          const patched = await this.patchFeishuCard(card.role, card.messageId, resolvedCard);
          if (patched) resolvedIds.add(card.messageId);
        } catch (err) {
          console.warn(
            `[FeishuChannel] Failed to sync arbitration card ${card.messageId} for ${run.run_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    this.markTrackedCardsResolved(run.run_id, resolvedIds);
  }

  /**
   * Resolves the deduplicated open_ids to @-mention in every human-decision card:
   * Always includes the Owner (admin) first, plus the task requester if distinct from Owner.
   */
  resolveHumanDecisionMentionOpenIds(run: WorkflowRunRow): string[] {
    const ownerOpenId =
      this.userDirectory?.getOwnerUser()?.openId ||
      this.config.feishu.owner_open_id ||
      "";
    const requester = this.resolveRunRequester(run);
    const requesterOpenId = run.requester_open_id || requester?.openId || "";
    const ids: string[] = [];
    if (ownerOpenId) ids.push(ownerOpenId);
    if (requesterOpenId && requesterOpenId !== ownerOpenId) {
      ids.push(requesterOpenId);
    }
    return ids;
  }

  private async syncInteractiveCardsForClarification(
    run: WorkflowRunRow,
    clarificationId: string,
    round: number,
    questions: ClarificationQuestion[],
    banner: string,
    opts?: { excludeMessageId?: string },
  ): Promise<void> {
    const cards = readTrackedCards(run.metadata_json);
    const matching = cards.filter(
      (c) =>
        c.kind === "clarification" &&
        !c.resolved &&
        (!c.clarificationId || c.clarificationId === clarificationId),
    );
    if (matching.length === 0) return;

    const resolvedCard = buildClarificationCard({
      runId: run.run_id,
      projectName: run.project_name,
      clarificationId,
      round,
      questions,
      resolvedBanner: banner,
    });
    const resolvedIds = new Set<string>();

    await Promise.allSettled(
      matching.map(async (card) => {
        if (opts?.excludeMessageId && card.messageId === opts.excludeMessageId) {
          resolvedIds.add(card.messageId);
          return;
        }
        try {
          const patched = await this.patchFeishuCard(card.role, card.messageId, resolvedCard);
          if (patched) resolvedIds.add(card.messageId);
        } catch (err) {
          console.warn(
            `[FeishuChannel] Failed to sync clarification card ${card.messageId} for ${run.run_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    this.markTrackedCardsResolved(run.run_id, resolvedIds);
  }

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

    // Sync user profiles & avatars in the background once commander client is ready
    runDetached("sync-user-profiles", () => this.syncFeishuUserProfiles());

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
        const ws: unknown = rt.wsClient;
        if (ws && typeof ws === "object" && "close" in ws && typeof ws.close === "function") {
          (ws.close as () => void).call(ws);
        }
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

        const msgType = String(msg.message_type || "");
        const rawContent = String(msg.content || "");
        const text = parseFeishuMessageText(msgType, rawContent);
        const attachments = extractFeishuAttachmentRefs(
          msgType,
          rawContent,
          String(msg.message_id),
        );
        const images: InboundImageRef[] = attachments
          .filter((a) => a.kind === "image")
          .map((a) => ({
            messageId: a.messageId,
            imageKey: a.fileKey,
            localPath: a.localPath,
          }));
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
          images,
          attachments,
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

    const dispatcher = new lark.EventDispatcher({}).register(handlers);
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

  resolveAuthorizedUser(openId?: string | null, unionId?: string | null): ConfiguredUser | null {
    if (this.userDirectory) {
      this.syncConfiguredUsersToStore();
      return this.userDirectory.resolveAuthorizedFeishuUser(openId, unionId);
    }
    if (!this.isOwnerAuthorized(openId ?? undefined, unionId ?? undefined)) {
      return null;
    }
    return {
      id: "usr_owner",
      unionId: unionId?.trim() || this.config.feishu.owner_union_id || openId?.trim() || "owner",
      openId: openId?.trim() || this.config.feishu.owner_open_id || "",
      displayName: "Owner",
      role: "owner",
      status: "active",
      isExternal: false,
      workerDeliveryMode: "worker_group",
      allowedIntakeChats: [],
      permissions: [
        "workflow:research",
        "workflow:development",
        "dashboard:read",
        "dashboard:admin",
        "user:manage",
      ],
      quota: {
        maxDailyRuns: null,
        maxMonthlyRuns: null,
        maxActiveRuns: null,
        maxReworksPerRun: null,
        maxMonthlyTokens: null,
      },
    };
  }

  private resolveRunRequester(run: WorkflowRunRow): ConfiguredUser | undefined {
    if (!this.userDirectory) return undefined;
    return (
      this.userDirectory.findById(run.requester_user_id) ??
      this.userDirectory.findByFeishuIdentity(run.requester_open_id, run.requester_union_id) ??
      this.userDirectory.getOwnerUser()
    );
  }

  private canActorOperateRun(actor: ConfiguredUser, run: WorkflowRunRow): boolean {
    if (actor.role === "owner" || userHasPermission(actor, "dashboard:admin")) {
      return true;
    }
    if (run.requester_user_id && actor.id === run.requester_user_id) return true;
    if (run.requester_union_id && actor.unionId === run.requester_union_id) return true;
    if (run.requester_open_id && actor.openId === run.requester_open_id) return true;
    return false;
  }

  private getCardCapabilitiesForRun(run: WorkflowRunRow): {
    allowStartDev: boolean;
    allowDashboard: boolean;
  } {
    const requester = this.resolveRunRequester(run);
    if (!requester) {
      return { allowStartDev: true, allowDashboard: true };
    }
    return {
      allowStartDev: userHasPermission(requester, "workflow:development"),
      allowDashboard: userHasPermission(requester, "dashboard:read"),
    };
  }

  private shouldUseThreadRelay(run: WorkflowRunRow): boolean {
    const requester = this.resolveRunRequester(run);
    if (requester?.workerDeliveryMode === "thread_relay" || requester?.isExternal) {
      return true;
    }
    if (this.userDirectory?.isExternalIntakeChat(run.thread_a_chat_id)) {
      return true;
    }
    return false;
  }

  private isBotMentioned(role: RoleName, evt: FeishuInboundEvent): boolean {
    const botCfg = this.config.feishu.bots[role];
    const botOpenId = botCfg?.open_id;
    const botName = botCfg?.display_name || "";
    const mentions = evt.mentions ?? [];
    if (
      mentions.some(
        (m) =>
          (botOpenId && m.openId === botOpenId) ||
          (botName && m.name && m.name.includes(botName)),
      )
    ) {
      return true;
    }
    if (botName && evt.text.includes(`@${botName}`)) {
      return true;
    }
    return false;
  }

  private isCommanderMentioned(evt: FeishuInboundEvent): boolean {
    return this.isBotMentioned("commander", evt);
  }

  private extractDocTokensFromText(text: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const re = /\/(?:docx|wiki|docs)\/([a-zA-Z0-9_-]{10,})/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const tok = m[1];
      if (tok && !seen.has(tok)) {
        seen.add(tok);
        out.push(tok);
      }
    }
    return out;
  }

  private resolveDocumentBindingForRun(
    run: WorkflowRunRow,
    preferredDocType?: "research" | "spec",
  ): DocumentBindingRow | undefined {
    const tryTypes: Array<"research" | "spec"> =
      preferredDocType === "spec" ? ["spec", "research"] : ["research", "spec"];

    for (const dt of tryTypes) {
      const existing = this.store.findDocumentBindingByRunAndType(run.run_id, dt);
      if (existing) return existing;
    }

    // Defensive reconstruction for legacy runs that have doc URLs on workflow_runs without document_bindings row
    for (const dt of tryTypes) {
      const rawUrl = dt === "research" ? run.research_doc_url : run.spec_doc_url;
      if (!rawUrl) continue;
      const token = this.extractDocTokensFromText(rawUrl)[0];
      if (!token) continue;
      const authorRole: RoleName = dt === "research" ? "planner" : "spec_writer";
      const title = formatTaskDocTitle(run.run_id, dt, run.project_name);
      this.store.upsertDocumentBinding({
        file_token: token,
        run_id: run.run_id,
        doc_type: dt,
        author_role: authorRole,
        title,
        url: rawUrl,
      });
      return this.store.getDocumentBinding(token);
    }
    return undefined;
  }

  private resolveReferencedRunAndBinding(
    text: string,
    actorUser: ConfiguredUser,
    preferredDocType?: "research" | "spec",
  ): { run: WorkflowRunRow; binding?: DocumentBindingRow; matchedBy: "doc_url" | "run_id" } | undefined {
    // 1. Explicit Feishu document link matching a bound document
    for (const tok of this.extractDocTokensFromText(text)) {
      const binding = this.store.getDocumentBinding(tok);
      if (!binding) continue;
      const run = this.store.getWorkflowRun(binding.run_id);
      if (run && this.canActorOperateRun(actorUser, run)) {
        return { run, binding, matchedBy: "doc_url" };
      }
    }

    // 2. Explicit task run ID (e.g. SA-20261215-001)
    const runMatch = text.match(/\b(SA-\d{8}-\d{3,})\b/i);
    if (runMatch?.[1]) {
      const run = this.store.getWorkflowRun(runMatch[1].toUpperCase());
      if (run && this.canActorOperateRun(actorUser, run)) {
        const binding = this.resolveDocumentBindingForRun(run, preferredDocType);
        return { run, binding, matchedBy: "run_id" };
      }
    }
    return undefined;
  }

  private async runChatDocumentEdit(params: {
    run: WorkflowRunRow;
    binding: DocumentBindingRow;
    instruction: string;
    evt: FeishuInboundEvent;
    forceEdit: boolean;
    attachmentPaths?: string[];
    ocrSummary?: string;
  }): Promise<void> {
    if (!this.docCommentService) return;
    const { run, binding, evt } = params;
    const replyRole: RoleName = evt.botRole;

    try {
      let archivedPaths: string[] = [];
      if (
        (params.attachmentPaths && params.attachmentPaths.length > 0) ||
        params.ocrSummary
      ) {
        archivedPaths = this.persistRunInboundAttachments(
          run.run_id,
          params.attachmentPaths ?? [],
          params.ocrSummary ?? "",
        );
      }

      const meta = this.readRunMetadataRecord(run);
      const intentId = typeof meta.intent_id === "string" ? meta.intent_id : undefined;
      const intentStylePrompt =
        binding.doc_type === "research" && this.intentCatalog
          ? this.intentCatalog.buildDocStylePromptForIntent(intentId)
          : undefined;

      const result = await this.docCommentService.applyChatDocumentEdit({
        binding,
        instruction: params.instruction,
        sourceRole: replyRole,
        forceEdit: params.forceEdit,
        attachmentPaths:
          archivedPaths.length > 0 ? archivedPaths : params.attachmentPaths,
        intentStylePrompt,
      });

      this.enqueueReply(replyRole, evt.messageId, result.replyText, run.run_id, 15);

      // Cross-notify stage Worker Group & Thread A when document actually changed (without echoing back to originating chat)
      if (result.changed) {
        const stage: "research" | "development" =
          binding.doc_type === "research" ? "research" : "development";
        const workerChatId = this.getStageChatId(run, stage) || run.worker_chat_id;
        const authorRole: RoleName =
          binding.doc_type === "research" ? "planner" : "spec_writer";
        if (workerChatId && workerChatId !== evt.chatId) {
          this.enqueueChat(authorRole, workerChatId, result.replyText, run.run_id, 18);
        }
        if (
          run.thread_a_root_msg_id &&
          run.thread_a_chat_id &&
          run.thread_a_chat_id !== evt.chatId
        ) {
          this.enqueueReply(
            "commander",
            run.thread_a_root_msg_id,
            result.replyText,
            run.run_id,
            18,
          );
        }
      }
      await this.drainOutbox();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.enqueueReply(
        replyRole,
        evt.messageId,
        `⚠️ 文档修改执行异常（${run.run_id}）：${msg.slice(0, 260)}`,
        run.run_id,
        15,
      );
      await this.drainOutbox();
    }
  }

  private checkUserQuotaForNewRun(
    user: ConfiguredUser,
  ): { allowed: true } | { allowed: false; reason: string } {
    if (user.role === "owner") return { allowed: true };
    const q = user.quota;

    if (q.maxActiveRuns !== null) {
      const active = this.store.countUserActiveRuns(user.id);
      if (active >= q.maxActiveRuns) {
        return {
          allowed: false,
          reason: `⏳ 您当前已有 **${active}** 个进行中的任务（并发上限 ${q.maxActiveRuns}），请等待当前任务完成或验收后再发起新任务。`,
        };
      }
    }

    if (q.maxDailyRuns !== null) {
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const daily = this.store.countUserRunsSince(user.id, dayStart.toISOString());
      if (daily >= q.maxDailyRuns) {
        return {
          allowed: false,
          reason: `📊 您今日已发起 **${daily}/${q.maxDailyRuns}** 次任务，已达到每日配额上限，明日 00:00 自动重置。`,
        };
      }
    }

    if (q.maxMonthlyRuns !== null) {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      const monthly = this.store.countUserRunsSince(user.id, monthStart.toISOString());
      if (monthly >= q.maxMonthlyRuns) {
        return {
          allowed: false,
          reason: `📊 您本月已发起 **${monthly}/${q.maxMonthlyRuns}** 次任务，已达到本月配额上限。`,
        };
      }
    }

    if (q.maxMonthlyTokens !== null) {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      const tokens = this.store.sumUserTokensSince(user.id, monthStart.toISOString());
      if (tokens >= q.maxMonthlyTokens) {
        return {
          allowed: false,
          reason: `📊 您本月 Token 用量已达上限（${tokens.toLocaleString()} / ${q.maxMonthlyTokens.toLocaleString()}），请联系管理员调整配额。`,
        };
      }
    }

    return { allowed: true };
  }

  private checkUserQuotaForRework(
    user: ConfiguredUser,
    run: WorkflowRunRow,
  ): { allowed: true } | { allowed: false; reason: string } {
    if (user.role === "owner") return { allowed: true };
    const q = user.quota;

    if (q.maxReworksPerRun !== null) {
      const reworks = Number(run.rework_count ?? 0);
      if (reworks >= q.maxReworksPerRun) {
        return {
          allowed: false,
          reason: `📊 任务 \`${run.run_id}\` 已返工 **${reworks}/${q.maxReworksPerRun}** 次，达到单任务返工次数上限。`,
        };
      }
    }

    if (q.maxMonthlyTokens !== null) {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      const tokens = this.store.sumUserTokensSince(user.id, monthStart.toISOString());
      if (tokens >= q.maxMonthlyTokens) {
        return {
          allowed: false,
          reason: `📊 您本月 Token 用量已达上限（${tokens.toLocaleString()} / ${q.maxMonthlyTokens.toLocaleString()}），暂无法继续返工。`,
        };
      }
    }

    return { allowed: true };
  }

  // =========================================================================
  // Inbound Message Handling (also callable via POST /api/feishu/replay & E2E)
  // =========================================================================
  async handleInboundEvent(
    evt: FeishuInboundEvent,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    // 1. Multi-user RBAC whitelist authentication (cross-app union_id preferred, open_id fallback)
    const actorUser = this.resolveAuthorizedUser(evt.senderOpenId, evt.senderUnionId);
    if (!actorUser) {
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
      sender_union_id: evt.senderUnionId ?? actorUser.unionId ?? null,
      text_content: evt.text,
      raw_json: JSON.stringify(evt.raw ?? evt),
    });
    if (!inserted) {
      return { accepted: false, reason: "duplicate_event" };
    }

    // 3. Message belongs to an already-bound task (Thread A or any stage Worker Group)
    const rootKey = evt.rootId || evt.messageId;
    const boundRun = this.store.findRunByChannel(evt.chatId, rootKey);
    if (boundRun) {
      return this.handleBoundRunInbound(evt, actorUser, boundRun);
    }

    // 4. Direct chat / @mention to document authors (SA-方案-导师 / SA-研发-导师) outside a bound thread
    if (evt.botRole !== "commander") {
      return this.handleUnboundDocAuthorInbound(evt, actorUser);
    }

    // Check intake chat scope for non-owner users
    if (
      this.userDirectory &&
      !this.userDirectory.isIntakeChatAllowedForUser(actorUser, evt.chatId)
    ) {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "intake_chat_not_allowed" };
    }

    // In shared group chats, only start a NEW unbound task when @SA-先知 is explicitly mentioned
    const isSharedGroupChat =
      evt.chatType === "group" ||
      Boolean(this.userDirectory?.isExternalIntakeChat(evt.chatId));
    if (isSharedGroupChat && !this.isCommanderMentioned(evt)) {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "group_not_mentioned" };
    }

    return this.handleUnboundCommanderInbound(evt, actorUser, rootKey);
  }

  private async handleBoundRunInbound(
    evt: FeishuInboundEvent,
    actorUser: ConfiguredUser,
    boundRun: WorkflowRunRow,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    if (!this.canActorOperateRun(actorUser, boundRun)) {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "not_run_requester" };
    }

    const isWorkerGroup = this.isWorkerGroupChat(boundRun, evt.chatId);
    if (isWorkerGroup && evt.botRole !== "commander") {
      return this.handleWorkerGroupBotMention(evt, boundRun);
    }

    const mentions = evt.mentions ?? [];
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

    if (!isWorkerGroup && evt.botRole !== "commander") {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "thread_a_non_commander" };
    }

    await this.addReactionGet(evt.botRole, evt.messageId);
    const boundAttachmentRefs = await this.collectInboundAttachmentRefs(evt, []);
    const boundDownloadedPaths = await this.downloadAttachmentsWithMetrics(
      boundAttachmentRefs,
      { runId: boundRun.run_id },
    );
    const boundMeta = this.readRunMetadataRecord(boundRun);
    const awaitingReworkInput = Boolean(boundMeta.awaiting_rework_input);
    const reworkStage =
      boundMeta.rework_stage === "development"
        ? "development"
        : boundMeta.rework_stage === "research"
          ? "research"
          : undefined;

    const pendingArb = this.store.findPendingArbitrationForRun(boundRun.run_id);
    const pendingClar = this.store.getWaitingClarificationForRun(boundRun.run_id);
    const pendingSetup = this.store.getPendingDevSetup(boundRun.run_id);
    const pendingClarQuestions = pendingClar
      ? (JSON.parse(pendingClar.questions_json) as ClarificationQuestion[])
      : [];

    const boundDecision = await this.clarifier.analyzeBoundThreadMessage({
      rawText: evt.text,
      run: boundRun,
      localPaths: boundDownloadedPaths,
      pendingArbitration: pendingArb
        ? { id: pendingArb.id, phase: pendingArb.phase, summary: pendingArb.summary }
        : null,
      pendingClarification: pendingClar
        ? { id: pendingClar.id, round: pendingClar.round, questions: pendingClarQuestions }
        : null,
      hasPendingDevSetup: Boolean(pendingSetup),
      awaitingReworkInput,
      reworkStage,
      workspaceDir: boundRun.workspace_dir || this.config.server.workspace_root,
      label: `bound-route:${boundRun.run_id}:${evt.messageId}`,
    });

    this.store.updateInboxStatus(evt.eventId, "processing");
    await this.dispatchBoundRoute(
      boundRun,
      boundDecision,
      { ...evt, text: boundDecision.enrichedText || evt.text },
      { pendingArbitrationId: pendingArb?.id, actorUser },
    );
    this.store.updateInboxStatus(evt.eventId, "done");
    return { accepted: true, runId: boundRun.run_id };
  }

  private async handleWorkerGroupBotMention(
    evt: FeishuInboundEvent,
    boundRun: WorkflowRunRow,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    if (!this.isBotMentioned(evt.botRole, evt)) {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "other_bot_mentioned" };
    }
    await this.addReactionGet(evt.botRole, evt.messageId);
    const authorDocType: "research" | "spec" | null =
      evt.botRole === "planner" ? "research" : evt.botRole === "spec_writer" ? "spec" : null;
    const binding =
      authorDocType && this.docCommentService
        ? this.resolveDocumentBindingForRun(boundRun, authorDocType)
        : undefined;
    if (binding && this.docCommentService) {
      const attRefs = await this.collectInboundAttachmentRefs(evt, []);
      const attPaths = attRefs.length > 0 ? await this.downloadInboundAttachments(attRefs) : [];
      const cleanInstruction = stripUrlsAndMentions(evt.text) || evt.text.trim();
      runDetached(`chat-doc-edit:${boundRun.run_id}:${evt.botRole}`, () =>
        this.runChatDocumentEdit({
          run: boundRun,
          binding,
          instruction: cleanInstruction,
          evt,
          forceEdit: false,
          attachmentPaths: attPaths,
        }),
      );
    } else {
      runDetached(`contextual-qa:${boundRun.run_id}:${evt.botRole}`, () =>
        this.handleContextualQa(evt.botRole, boundRun, evt.text, evt.messageId),
      );
    }
    this.store.updateInboxStatus(evt.eventId, "done");
    return { accepted: true, runId: boundRun.run_id };
  }

  private async handleUnboundDocAuthorInbound(
    evt: FeishuInboundEvent,
    actorUser: ConfiguredUser,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    const isDocAuthor = evt.botRole === "planner" || evt.botRole === "spec_writer";
    const isGroupChat =
      evt.chatType === "group" || Boolean(this.userDirectory?.isExternalIntakeChat(evt.chatId));
    if (!isDocAuthor || !this.docCommentService || (isGroupChat && !this.isBotMentioned(evt.botRole, evt))) {
      this.store.updateInboxStatus(evt.eventId, "ignored");
      return { accepted: false, reason: "unbound_non_commander" };
    }

    const preferredDocType: "research" | "spec" =
      evt.botRole === "planner" ? "research" : "spec";
    let target = this.resolveReferencedRunAndBinding(evt.text, actorUser, preferredDocType);
    if (!target && !isGroupChat) {
      const latest = this.store.findLatestDocumentBindingForActor({
        actorUserId: actorUser.id,
        actorOpenId: actorUser.openId || evt.senderOpenId,
        isAdmin: actorUser.role === "owner" || userHasPermission(actorUser, "dashboard:admin"),
        docType: preferredDocType,
      });
      if (latest) {
        target = { run: latest.run, binding: latest.binding, matchedBy: "run_id" };
      }
    }

    await this.addReactionGet(evt.botRole, evt.messageId);
    if (!target || !target.binding) {
      this.enqueueReply(
        evt.botRole,
        evt.messageId,
        "未定位到已发布的绑定文档。请在消息中附上任务编号（如 `SA-20261215-001`）或对应飞书文档链接，我即可直接为您原地修改或解答。",
        null,
        15,
      );
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true };
    }

    const attRefs = await this.collectInboundAttachmentRefs(evt, []);
    const attPaths = attRefs.length > 0 ? await this.downloadInboundAttachments(attRefs) : [];
    const cleanInstruction = stripUrlsAndMentions(evt.text) || evt.text.trim();
    const targetRun = target.run;
    const targetBinding = target.binding;
    runDetached(`chat-doc-edit:${targetRun.run_id}:${evt.botRole}`, () =>
      this.runChatDocumentEdit({
        run: targetRun,
        binding: targetBinding,
        instruction: cleanInstruction,
        evt,
        forceEdit: false,
        attachmentPaths: attPaths,
      }),
    );
    this.store.updateInboxStatus(evt.eventId, "done");
    return { accepted: true, runId: targetRun.run_id };
  }

  private async downloadAttachmentsWithMetrics(
    refs: InboundAttachmentRef[],
    metricTarget: { runId?: string; correlationId?: string },
  ): Promise<string[]> {
    if (refs.length === 0) return [];
    return measureOtherOperation(
      this.metricsStore,
      {
        name: "attachment_download",
        runId: metricTarget.runId,
        correlationId: metricTarget.correlationId,
        stage: "intake",
        role: "commander",
        meta: { count: refs.length },
      },
      () => this.downloadInboundAttachments(refs),
    );
  }

  private async handleUnboundCommanderInbound(
    evt: FeishuInboundEvent,
    actorUser: ConfiguredUser,
    rootKey: string,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    let preAckedCommander = false;
    let preDownloadedPaths: string[] | null = null;
    const explicitRef = this.resolveReferencedRunAndBinding(evt.text, actorUser);
    if (explicitRef) {
      await this.addReactionGet(evt.botRole, evt.messageId);
      preAckedCommander = true;
      const refAttRefs = await this.collectInboundAttachmentRefs(evt, []);
      preDownloadedPaths = await this.downloadAttachmentsWithMetrics(refAttRefs, {
        runId: explicitRef.run.run_id,
      });
      const refDecision = await this.clarifier.analyzeBoundThreadMessage({
        rawText: evt.text,
        run: explicitRef.run,
        localPaths: preDownloadedPaths,
        isImplicitReference: true,
        workspaceDir: explicitRef.run.workspace_dir || this.config.server.workspace_root,
        label: `bound-route:${explicitRef.run.run_id}:${evt.messageId}`,
      });
      if (refDecision.action !== "new_task") {
        this.store.updateInboxStatus(evt.eventId, "processing");
        await this.dispatchBoundRoute(
          explicitRef.run,
          refDecision,
          { ...evt, text: refDecision.enrichedText || evt.text },
          { actorUser },
        );
        this.store.updateInboxStatus(evt.eventId, "done");
        return { accepted: true, runId: explicitRef.run.run_id };
      }
    }

    const history = evt.rootId ? this.store.getThreadInboxHistory(evt.chatId, evt.rootId) : [];
    const attachmentRefs = await this.collectInboundAttachmentRefs(evt, history);

    const earlyQuotaCheck = this.checkUserQuotaForNewRun(actorUser);
    if (!earlyQuotaCheck.allowed) {
      this.enqueueReply("commander", evt.messageId, earlyQuotaCheck.reason, null, 10);
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true };
    }

    if (!preAckedCommander) {
      await this.addReactionGet(evt.botRole, evt.messageId);
    }

    const downloadedPaths =
      preDownloadedPaths !== null
        ? preDownloadedPaths
        : await this.downloadAttachmentsWithMetrics(attachmentRefs, {
            correlationId: evt.messageId,
          });
    const basePrompt = buildEffectivePromptFromHistory(evt.text, history);

    const assessment = await this.clarifier.analyzeNewRequest({
      rawText: evt.text,
      effectivePrompt: basePrompt,
      threadHistory: history,
      localPaths: downloadedPaths,
      workspaceDir: this.config.server.workspace_root,
      label: `unified-intake:${evt.messageId}`,
      correlationId: evt.messageId,
      currentRound: 0,
      intentCatalog: this.intentCatalog,
    });

    if (assessment.action === "greeting" && downloadedPaths.length === 0) {
      this.enqueueReply(
        "commander",
        evt.messageId,
        assessment.replyHint || GREETING_REPLY_HINT,
        null,
        10,
      );
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true };
    }

    return this.createAndDispatchNewRunFromAssessment(evt, actorUser, rootKey, assessment);
  }

  private async createAndDispatchNewRunFromAssessment(
    evt: FeishuInboundEvent,
    actorUser: ConfiguredUser,
    rootKey: string,
    assessment: Awaited<ReturnType<IntentClarifier["analyzeNewRequest"]>>,
  ): Promise<{ accepted: boolean; reason?: string; runId?: string }> {
    let effectiveKind: WorkflowKind = assessment.workflowKind;
    const requiredPerms = requiredPermissionsForWorkflowKind(effectiveKind);
    if (!userHasAllPermissions(actorUser, requiredPerms)) {
      if (
        effectiveKind === "research_then_development" &&
        userHasPermission(actorUser, "workflow:research")
      ) {
        effectiveKind = "research";
      } else {
        this.enqueueReply(
          "commander",
          evt.messageId,
          `🔒 当前账号角色（\`${actorUser.role}\`）暂未开通 **研发编码（\`workflow:development\`）** 权限，仅支持方案调研、题目讲解与文档撰写类任务。如需纯方案/讲解分析，请直接描述问题即可。`,
          null,
          10,
        );
        this.store.updateInboxStatus(evt.eventId, "done");
        return { accepted: true };
      }
    }

    const quotaCheck = this.checkUserQuotaForNewRun(actorUser);
    if (!quotaCheck.allowed) {
      this.enqueueReply("commander", evt.messageId, quotaCheck.reason, null, 10);
      this.store.updateInboxStatus(evt.eventId, "done");
      return { accepted: true };
    }

    const enrichedPrompt = assessment.enrichedPrompt;
    const summarizedTitle =
      assessment.title && assessment.title.length >= 2
        ? assessment.title
        : await this.summarizeProjectTitle(enrichedPrompt);

    const run = this.createRunAndBindThread({
      prompt: enrichedPrompt,
      projectName: summarizedTitle,
      kind: effectiveKind,
      chatId: evt.chatId,
      rootMessageId: rootKey,
      repoUrl: assessment.repoHint ?? null,
      requester: {
        userId: actorUser.id,
        unionId: actorUser.unionId,
        openId: evt.senderOpenId || actorUser.openId,
      },
    });
    this.metricsStore?.bindCorrelationToRunId(evt.messageId, run.run_id);

    this.store.updateWorkflowRun(run.run_id, {
      metadata_json: mergeMetadataJson(run.metadata_json, {
        intent_id: assessment.intentId,
        intent_name: assessment.intentName,
        ...(assessment.intentReason ? { intent_reason: assessment.intentReason } : {}),
      }),
    });
    if (assessment.localPaths.length > 0 || assessment.attachmentSummaryMarkdown) {
      this.persistRunInboundAttachments(
        run.run_id,
        assessment.localPaths,
        assessment.attachmentSummaryMarkdown,
      );
    }
    this.store.updateInboxStatus(evt.eventId, "done");

    if (assessment.needsClarification && assessment.questions.length > 0) {
      await this.enqueueInitialClarificationCard(run, evt, rootKey, assessment.questions);
      return { accepted: true, runId: run.run_id };
    }

    const contract = buildIntentContract({
      prompt: enrichedPrompt,
      kind: effectiveKind,
      intentId: assessment.intentId,
      intentName: assessment.intentName,
      intentReason: assessment.intentReason,
      imageOcrContext: assessment.attachmentSummaryMarkdown || undefined,
    });
    this.store.updateWorkflowRun(run.run_id, { intent_contract: contract });
    await this.dispatchTaskToStageWorker(run.run_id, {
      mode: "new_task",
      stage: effectiveKind === "development" ? "development" : "research",
      replyToMessageId: evt.messageId,
    });
    return { accepted: true, runId: run.run_id };
  }

  private async enqueueInitialClarificationCard(
    run: WorkflowRunRow,
    evt: FeishuInboundEvent,
    rootKey: string,
    questions: ClarificationQuestion[],
  ): Promise<void> {
    const clarId = `clar_${run.run_id}_r1`;
    this.store.upsertPendingClarification({
      id: clarId,
      run_id: run.run_id,
      chat_id: evt.chatId,
      root_message_id: rootKey,
      round: 1,
      questions_json: JSON.stringify(questions),
      defaults_json: JSON.stringify(
        questions.map((q) => ({ id: q.id, default: q.recommendedDefault })),
      ),
    });
    this.store.updateWorkflowRun(run.run_id, {
      status: "等待澄清",
      phase: "clarification_round_1",
    });
    const clarCard = buildClarificationCard({
      runId: run.run_id,
      projectName: run.project_name,
      clarificationId: clarId,
      round: 1,
      questions,
      mentionOpenIds: this.resolveHumanDecisionMentionOpenIds(run),
    });
    this.store.enqueueOutbox({
      id: `ob_clar_${clarId}`,
      idempotency_key: `clar_card:${clarId}`,
      run_id: run.run_id,
      bot_role: "commander",
      target_type: "card",
      target_id: evt.messageId,
      payload_json: JSON.stringify(clarCard),
      priority: 5,
      depends_on_id: null,
    });
    await this.drainOutbox();
  }

  createRunAndBindThread(params: {
    prompt: string;
    projectName?: string;
    kind: WorkflowKind;
    chatId?: string | null;
    rootMessageId?: string | null;
    repoUrl?: string | null;
    requester?: {
      userId: string;
      unionId?: string | null;
      openId?: string | null;
    } | null;
  }): WorkflowRunRow {
    const runId = this.store.nextRunId();
    const workspaceDir = this.repoProvisioner.getTaskWorkspaceDir(runId);
    const projectName = params.projectName || deriveProjectName(params.prompt);
    const repoHint = params.repoUrl ?? extractRepoHintFromText(params.prompt);
    const initialStatus: DashboardStatus =
      params.kind === "development" ? "研发中" : "调研中";
    const defaultOwner = this.userDirectory?.getOwnerUser();
    const requesterUserId = params.requester?.userId ?? defaultOwner?.id ?? null;
    const requesterUnionId =
      params.requester?.unionId ??
      defaultOwner?.unionId ??
      this.config.feishu.owner_union_id ??
      null;
    const requesterOpenId =
      params.requester?.openId ??
      defaultOwner?.openId ??
      this.config.feishu.owner_open_id ??
      null;

    const run = this.store.createWorkflowRun(
      {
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
        requester_user_id: requesterUserId,
        requester_union_id: requesterUnionId,
        requester_open_id: requesterOpenId,
        rework_count: 0,
      },
      {
        actor: requesterUserId || "owner",
        triggerSource: "create",
      },
    );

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

  async summarizeProjectTitle(prompt: string, timeoutMs = 60_000): Promise<string> {
    const fallback = deriveProjectName(prompt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("title summary timeout"), timeoutMs);
    timer.unref?.();
    try {
      const res = await this.agents.getByRole("commander").run({
        label: "summarize-project-title",
        systemPrompt: [
          "你是 SA-先知。请深入理解用户的完整任务意图，提炼出一个语义完整、精炼准确的中文任务标题。",
          "硬性约束：",
          "1. 严格不超过 20 个汉字/字符；",
          "2. 禁止直接截取用户原话开头，禁止保留“分析一下”“帮我”“我现在要给”“研究下”等口语前缀；",
          "3. 禁止输出引号、书名号、序号、句末标点或任何解释前缀；",
          "4. 必须是语义完整的标题短语，严禁截断半句话。只输出标题本身。",
        ].join("\n"),
        messages: [{ role: "user", content: prompt.slice(0, 2000) }],
        workspaceDir: this.config.server.workspace_root,
        signal: controller.signal,
      });
      const candidate = sanitizeSummarizedTitle(res.text, 20);
      if (candidate.length >= 2) {
        return candidate;
      }
    } catch (err) {
      console.warn(
        `[FeishuChannel] summarizeProjectTitle fallback (${fallback}): ${err instanceof Error ? err.message : String(err)}`,
      );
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

    let existing = this.getStageChatId(run, stage);
    if (!existing && run.worker_chat_id) {
      // Defensive reuse: if an older/seeded run already has a worker_chat_id for this stage,
      // never create a duplicate group.
      const otherStage = stage === "research" ? "development" : "research";
      const otherChatId = this.getStageChatId(run, otherStage);
      if (otherChatId !== run.worker_chat_id) {
        existing = run.worker_chat_id;
      }
    }
    if (existing) return existing;

    const cardCaps = this.getCardCapabilitiesForRun(run);
    const requester = this.resolveRunRequester(run);
    const requesterDb = run.requester_user_id
      ? this.store.getUserById(run.requester_user_id)
      : undefined;
    const requesterName = requesterDb?.display_name || requester?.displayName || null;
    const groupName = formatWorkerGroupName(
      stage,
      run.run_id,
      run.project_name,
      requesterName,
    );
    const created = await measureOtherOperation(
      this.metricsStore,
      {
        name: "worker_group_setup",
        runId: run.run_id,
        stage,
        role: "commander",
      },
      () => this.createStageWorkerTopicGroup(run, stage, groupName),
    );
    const createdChatId = created?.chatId ?? null;
    const requesterInWorkerGroup = created?.requesterIncluded ?? false;
    const joinShareLink = created?.shareLink ?? null;

    if (createdChatId) {
      const key = stage === "research" ? "research_chat_id" : "dev_chat_id";
      this.store.updateWorkflowRun(runId, {
        worker_chat_id: createdChatId,
        metadata_json: mergeMetadataJson(run.metadata_json, {
          [key]: createdChatId,
          requester_in_worker_group: requesterInWorkerGroup,
          ...(joinShareLink ? { worker_group_share_link: joinShareLink } : {}),
        }),
      });
      this.store.bindChannel({
        id: `bind_wg_${stage}_${runId}`,
        run_id: runId,
        binding_type: "worker_group",
        chat_id: createdChatId,
        root_message_id: "",
      });
    } else if (this.shouldUseThreadRelay(run)) {
      this.store.updateWorkflowRun(runId, {
        metadata_json: mergeMetadataJson(run.metadata_json, {
          requester_in_worker_group: false,
        }),
      });
    }

    const targetMsg = replyToMessageId || run.thread_a_root_msg_id;
    const showGroupLinkInThreadA = Boolean(
      createdChatId && (requesterInWorkerGroup || joinShareLink),
    );
    const card = buildDispatchCard({
      runId: run.run_id,
      projectName: run.project_name,
      kind: stage === "research" ? "research" : "development",
      groupName: createdChatId ? groupName : undefined,
      workerChatId: showGroupLinkInThreadA ? createdChatId : null,
      groupJoinUrl: !requesterInWorkerGroup && joinShareLink ? joinShareLink : undefined,
      dashboardUrl: `${this.config.server.public_url}/?q=${encodeURIComponent(run.run_id)}`,
      allowDashboard: cardCaps.allowDashboard,
      threadRelayMode: !showGroupLinkInThreadA,
    });
    const dmTargetOpenId = run.requester_open_id || this.config.feishu.owner_open_id;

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
    } else if (dmTargetOpenId) {
      this.store.enqueueOutbox({
        id: `ob_dmcard_${stage}_${runId}_${Date.now()}`,
        idempotency_key: `dispatch_dm_card:${stage}:${runId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "dm_card",
        target_id: dmTargetOpenId,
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
    await this.dispatchTaskToStageWorker(runId, {
      mode: "new_task",
      stage: run.kind === "development" ? "development" : "research",
      replyToMessageId,
    });
  }

  /**
   * Shared Stage 3 — Unified Task & Rework Dispatcher to Stage Worker Group.
   * Used identically by BOTH new tasks and rework prompts (for Research and Development):
   * - Archives any newly attached multimodal files into `<run.workspace_dir>/inbound/`
   * - Reuses existing stage Worker Group (never creates a duplicate group on rework)
   * - Preserves existing intent profile, task title, and Feishu doc bindings on rework
   * - Clears `awaiting_rework_input` and syncs open interactive cards
   * - Schedules execution under the global workflow semaphore
   */
  async dispatchTaskToStageWorker(
    runId: string,
    opts: {
      mode: "new_task" | "rework";
      stage: "research" | "development";
      instruction?: string;
      replyToMessageId?: string | null;
      localAttachments?: string[];
      ocrSummary?: string;
      triggerSource?: string;
      decisionKind?: StageDecisionKind;
    },
  ): Promise<WorkflowRunRow | undefined> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return undefined;

    if ((opts.localAttachments && opts.localAttachments.length > 0) || opts.ocrSummary) {
      this.persistRunInboundAttachments(
        runId,
        opts.localAttachments ?? [],
        opts.ocrSummary ?? "",
      );
    }

    if (opts.mode === "rework") {
      const latest = this.store.getWorkflowRun(runId) ?? run;
      const nextStatus: DashboardStatus =
        opts.stage === "development" ? "研发中" : "调研中";
      const nextPhase =
        opts.decisionKind === "reopen"
          ? opts.stage === "development"
            ? "dev_reopened"
            : "research_reopened"
          : opts.stage === "development"
            ? "dev_rework"
            : "research_rework";

      const updatedRun =
        this.store.updateWorkflowRun(
          runId,
          {
            status: nextStatus,
            phase: nextPhase,
            metadata_json: mergeMetadataJson(latest.metadata_json, {
              awaiting_rework_input: false,
              rework_stage: null,
            }),
          },
          {
            triggerSource: opts.triggerSource || "feishu_text",
            actor: "owner",
            reason: opts.instruction?.slice(0, 200) || "返工修订指令",
            metadata: { stage: opts.stage, mode: "rework" },
          },
        ) ?? latest;

      await this.syncInteractiveCardsForStageDecision(updatedRun, {
        stage: opts.stage,
        decision: opts.decisionKind ?? "rework",
        triggerSource: opts.triggerSource || "feishu_text",
      });

      if (opts.replyToMessageId) {
        const stageLabel = opts.stage === "development" ? "研发" : "调研";
        const attachNote =
          opts.localAttachments && opts.localAttachments.length > 0
            ? `（已解析并归档 ${opts.localAttachments.length} 份新附件）`
            : "";
        this.enqueueReply(
          "commander",
          opts.replyToMessageId,
          `🔄 收到${stageLabel}返工指令${attachNote}，已沿用原意图与原协作群转发团队续跑 ${runId} 并原地更新原文档...`,
          runId,
          8,
        );
      }
    }

    await this.launchStageWorker(runId, {
      mode: opts.mode,
      stage: opts.stage,
      instruction: opts.instruction,
      replyToMessageId: opts.replyToMessageId,
    });
    return this.store.getWorkflowRun(runId) ?? run;
  }

  private async launchStageWorker(
    runId: string,
    opts: {
      mode: "new_task" | "rework";
      stage: "research" | "development";
      instruction?: string;
      replyToMessageId?: string | null;
    },
  ): Promise<void> {
    // Reuses existing stage worker group if present; only creates on first dispatch of that stage.
    await this.ensureStageWorkerGroup(runId, opts.stage, opts.replyToMessageId);

    const tag = `${opts.mode}-${opts.stage}:${runId}`;
    runDetached(tag, () =>
      this.workflowSemaphore.run(async () => {
        if (this.stopped) return;
        if (opts.stage === "development") {
          await this.executeDevPhase(
            runId,
            null,
            opts.mode === "rework"
              ? {
                  startFromPhase: "phase2",
                  humanDecisionNote: opts.instruction,
                }
              : undefined,
          );
        } else {
          await this.executeResearchPhase(
            runId,
            opts.mode === "rework" ? opts.instruction : undefined,
          );
        }
      }),
    );
  }

  private readRunMetadataRecord(run: WorkflowRunRow): Record<string, unknown> {
    if (!run.metadata_json) return {};
    try {
      return asRecord(JSON.parse(run.metadata_json)) ?? {};
    } catch {
      return {};
    }
  }

  private readRunAttachmentPaths(run: WorkflowRunRow): string[] {
    const meta = this.readRunMetadataRecord(run);
    const fromAttachments = Array.isArray(meta.inbound_attachments)
      ? meta.inbound_attachments.map(String)
      : [];
    const fromLegacyImages = Array.isArray(meta.inbound_images)
      ? meta.inbound_images.map(String)
      : [];
    return Array.from(new Set([...fromAttachments, ...fromLegacyImages])).filter(Boolean);
  }

  private persistRunInboundAttachments(
    runId: string,
    newPaths: string[],
    summaryMarkdown: string,
  ): string[] {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return [];
    const meta = this.readRunMetadataRecord(run);
    const prevAttachments = this.readRunAttachmentPaths(run);
    const archived = archiveAttachmentsIntoRunWorkspace(
      run.workspace_dir,
      newPaths,
      prevAttachments.length,
    );
    const mergedAttachments = Array.from(new Set([...prevAttachments, ...archived]));
    const prevOcr = typeof meta.image_ocr_context === "string" ? meta.image_ocr_context : "";
    const mergedOcr =
      summaryMarkdown && !prevOcr.includes(summaryMarkdown)
        ? [prevOcr, summaryMarkdown].filter(Boolean).join("\n\n---\n\n")
        : prevOcr;

    this.store.updateWorkflowRun(runId, {
      metadata_json: mergeMetadataJson(run.metadata_json, {
        ...(mergedAttachments.length > 0
          ? {
              inbound_attachments: mergedAttachments,
              inbound_images: mergedAttachments,
            }
          : {}),
        ...(mergedOcr ? { image_ocr_context: mergedOcr } : {}),
      }),
    });
    return archived;
  }

  private async fetchMessageAttachmentRefsById(
    messageId: string,
  ): Promise<InboundAttachmentRef[]> {
    const bot = this.bots.get("commander");
    if (!bot || !messageId) return [];
    try {
      const res = await bot.client.im.message.get({
        path: { message_id: messageId },
      });
      const rec = asRecord(res);
      const data = asRecord(rec?.data);
      const items = Array.isArray(data?.items) ? data.items : [];
      const out: InboundAttachmentRef[] = [];
      for (const itemRaw of items) {
        const item = asRecord(itemRaw);
        const body = asRecord(item?.body);
        const msgType = String(item?.msg_type || item?.message_type || "");
        const content = String(body?.content || "");
        out.push(...extractFeishuAttachmentRefs(msgType, content, messageId));
      }
      return out;
    } catch {
      return [];
    }
  }

  private async downloadInboundAttachment(
    ref: InboundAttachmentRef,
    mediaDir: string,
    index: number,
  ): Promise<string | null> {
    if (ref.localPath && fs.existsSync(ref.localPath)) {
      return ref.localPath;
    }
    if (!ref.fileKey) return null;

    fs.mkdirSync(mediaDir, { recursive: true });
    const destPath = buildAttachmentDestPath(ref, mediaDir, index);
    if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
      return destPath;
    }

    try {
      if (this.resourceDownloader) {
        await this.resourceDownloader(ref, destPath);
        return fs.existsSync(destPath) ? destPath : null;
      }
      const bot = this.bots.get("commander");
      if (!bot) return null;
      const resource = await bot.client.im.messageResource.get({
        path: { message_id: ref.messageId, file_key: ref.fileKey },
        params: { type: ref.kind },
      });
      await resource.writeFile(destPath);
      return fs.existsSync(destPath) ? destPath : null;
    } catch (err) {
      console.warn(
        `[FeishuChannel] Failed to download ${ref.kind} ${ref.fileKey} from ${ref.messageId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Collects and deduplicates inbound attachment references (images + post imgs + files)
   * across current event, inbox history, and optional parent/root message backfill (0 LLM calls).
   */
  private async collectInboundAttachmentRefs(
    evt: FeishuInboundEvent,
    history: InboxEventRow[],
  ): Promise<InboundAttachmentRef[]> {
    const rawRefs: InboundAttachmentRef[] = [];
    if (Array.isArray(evt.attachments)) {
      rawRefs.push(...evt.attachments);
    }
    if (Array.isArray(evt.images)) {
      rawRefs.push(...normalizeLegacyImageRefs(evt.images));
    }
    rawRefs.push(...extractAttachmentRefsFromRawEvent(evt.raw, evt.messageId));
    rawRefs.push(...extractAttachmentRefsFromInboxHistory(history));

    // If replying to an older parent/root message that isn't in inbox_events, backfill its attachments once
    const knownMsgIds = new Set<string>([
      evt.messageId,
      ...history.map((h) => h.message_id),
    ]);
    for (const candidateId of [evt.rootId, evt.parentId]) {
      if (candidateId && !knownMsgIds.has(candidateId)) {
        knownMsgIds.add(candidateId);
        const fetched = await this.fetchMessageAttachmentRefsById(candidateId);
        rawRefs.push(...fetched);
      }
    }

    return deduplicateAttachmentRefs(rawRefs);
  }

  private async downloadInboundAttachments(refs: InboundAttachmentRef[]): Promise<string[]> {
    const mediaDir = path.join(this.config.server.workspace_root, ".inbound-media");
    const localPaths: string[] = [];
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      if (!ref) continue;
      const downloaded = await this.downloadInboundAttachment(ref, mediaDir, i);
      if (downloaded) localPaths.push(downloaded);
    }
    return localPaths;
  }

  /**
   * Attachment-only Multimodal Intake (images, PDFs, text/doc files) for bound-thread rework/follow-ups.
   * Skips workflow routing, intent classification & title generation; returns immediately with 0 LLM calls if no attachments.
   */
  async ingestInboundMultimodal(
    evt: FeishuInboundEvent,
    history: InboxEventRow[],
  ): Promise<MultimodalIntakeResult> {
    const deduped = await this.collectInboundAttachmentRefs(evt, history);
    if (deduped.length === 0) {
      return {
        localPaths: [],
        summaryMarkdown: "",
        enrichedText: evt.text.trim(),
      };
    }

    const localPaths = await this.downloadInboundAttachments(deduped);
    return understandInboundAttachments({
      text: evt.text,
      localPaths,
      agents: this.agents,
      workspaceRoot: this.config.server.workspace_root,
      label: `multimodal-intake:${evt.messageId}`,
    });
  }

  async executeResearchPhase(
    runId: string,
    humanRevisionInstruction?: string,
  ): Promise<void> {
    if (this.stopped) return;
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;

    const researchChatId = await this.ensureStageWorkerGroup(runId, "research");
    const refreshedRun = this.store.getWorkflowRun(runId) ?? run;
    const meta = this.readRunMetadataRecord(refreshedRun);
    const intentId = typeof meta.intent_id === "string" ? meta.intent_id : undefined;
    const inboundAttachmentPaths = this.readRunAttachmentPaths(refreshedRun);
    const requesterInWorkerGroup =
      meta.requester_in_worker_group === undefined
        ? !this.shouldUseThreadRelay(refreshedRun)
        : Boolean(meta.requester_in_worker_group);

    try {
      const result = await this.researchWorkflow.run({
        runId: run.run_id,
        projectName: run.project_name,
        prompt: run.prompt,
        intentContract: run.intent_contract,
        intentId,
        inboundAttachmentPaths,
        inboundImagePaths: inboundAttachmentPaths,
        workspaceDir: run.workspace_dir,
        humanRevisionInstruction,
        onRoleMessage: async (role, msg) => {
          // Worker discussion (导师 ⇄ 圣裁) stays strictly inside the dedicated Worker Group,
          // NEVER polluting Thread A (whether P2P or external intake group).
          if (researchChatId) {
            this.enqueueChat(role, researchChatId, msg, runId, 15);
            await this.drainOutbox();
          }
        },
      });

      // Publish or update Feishu research document in-place
      const docUrl = await this.publishTaskDocSafely(run, {
        docType: "research",
        stage: "research",
        authorRole: "planner",
        content: result.finalMarkdown,
        fallbackUrl: run.research_doc_url || "",
      });

      // Check conditional combo: research_then_development (only if requester holds workflow:development)
      const requester = this.resolveRunRequester(run);
      const canAutoDev = !requester || userHasPermission(requester, "workflow:development");
      if (
        run.kind === "research_then_development" &&
        canAutoDev &&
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

      await this.publishResearchAcceptanceCards({
        run,
        result,
        docUrl,
        researchChatId,
        requesterInWorkerGroup,
      });
    } catch (err) {
      this.handleWorkflowPhaseError(run, "research", err);
    }
  }

  private async publishTaskDocSafely(
    run: WorkflowRunRow,
    opts: {
      docType: "research" | "spec" | "acceptance";
      stage: "research" | "development";
      authorRole: "planner" | "spec_writer" | "developer";
      content: string;
      fallbackUrl: string;
    },
  ): Promise<string> {
    try {
      const pub = await measureOtherOperation(
        this.metricsStore,
        {
          name: "feishu_doc_publish",
          runId: run.run_id,
          stage: opts.stage,
          role: opts.authorRole,
          meta: { docType: opts.docType },
        },
        () =>
          this.larkCli.publishOrUpdateTaskDocument({
            runId: run.run_id,
            projectName: run.project_name,
            docType: opts.docType,
            authorRole: opts.authorRole,
            content: opts.content,
            workspaceDir: run.workspace_dir,
            requesterUnionId: run.requester_union_id,
            requesterChatId: run.thread_a_chat_id,
          }),
      );
      return pub.url || opts.fallbackUrl;
    } catch (err) {
      if (opts.docType === "research") {
        console.warn(`[ResearchPhase] Doc publish fallback warning: ${String(err)}`);
      }
      return opts.fallbackUrl;
    }
  }

  private async publishResearchAcceptanceCards(params: {
    run: WorkflowRunRow;
    result: Awaited<ReturnType<ResearchWorkflow["run"]>>;
    docUrl: string;
    researchChatId: string | null;
    requesterInWorkerGroup: boolean;
  }): Promise<void> {
    const { run, result, docUrl, researchChatId, requesterInWorkerGroup } = params;
    const runId = run.run_id;
    const latestRun = this.store.getWorkflowRun(runId) ?? run;
    const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(runId)}`;
    const cardCaps = this.getCardCapabilitiesForRun(latestRun);
    const decisionMentions = this.resolveHumanDecisionMentionOpenIds(latestRun);
    const baseSummaryLines = [
      result.consensusReached
        ? `✅ **SA-方案-导师** 与 **SA-方案-圣裁** 已在第 ${result.roundsExecuted} 轮达成一致。`
        : `⚠️ 满 ${result.roundsExecuted} 轮仍有未决分歧，已在文档末尾保留「未决分歧」待您拍板。`,
      result.openQuestions.length > 0
        ? `📌 **待决项**：${result.openQuestions.map((q) => `${q.id}${q.blocking ? "[BLOCKING]" : ""}`).join("、")}`
        : "📌 **待决项**：无阻塞项",
      docUrl
        ? `📄 **方案文档**：[打开飞书方案文档](${docUrl})`
        : `📁 **本地产物**：\`${run.workspace_dir}/research/final-plan.md\``,
    ];

    const acceptanceCard = buildStageAcceptanceCard({
      stage: "research",
      runId,
      projectName: run.project_name,
      summaryLines: [
        ...baseSummaryLines,
        "💡 请点击下方按钮手动确认验收通过或打回返工（也可在文档内评论自动改稿）。",
      ],
      docUrl: docUrl || undefined,
      dashboardUrl,
      allowStartDev: cardCaps.allowStartDev,
      allowDashboard: cardCaps.allowDashboard,
      mentionOpenIds: decisionMentions,
    });

    if (researchChatId) {
      const groupAcceptanceCard = !requesterInWorkerGroup
        ? buildStageAcceptanceCard({
            stage: "research",
            runId,
            projectName: run.project_name,
            summaryLines: [
              ...baseSummaryLines,
              "💡 管理员视图：可直接操作验收、打回或打开项目看板。",
            ],
            docUrl: docUrl || undefined,
            dashboardUrl,
            allowStartDev: true,
            allowDashboard: true,
            mentionOpenIds: decisionMentions,
          })
        : acceptanceCard;
      this.store.enqueueOutbox({
        id: `ob_res_grp_card_${runId}_${Date.now()}`,
        idempotency_key: `research_ready_grp_card:${runId}:r${result.roundsExecuted}:${Date.now()}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "chat_card",
        target_id: researchChatId,
        payload_json: JSON.stringify(groupAcceptanceCard),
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
    const stagePatch = {
      status: "调研待验收" as const,
      phase: "research_awaiting_acceptance",
      research_doc_url: docUrl || null,
    };

    if (latestRun.thread_a_root_msg_id) {
      this.store.transitionStageWithOutbox(
        runId,
        stagePatch,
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
    } else if (latestRun.requester_open_id || this.config.feishu.owner_open_id) {
      this.store.transitionStageWithOutbox(
        runId,
        stagePatch,
        {
          id: `ob_res_dm_${runId}_${Date.now()}`,
          idempotency_key: `research_ready_dm_card:${runId}:r${result.roundsExecuted}:${Date.now()}`,
          run_id: runId,
          bot_role: "commander",
          target_type: "dm_card",
          target_id: latestRun.requester_open_id || this.config.feishu.owner_open_id,
          payload_json: JSON.stringify(acceptanceCard),
          priority: 10,
          depends_on_id: null,
        },
        auditCtx,
      );
    } else {
      this.store.updateWorkflowRun(runId, stagePatch, auditCtx);
    }
    await this.drainOutbox();
  }

  private handleWorkflowPhaseError(
    run: WorkflowRunRow,
    stage: "research" | "development",
    err: unknown,
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    const label = stage === "research" ? "Research" : "Dev";
    if (this.stopped || (err instanceof AgentAbortError && /shutting down/i.test(msg))) {
      console.log(
        `[FeishuChannel] ${label} workflow ${run.run_id} interrupted by service shutdown; keeping status for resume.`,
      );
      return;
    }
    const latest = this.store.getWorkflowRun(run.run_id) ?? run;
    this.store.updateWorkflowRun(run.run_id, {
      status: stage === "research" ? "调研失败" : "研发失败",
      phase: stage === "research" ? "research_failed" : "dev_failed",
      metadata_json: mergeMetadataJson(latest.metadata_json, { lastError: msg }),
    });
    if (run.thread_a_root_msg_id) {
      this.enqueueReply(
        "commander",
        run.thread_a_root_msg_id,
        stage === "research"
          ? `❌ 调研执行失败（${run.run_id}）：${msg.slice(0, 300)}`
          : `❌ 研发流程失败（${run.run_id}）：${msg.slice(0, 300)}`,
        run.run_id,
        10,
      );
    }
  }

  async executeDevPhase(
    runId: string,
    researchMarkdown?: string | null,
    opts?: { startFromPhase?: "phase1" | "phase2"; humanDecisionNote?: string },
  ): Promise<void> {
    if (this.stopped) return;
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;

    const devChatId = await this.ensureStageWorkerGroup(runId, "development");
    const inboundAttachmentPaths = this.readRunAttachmentPaths(run);

    try {
      const res = await this.devOrchestrator.run({
        runId: run.run_id,
        projectName: run.project_name,
        prompt: run.prompt,
        intentContract: run.intent_contract,
        researchMarkdown,
        repoHint: run.repo_url,
        inboundAttachmentPaths,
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
          await this.enqueueArbitrationCards(run, devChatId, arbId, phase, summary);
        },
      });

      if (res.status === "needs_repo_setup") {
        await this.enqueueDevRepoSetupCard(run, res.setupReason);
        return;
      }
      if (res.status === "suspended_arbitration") {
        return;
      }

      const specUrl = res.specMarkdown
        ? await this.publishTaskDocSafely(run, {
            docType: "spec",
            stage: "development",
            authorRole: "spec_writer",
            content: res.specMarkdown,
            fallbackUrl: run.spec_doc_url || "",
          })
        : run.spec_doc_url || "";
      const accUrl = res.acceptanceMarkdown
        ? await this.publishTaskDocSafely(run, {
            docType: "acceptance",
            stage: "development",
            authorRole: "developer",
            content: res.acceptanceMarkdown,
            fallbackUrl: run.acceptance_doc_url || "",
          })
        : run.acceptance_doc_url || "";

      this.store.updateWorkflowRun(runId, {
        spec_doc_url: specUrl || null,
        acceptance_doc_url: accUrl || null,
      });

      if (res.delivery) {
        await this.publishDevAcceptanceCards(run, devChatId, res.delivery, accUrl);
      }
    } catch (err) {
      this.handleWorkflowPhaseError(run, "development", err);
    }
  }

  private async enqueueArbitrationCards(
    run: WorkflowRunRow,
    devChatId: string | null,
    arbId: string,
    phase: string,
    summary: string,
  ): Promise<void> {
    const runId = run.run_id;
    const latestArbRun = this.store.getWorkflowRun(runId) ?? run;
    const card = buildArbitrationCard(
      runId,
      arbId,
      phase,
      summary,
      undefined,
      this.resolveHumanDecisionMentionOpenIds(latestArbRun),
    );
    if (latestArbRun.thread_a_root_msg_id) {
      this.store.enqueueOutbox({
        id: `ob_arb_${arbId}`,
        idempotency_key: `arb_card:${arbId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "card",
        target_id: latestArbRun.thread_a_root_msg_id,
        payload_json: JSON.stringify(card),
        priority: 5,
        depends_on_id: null,
      });
    } else if (latestArbRun.requester_open_id || this.config.feishu.owner_open_id) {
      this.store.enqueueOutbox({
        id: `ob_arb_dm_${arbId}`,
        idempotency_key: `arb_card:${arbId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "dm_card",
        target_id: latestArbRun.requester_open_id || this.config.feishu.owner_open_id,
        payload_json: JSON.stringify(card),
        priority: 5,
        depends_on_id: null,
      });
    }
    if (devChatId) {
      this.store.enqueueOutbox({
        id: `ob_arb_grp_${arbId}`,
        idempotency_key: `arb_grp_card:${arbId}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "chat_card",
        target_id: devChatId,
        payload_json: JSON.stringify(card),
        priority: 6,
        depends_on_id: null,
      });
    }
    await this.drainOutbox();
  }

  private async enqueueDevRepoSetupCard(
    run: WorkflowRunRow,
    setupReason?: string,
  ): Promise<void> {
    const runId = run.run_id;
    const latestSetupRun = this.store.getWorkflowRun(runId) ?? run;
    const repoCard = buildRepoSetupCard({
      runId: latestSetupRun.run_id,
      projectName: latestSetupRun.project_name,
      setupReason: setupReason || "尚未指定目标 Git 代码仓库地址。",
      mentionOpenIds: this.resolveHumanDecisionMentionOpenIds(latestSetupRun),
    });
    if (latestSetupRun.thread_a_root_msg_id) {
      this.store.enqueueOutbox({
        id: `ob_repo_setup_${runId}_${Date.now()}`,
        idempotency_key: `repo_setup_card:${runId}:${Date.now()}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "card",
        target_id: latestSetupRun.thread_a_root_msg_id,
        payload_json: JSON.stringify(repoCard),
        priority: 8,
        depends_on_id: null,
      });
      await this.drainOutbox();
    } else if (latestSetupRun.requester_open_id || this.config.feishu.owner_open_id) {
      this.store.enqueueOutbox({
        id: `ob_repo_setup_dm_${runId}_${Date.now()}`,
        idempotency_key: `repo_setup_dm_card:${runId}:${Date.now()}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "dm_card",
        target_id: latestSetupRun.requester_open_id || this.config.feishu.owner_open_id,
        payload_json: JSON.stringify(repoCard),
        priority: 8,
        depends_on_id: null,
      });
      await this.drainOutbox();
    }
  }

  private async publishDevAcceptanceCards(
    run: WorkflowRunRow,
    devChatId: string | null,
    delivery: NonNullable<Awaited<ReturnType<DevelopmentOrchestrator["run"]>>["delivery"]>,
    accUrl: string,
  ): Promise<void> {
    const runId = run.run_id;
    const latestDevRun = this.store.getWorkflowRun(runId) ?? run;
    const dashboardUrl = `${this.config.server.public_url}/?q=${encodeURIComponent(runId)}`;
    const devCardCaps = this.getCardCapabilitiesForRun(latestDevRun);
    const summaryText = this.deliveryGate.formatFeishuAcceptanceSummary(
      latestDevRun.project_name,
      delivery,
      accUrl,
    );
    const devAcceptanceCard = buildStageAcceptanceCard({
      stage: "development",
      runId: latestDevRun.run_id,
      projectName: latestDevRun.project_name,
      summaryLines: [summaryText, "💡 请点击下方按钮手动确认验收通过或打回返工。"],
      docUrl: accUrl || undefined,
      previewUrl: delivery.previewUrl,
      dashboardUrl,
      allowStartDev: devCardCaps.allowStartDev,
      allowDashboard: devCardCaps.allowDashboard,
      mentionOpenIds: this.resolveHumanDecisionMentionOpenIds(latestDevRun),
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
    } else if (latestDevRun.requester_open_id || this.config.feishu.owner_open_id) {
      this.store.enqueueOutbox({
        id: `ob_dev_dm_${runId}_${Date.now()}`,
        idempotency_key: `dev_ready_dm_card:${runId}:${Date.now()}`,
        run_id: runId,
        bot_role: "commander",
        target_type: "dm_card",
        target_id: latestDevRun.requester_open_id || this.config.feishu.owner_open_id,
        payload_json: JSON.stringify(devAcceptanceCard),
        priority: 8,
        depends_on_id: null,
      });
    }
    await this.drainOutbox();
  }

  // =========================================================================
  // Bound Thread Actions, Arbitrations & Dashboard Stage Decisions
  // =========================================================================
  private async dispatchBoundRoute(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
    ctx?: {
      pendingArbitrationId?: string;
      actorUser?: ConfiguredUser;
    },
  ): Promise<void> {
    const actorUser = ctx?.actorUser;

    if (
      route.action !== "rework_task" &&
      (route.localPaths.length > 0 || route.attachmentSummaryMarkdown)
    ) {
      this.persistRunInboundAttachments(
        run.run_id,
        route.localPaths,
        route.attachmentSummaryMarkdown,
      );
    }

    switch (route.action) {
      case "status":
        this.enqueueBoundStatusReply(run, evt.messageId);
        return;
      case "cancel":
        await this.handleBoundCancel(run, evt.messageId);
        return;
      case "start_dev":
        await this.handleBoundStartDev(run, route, evt, actorUser);
        return;
      case "resolve_arbitration": {
        const arbId =
          ctx?.pendingArbitrationId ||
          this.store.findPendingArbitrationForRun(run.run_id)?.id;
        if (!arbId) return;
        await this.resolveArbitration(arbId, route.enrichedText, evt.senderOpenId, {
          triggerSource: "feishu_text",
          outcome: route.arbitrationOutcome,
        });
        return;
      }
      case "answer_clarification":
        await this.handleBoundClarificationAnswer(run, route, evt);
        return;
      case "supply_repo_setup":
        this.handleBoundSupplyRepoSetup(run, route, evt);
        return;
      case "edit_doc":
        await this.handleBoundEditDoc(run, route, evt, actorUser);
        return;
      case "rework_task":
        await this.handleBoundReworkTask(run, route, evt, actorUser);
        return;
      case "contextual_qa":
        if (route.qaAnswer) {
          this.enqueueReply("commander", evt.messageId, route.qaAnswer, run.run_id, 20);
          return;
        }
        await this.handleContextualQa("commander", run, route.enrichedText, evt.messageId);
        return;
    }
  }

  private enqueueBoundStatusReply(run: WorkflowRunRow, messageId: string): void {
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
    this.enqueueReply("commander", messageId, msg, run.run_id, 5);
  }

  private async handleBoundCancel(run: WorkflowRunRow, messageId: string): Promise<void> {
    const isDev = run.status.startsWith("研发");
    const nextStatus: DashboardStatus = isDev ? "研发失败" : "调研失败";
    const cancelledRun =
      this.store.updateWorkflowRun(run.run_id, {
        status: nextStatus,
        phase: "cancelled_by_owner",
      }) ?? run;
    await this.syncInteractiveCardsForStageDecision(cancelledRun, {
      stage: isDev ? "development" : "research",
      decision: "fail",
      triggerSource: "feishu_text",
    });
    this.enqueueReply(
      "commander",
      messageId,
      `🛑 已取消任务 ${run.run_id}（状态更新为 ${nextStatus}）。`,
      run.run_id,
      5,
    );
  }

  private async handleBoundStartDev(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
    actorUser?: ConfiguredUser,
  ): Promise<void> {
    if (actorUser && !userHasPermission(actorUser, "workflow:development")) {
      this.enqueueReply(
        "commander",
        evt.messageId,
        `🔒 当前账号角色（\`${actorUser.role}\`）暂未开通研发权限（\`workflow:development\`），无法启动研发阶段。`,
        run.run_id,
        5,
      );
      return;
    }
    const repoHint =
      route.repoHint || extractRepoHintFromText(route.enrichedText) || run.repo_url;
    this.enqueueReply(
      "commander",
      evt.messageId,
      `🚀 收到开工指令！正在为 ${run.run_id} 启动 SARA 两阶段研发工作流...`,
      run.run_id,
      5,
    );
    await this.applyStageDecision({
      runId: run.run_id,
      decision: "start_dev",
      feedback: route.enrichedText,
      repoUrl: repoHint || undefined,
      decidedBy: actorUser?.id || evt.senderOpenId,
      triggerSource: "feishu_text",
    });
  }

  private async handleBoundClarificationAnswer(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
  ): Promise<void> {
    const clar = this.store.getWaitingClarificationForRun(run.run_id);
    if (!clar) return;
    const questions = JSON.parse(clar.questions_json) as ClarificationQuestion[];
    const useDefaults = Boolean(route.clarificationUseDefaults);
    this.store.resolvePendingClarification(
      clar.id,
      useDefaults ? "skipped" : "resolved",
      JSON.stringify({ text: route.enrichedText }),
    );
    const clarMeta = this.readRunMetadataRecord(run);
    const contract = buildIntentContract({
      prompt: run.prompt,
      kind: run.kind,
      questions,
      userAnswers: route.enrichedText,
      usedDefaults: useDefaults,
      intentId: typeof clarMeta.intent_id === "string" ? clarMeta.intent_id : undefined,
      intentName: typeof clarMeta.intent_name === "string" ? clarMeta.intent_name : undefined,
      intentReason: typeof clarMeta.intent_reason === "string" ? clarMeta.intent_reason : undefined,
      imageOcrContext:
        typeof clarMeta.image_ocr_context === "string" ? clarMeta.image_ocr_context : undefined,
    });
    const updatedClarRun =
      this.store.updateWorkflowRun(run.run_id, {
        intent_contract: contract,
        status: run.kind === "development" ? "研发中" : "调研中",
        phase: "clarification_resolved",
      }) ?? run;
    await this.syncInteractiveCardsForClarification(
      updatedClarRun,
      clar.id,
      clar.round,
      questions,
      useDefaults
        ? "✅ 已采用推荐默认值，正在开工（来自飞书消息指令）"
        : "✅ 已收到您的澄清确认，正在开工（来自飞书消息指令）",
    );
    await this.launchDispatchedRun(run.run_id, evt.messageId);
  }

  private handleBoundSupplyRepoSetup(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
  ): void {
    const repoHint =
      route.repoHint ||
      extractRepoHintFromText(route.enrichedText) ||
      route.enrichedText.trim();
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
  }

  private async handleBoundEditDoc(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
    actorUser?: ConfiguredUser,
  ): Promise<void> {
    const docType: "research" | "spec" =
      route.docType ??
      (run.spec_doc_url && (run.status.startsWith("研发") || run.phase.startsWith("dev_"))
        ? "spec"
        : "research");
    const requiredPerm = docType === "spec" ? "workflow:development" : "workflow:research";
    if (actorUser && !userHasPermission(actorUser, requiredPerm)) {
      this.enqueueReply(
        "commander",
        evt.messageId,
        `🔒 当前账号角色（\`${actorUser.role}\`）暂未开通 \`${requiredPerm}\` 权限，无法修改该文档。`,
        run.run_id,
        8,
      );
      return;
    }
    const binding = this.resolveDocumentBindingForRun(run, docType);
    if (binding && this.docCommentService) {
      const authorDisplay =
        this.config.feishu.bots[binding.author_role as RoleName]?.display_name || "SA-方案-导师";
      this.enqueueReply(
        "commander",
        evt.messageId,
        `📝 收到文档修改要求，已加入文档串行改稿队列并交由 **${authorDisplay}** 基于最新在线文档原地修订（${binding.title}），完成后会立即通知您。`,
        run.run_id,
        8,
      );
      runDetached(`chat-doc-edit:${run.run_id}:commander`, () =>
        this.runChatDocumentEdit({
          run,
          binding,
          instruction: route.enrichedText,
          evt,
          forceEdit: true,
          attachmentPaths: route.localPaths,
          ocrSummary: route.attachmentSummaryMarkdown,
        }),
      );
      return;
    }
    await this.dispatchCheckedRework(run, docType === "spec" ? "development" : "research", route, evt, actorUser);
  }

  private async handleBoundReworkTask(
    run: WorkflowRunRow,
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
    actorUser?: ConfiguredUser,
  ): Promise<void> {
    const targetStage: "research" | "development" =
      route.stage ??
      (run.status.startsWith("研发") || run.phase.startsWith("dev_") ? "development" : "research");
    const requiredPerm = targetStage === "development" ? "workflow:development" : "workflow:research";
    if (actorUser && !userHasPermission(actorUser, requiredPerm)) {
      this.enqueueReply(
        "commander",
        evt.messageId,
        `🔒 当前账号角色（\`${actorUser.role}\`）暂未开通 \`${requiredPerm}\` 权限，无法执行该阶段返工。`,
        run.run_id,
        8,
      );
      return;
    }
    await this.dispatchCheckedRework(run, targetStage, route, evt, actorUser);
  }

  private async dispatchCheckedRework(
    run: WorkflowRunRow,
    stage: "research" | "development",
    route: UnifiedBoundThreadResult,
    evt: FeishuInboundEvent,
    actorUser?: ConfiguredUser,
  ): Promise<void> {
    if (actorUser) {
      const reworkQuota = this.checkUserQuotaForRework(actorUser, run);
      if (!reworkQuota.allowed) {
        this.enqueueReply("commander", evt.messageId, reworkQuota.reason, run.run_id, 8);
        return;
      }
    }
    this.store.incrementRunReworkCount(run.run_id);
    await this.dispatchTaskToStageWorker(run.run_id, {
      mode: "rework",
      stage,
      instruction: route.enrichedText,
      replyToMessageId: evt.messageId,
      localAttachments: route.localPaths,
      ocrSummary: route.attachmentSummaryMarkdown,
      triggerSource: "feishu_text",
    });
  }

  async resolveArbitration(
    arbitrationId: string,
    decision: string,
    decidedBy: string,
    opts?: {
      triggerSource?: string;
      excludeMessageId?: string;
      outcome?: ArbitrationOutcomeKind;
    },
  ): Promise<{ ok: boolean; arbitration?: ArbitrationRow }> {
    const resolved = this.store.resolveArbitration(arbitrationId, decision, decidedBy);
    if (!resolved) return { ok: false };
    const run = this.store.getWorkflowRun(resolved.run_id);
    if (!run) return { ok: true, arbitration: resolved };

    // Prefer explicit structured outcome (from card button enum or LLM semantic router);
    // fall back to text heuristic ONLY for external free-text API callers without outcome.
    const outcome: ArbitrationOutcomeKind =
      opts?.outcome ??
      (/取消|终止|cancel|fail/i.test(decision)
        ? "cancel_task"
        : /批准|进入开发|通过/i.test(decision)
          ? "approve_continue"
          : "revise_more");

    if (outcome === "cancel_task") {
      this.store.updateWorkflowRun(run.run_id, {
        status: "研发失败",
        phase: "arbitration_cancelled",
      });
    } else if (resolved.phase === "dev_phase1") {
      const startFromPhase = outcome === "approve_continue" ? "phase2" : "phase1";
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

    const latestRun = this.store.getWorkflowRun(run.run_id) ?? run;
    await this.syncInteractiveCardsForArbitration(latestRun, resolved, decision, {
      triggerSource: opts?.triggerSource ?? (decidedBy === "dashboard_owner" ? "dashboard" : undefined),
      excludeMessageId: opts?.excludeMessageId,
    });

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
    excludeMessageId?: string;
  }): Promise<WorkflowRunRow | undefined> {
    if (this.decisionLocks.has(params.runId)) {
      return this.store.getWorkflowRun(params.runId);
    }
    this.decisionLocks.add(params.runId);

    try {
      const txState: {
        scheduleFn: (() => void) | null;
        resolvedStage: "research" | "development";
        enteredAwaitingReworkInput: boolean;
        shouldPromptReworkInput: boolean;
      } = {
        scheduleFn: null,
        resolvedStage: "research",
        enteredAwaitingReworkInput: false,
        shouldPromptReworkInput: false,
      };

      const updated = this.store.transaction(() =>
        this.executeStageDecisionInTx(params, txState),
      );

      if (updated) {
        await this.syncInteractiveCardsForStageDecision(updated, {
          stage: txState.resolvedStage,
          decision: params.decision,
          triggerSource:
            params.triggerSource ??
            (params.decidedBy === "dashboard_owner" ? "dashboard" : undefined),
          excludeMessageId: params.excludeMessageId,
          awaitingReworkInput: txState.enteredAwaitingReworkInput,
        });

        if (txState.shouldPromptReworkInput) {
          await this.enqueueAwaitingReworkPrompt(updated, txState.resolvedStage, params.decision);
        }
      }

      if (txState.scheduleFn) {
        txState.scheduleFn();
      }
      return updated ? (this.store.getWorkflowRun(updated.run_id) ?? updated) : undefined;
    } finally {
      this.decisionLocks.delete(params.runId);
    }
  }

  private executeStageDecisionInTx(
    params: {
      runId: string;
      decision: StageDecisionKind;
      feedback?: string;
      repoUrl?: string;
      decidedBy: string;
      triggerSource?: string;
    },
    txState: {
      scheduleFn: (() => void) | null;
      resolvedStage: "research" | "development";
      enteredAwaitingReworkInput: boolean;
      shouldPromptReworkInput: boolean;
    },
  ): WorkflowRunRow | undefined {
    const run = this.store.getWorkflowRun(params.runId);
    if (!run) return undefined;

    const meta = this.readRunMetadataRecord(run);
    const isDevStage = run.status.startsWith("研发") || run.phase.startsWith("dev_");
    const stage: "research" | "development" =
      params.decision === "start_dev" ? "development" : isDevStage ? "development" : "research";
    txState.resolvedStage = stage;

    // CAS idempotency guards against duplicate concurrent clicks
    if (params.decision === "start_dev" && run.status === "研发中") return run;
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

    const rawFeedback = params.feedback?.trim() ?? "";
    const isPromptlessReworkOrReopen =
      (params.decision === "rework" || params.decision === "reopen") &&
      (!rawFeedback || rawFeedback === "飞书卡片点击打回返工，请按意见继续完善");

    if (
      isPromptlessReworkOrReopen &&
      Boolean(meta.awaiting_rework_input) &&
      meta.rework_stage === stage
    ) {
      txState.enteredAwaitingReworkInput = true;
      return run;
    }

    const audit = {
      triggerSource: params.triggerSource || "dashboard",
      actor: params.decidedBy,
      reason:
        rawFeedback ||
        (isPromptlessReworkOrReopen
          ? params.decision === "reopen"
            ? `已${stage === "development" ? "重启研发" : "重开调研"}，等待主串回复新的调整指令`
            : "已打回返工，等待主串回复打回原因与修改建议"
          : `阶段决策: ${params.decision}`),
      metadata: { stage, decision: params.decision },
    };

    this.store.recordStageReview({
      id: `rev_${run.run_id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      run_id: run.run_id,
      stage,
      decision: params.decision,
      feedback: rawFeedback || null,
      decided_by: params.decidedBy,
    });

    const clearReworkWaitPatch = meta.awaiting_rework_input
      ? {
          metadata_json: mergeMetadataJson(run.metadata_json, {
            awaiting_rework_input: false,
            rework_stage: null,
          }),
        }
      : {};

    if (params.decision === "approve" || params.decision === "override_approve") {
      return this.store.updateWorkflowRun(
        run.run_id,
        {
          status: stage === "research" ? "调研成功" : "研发成功",
          phase:
            params.decision === "override_approve"
              ? `${stage}_override_approved`
              : `${stage}_approved`,
          ...clearReworkWaitPatch,
        },
        audit,
      );
    }

    if (params.decision === "fail") {
      return this.store.updateWorkflowRun(
        run.run_id,
        {
          status: stage === "research" ? "调研失败" : "研发失败",
          phase: `${stage}_rejected`,
          ...clearReworkWaitPatch,
        },
        audit,
      );
    }

    if (params.decision === "start_dev") {
      const repoHint =
        params.repoUrl?.trim() || extractRepoHintFromText(rawFeedback) || run.repo_url;
      const next = this.store.updateWorkflowRun(
        run.run_id,
        {
          kind: "development",
          status: "研发中",
          phase: "dev_starting",
          repo_url: repoHint,
          ...clearReworkWaitPatch,
        },
        audit,
      );
      txState.scheduleFn = () => {
        runDetached(`decision-start-dev:${run.run_id}`, () =>
          this.launchStageWorker(run.run_id, { mode: "new_task", stage: "development" }),
        );
      };
      return next;
    }

    if (isPromptlessReworkOrReopen) {
      txState.enteredAwaitingReworkInput = true;
      txState.shouldPromptReworkInput = true;
      return this.store.updateWorkflowRun(
        run.run_id,
        {
          status: stage === "development" ? "研发待验收" : "调研待验收",
          phase:
            stage === "development"
              ? "dev_awaiting_rework_input"
              : "research_awaiting_rework_input",
          metadata_json: mergeMetadataJson(run.metadata_json, {
            awaiting_rework_input: true,
            rework_stage: stage,
            rework_action: params.decision,
          }),
        },
        audit,
      );
    }

    const feedback =
      rawFeedback ||
      (params.decision === "reopen"
        ? "人工重开任务，请复核并继续完善"
        : "请根据验收反馈继续完善修改");
    const isResearch = stage === "research";
    const next = this.store.updateWorkflowRun(
      run.run_id,
      {
        status: isResearch ? "调研中" : "研发中",
        phase: isResearch
          ? params.decision === "reopen"
            ? "research_reopened"
            : "research_rework"
          : params.decision === "reopen"
            ? "dev_reopened"
            : "dev_rework",
        ...clearReworkWaitPatch,
      },
      audit,
    );
    txState.scheduleFn = () => {
      runDetached(`decision-${stage}:${run.run_id}`, () =>
        this.launchStageWorker(run.run_id, {
          mode: "rework",
          stage,
          instruction: isResearch ? feedback : `验收操作（${params.decision}）：${feedback}`,
        }),
      );
    };
    return next;
  }

  private async enqueueAwaitingReworkPrompt(
    updated: WorkflowRunRow,
    stage: "research" | "development",
    decision: StageDecisionKind,
  ): Promise<void> {
    const isDev = stage === "development";
    const stageLabel = isDev ? "研发" : "调研";
    const promptText =
      decision === "reopen"
        ? [
            `收到，已为您${isDev ? "重启研发" : "重开调研"}（\`${updated.run_id}\`），当前先暂停推进、等待您的新指令。`,
            "",
            "请直接在本话题告诉我本次重启的调整方向、待修复问题或补充要求（支持文字、图片、PDF 等附件）。收到您的回复后，我会立即解析并分流至原协作群，开启新一轮导师处理与圣裁审核流程。",
          ].join("\n")
        : [
            `收到，已为您打回${stageLabel}返工（\`${updated.run_id}\`），当前先暂停推进、等待您的修改建议。`,
            "",
            "请直接在本话题告诉我这次打回的原因、具体修复建议或补充材料（支持文字、图片、PDF 等附件）。收到您的回复后，我会立即解析并沿用原意图与原协作群，通知导师修改、圣裁复审并原地更新原文档。",
          ].join("\n");
    if (updated.thread_a_root_msg_id) {
      this.enqueueReply("commander", updated.thread_a_root_msg_id, promptText, updated.run_id, 6);
    } else if (updated.requester_open_id || this.config.feishu.owner_open_id) {
      this.store.enqueueOutbox({
        id: `ob_rework_wait_${updated.run_id}_${Date.now()}`,
        idempotency_key: `rework_wait:${updated.run_id}:${Date.now()}`,
        run_id: updated.run_id,
        bot_role: "commander",
        target_type: "dm_text",
        target_id: updated.requester_open_id || this.config.feishu.owner_open_id,
        payload_json: JSON.stringify({ text: promptText }),
        priority: 6,
        depends_on_id: null,
      });
    }
    await this.drainOutbox();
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
    const actorUser = this.resolveAuthorizedUser(action.operatorOpenId, action.operatorUnionId);
    if (!actorUser) {
      return { toast: { type: "warning", content: "当前账号未开通操作权限" } };
    }
    const actor = actorUser.id || action.operatorOpenId || action.operatorUnionId || "feishu_card";
    const kind = String(action.actionValue.action || "");

    if (kind === "resolve_clarification") {
      return this.handleClarificationCardAction(action, actorUser, actor);
    }
    if (kind === "resolve_arbitration") {
      return this.handleArbitrationCardAction(action, actorUser, actor);
    }
    if (kind === "stage_decision") {
      return this.handleStageDecisionCardAction(action, actorUser, actor);
    }
    return { toast: { type: "info", content: "操作已收到" } };
  }

  private async handleClarificationCardAction(
    action: FeishuCardAction,
    actorUser: ConfiguredUser,
    actor: string,
  ): Promise<Record<string, unknown>> {
    try {
      const runId = String(action.actionValue.runId || "");
      const clarId = String(action.actionValue.clarificationId || "");
      const run = this.store.getWorkflowRun(runId);
      if (!run) {
        return { toast: { type: "error", content: `未找到任务 ${runId}` } };
      }
      if (!this.canActorOperateRun(actorUser, run)) {
        return { toast: { type: "warning", content: "仅任务需求方或管理员可确认澄清" } };
      }
      const clar = this.store.getWaitingClarificationForRun(runId);
      if (!clar || (clarId && clar.id !== clarId)) {
        return { toast: { type: "info", content: "该澄清已完成或已开始执行" } };
      }
      const questions = JSON.parse(clar.questions_json) as ClarificationQuestion[];
      this.store.resolvePendingClarification(
        clar.id,
        "skipped",
        JSON.stringify({ text: "按默认开始（飞书卡片按钮）", actor }),
      );
      const clarMeta = this.readRunMetadataRecord(run);
      const contract = buildIntentContract({
        prompt: run.prompt,
        kind: run.kind,
        questions,
        userAnswers: "采用全部推荐默认值（飞书卡片确认）",
        usedDefaults: true,
        intentId: typeof clarMeta.intent_id === "string" ? clarMeta.intent_id : undefined,
        intentName: typeof clarMeta.intent_name === "string" ? clarMeta.intent_name : undefined,
        intentReason: typeof clarMeta.intent_reason === "string" ? clarMeta.intent_reason : undefined,
        imageOcrContext:
          typeof clarMeta.image_ocr_context === "string" ? clarMeta.image_ocr_context : undefined,
      });
      const updatedRun =
        this.store.updateWorkflowRun(runId, {
          intent_contract: contract,
          status: run.kind === "development" ? "研发中" : "调研中",
          phase: "clarification_resolved",
        }) ?? run;
      const banner = "✅ 已采用推荐默认值，正在开工";
      await this.syncInteractiveCardsForClarification(
        updatedRun,
        clar.id,
        clar.round,
        questions,
        banner,
        { excludeMessageId: action.openMessageId },
      );
      runDetached(`clar-launch:${runId}`, () =>
        this.launchDispatchedRun(runId, updatedRun.thread_a_root_msg_id ?? undefined),
      );
      const resolvedCard = buildClarificationCard({
        runId,
        projectName: updatedRun.project_name,
        clarificationId: clar.id,
        round: clar.round,
        questions,
        resolvedBanner: banner,
      });
      return {
        toast: { type: "success", content: "已按推荐默认值开工" },
        card: { type: "raw", data: resolvedCard },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { toast: { type: "error", content: `澄清处理失败：${msg.slice(0, 120)}` } };
    }
  }

  private async handleArbitrationCardAction(
    action: FeishuCardAction,
    actorUser: ConfiguredUser,
    actor: string,
  ): Promise<Record<string, unknown>> {
    try {
      const arbId = String(action.actionValue.arbitrationId || "");
      const arbDecision = String(action.actionValue.decision || "");
      const existingArb = this.store.getArbitration(arbId);
      const arbRun = existingArb ? this.store.getWorkflowRun(existingArb.run_id) : undefined;
      if (arbRun && !this.canActorOperateRun(actorUser, arbRun)) {
        return { toast: { type: "warning", content: "仅任务需求方或管理员可执行此仲裁" } };
      }
      const arbOutcomeRaw = action.actionValue.outcome;
      const arbOutcome: ArbitrationOutcomeKind | undefined =
        arbOutcomeRaw === "approve_continue" ||
        arbOutcomeRaw === "revise_more" ||
        arbOutcomeRaw === "cancel_task"
          ? arbOutcomeRaw
          : undefined;
      const res = await this.resolveArbitration(arbId, arbDecision, actor, {
        triggerSource: "feishu_card",
        excludeMessageId: action.openMessageId,
        outcome: arbOutcome,
      });
      const arb = res.arbitration ?? this.store.getArbitration(arbId);
      if (arb) {
        const resolvedCard = buildArbitrationCard(
          arb.run_id,
          arb.id,
          arb.phase,
          arb.summary,
          `✅ 已完成仲裁：${arb.decision || arbDecision}`,
        );
        return {
          toast: { type: "success", content: "仲裁决定已生效，任务正在续跑" },
          card: { type: "raw", data: resolvedCard },
        };
      }
      return { toast: { type: "success", content: "仲裁决定已生效，任务正在续跑" } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { toast: { type: "error", content: `仲裁处理失败：${msg.slice(0, 120)}` } };
    }
  }

  private async handleStageDecisionCardAction(
    action: FeishuCardAction,
    actorUser: ConfiguredUser,
    actor: string,
  ): Promise<Record<string, unknown>> {
    const runId = String(action.actionValue.runId || "");
    const rawDecision = String(action.actionValue.decision || "");
    const stage = action.actionValue.stage === "development" ? "development" : "research";
    const run = this.store.getWorkflowRun(runId);
    if (!run) {
      return { toast: { type: "error", content: `未找到任务 ${runId}` } };
    }
    if (!this.canActorOperateRun(actorUser, run)) {
      return { toast: { type: "warning", content: "仅该任务的需求方或管理员可操作此卡片" } };
    }
    if (
      rawDecision === "approve_and_start_dev" &&
      !userHasPermission(actorUser, "workflow:development")
    ) {
      return {
        toast: { type: "warning", content: "当前角色未开通研发权限，请点「验收通过」即可" },
      };
    }
    if (rawDecision === "rework") {
      const reworkQuota = this.checkUserQuotaForRework(actorUser, run);
      if (!reworkQuota.allowed) {
        return {
          toast: { type: "warning", content: reworkQuota.reason.replace(/\*\*/g, "").slice(0, 100) },
        };
      }
    }

    const cardCaps = this.getCardCapabilitiesForRun(run);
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
          (stage === "research" ? targetRun.research_doc_url : targetRun.acceptance_doc_url) ||
          undefined,
        previewUrl: targetRun.preview_url || undefined,
        dashboardUrl,
        allowStartDev: cardCaps.allowStartDev,
        allowDashboard: cardCaps.allowDashboard,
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
          excludeMessageId: action.openMessageId,
        });
        await this.applyStageDecision({
          runId,
          decision: "start_dev",
          feedback: "飞书卡片一键启动研发",
          decidedBy: actor,
          triggerSource: "feishu_card",
          excludeMessageId: action.openMessageId,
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
                ? ""
                : "飞书卡片点击驳回",
          decidedBy: actor,
          triggerSource: "feishu_card",
          excludeMessageId: action.openMessageId,
        });
        resolvedLabel =
          rawDecision === "approve"
            ? "✅ 已手动确认：验收通过"
            : rawDecision === "rework"
              ? "🔄 已打回返工，请在话题中回复修改原因或建议（支持图片/PDF）"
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
        (stage === "development" && ["研发成功", "研发失败"].includes(latest.status));
      if (alreadyResolved) {
        const infoBanner = `ℹ️ 当前状态已是「${latest.status}」（已处理）`;
        return {
          toast: { type: "info", content: `任务当前已是「${latest.status}」，无需重复操作` },
          card: { type: "raw", data: buildUpdatedCard(latest, infoBanner) },
        };
      }
      return { toast: { type: "error", content: msg.slice(0, 120) } };
    }

    const updated = this.store.getWorkflowRun(runId) ?? run;
    return {
      toast: { type: "success", content: resolvedLabel },
      card: { type: "raw", data: buildUpdatedCard(updated, resolvedLabel) },
    };
  }

  private async handleContextualQa(
    role: RoleName,
    run: WorkflowRunRow,
    question: string,
    replyToMessageId: string,
  ): Promise<void> {
    try {
      const canonicalResearchTitle = formatTaskDocTitle(
        run.run_id,
        "research",
        run.project_name,
      );
      const res = await this.agents.getByRole(role).run({
        label: `contextual-qa:${run.run_id}`,
        runId: run.run_id,
        stage: run.status.startsWith("研发") ? "development" : "research",
        systemPrompt: [
          `你是 ${this.config.feishu.bots[role].display_name}（${role}）。`,
          `当前上下文任务：${run.run_id}「${run.project_name}」，状态=${run.status}，分支=${run.branch_name || "无"}。`,
          run.research_doc_url ? `已绑定方案文档：${run.research_doc_url}` : "",
          run.spec_doc_url ? `已绑定 Spec 文档：${run.spec_doc_url}` : "",
          run.acceptance_doc_url ? `已绑定验收文档：${run.acceptance_doc_url}` : "",
          `规范飞书文档标题格式：\`${canonicalResearchTitle}\`（严格遵循 \`<项目编号> | <方案/spec/验收> | <任务标题>\`，严禁省略前缀）。`,
          "严格约束：",
          "1. 请基于当前任务事实简明回答用户问题。",
          "2. **严禁自行调用 `lark-cli docs +create` 另建独立飞书文档**！文档由工作流统一归档在 `10-任务/YYYY-MM/` 并原地更新，避免在云空间根目录产生标题不规范的重复副本。",
        ]
          .filter(Boolean)
          .join("\n"),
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

  private async finalizeCreatedWorkerGroup(params: {
    chatId: string;
    stage: "research" | "development";
    botIds: string[];
    workspaceDir: string;
    needUserBotInvite: boolean;
  }): Promise<string> {
    if (params.needUserBotInvite) {
      await this.larkCli
        .inviteBotsAsUser(params.chatId, params.botIds, params.workspaceDir)
        .catch(() => {});
    }
    const labelName =
      params.stage === "research"
        ? this.config.feishu.chat_group_labels?.research
        : this.config.feishu.chat_group_labels?.development;
    if (labelName) {
      const tagRes = await this.larkCli
        .assignChatToFeedGroupByName(params.chatId, labelName, params.workspaceDir)
        .catch((e: unknown) => ({
          ok: false,
          diagnostic: e instanceof Error ? e.message : String(e),
        }));
      if (!tagRes.ok && tagRes.diagnostic) {
        console.warn(
          `[FeishuChannel] Feed group tag "${labelName}" skipped for ${params.chatId}: ${tagRes.diagnostic}`,
        );
      }
    }
    return params.chatId;
  }

  private async generatePermanentChatShareLink(
    cmd: FeishuBotRuntime,
    chatId: string,
  ): Promise<string | undefined> {
    try {
      const linkRes = await cmd.client.im.chat.link({
        path: { chat_id: chatId },
        data: { validity_period: "permanently" },
      });
      const url = linkRes?.data?.share_link;
      return typeof url === "string" && url.trim() ? url.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private async tryCreateOwnerFallbackGroup(params: {
    cmd: FeishuBotRuntime;
    run: WorkflowRunRow;
    stage: "research" | "development";
    botIds: string[];
    ownerOnlyMembers: string[];
    isExternalRequester: boolean;
    requesterOpenId: string;
    requesterUnionId: string;
    tryCreate: (members: string[], externalFlag: boolean, withBots: boolean) => Promise<string | null>;
  }): Promise<{
    result?: { chatId: string; requesterIncluded: boolean; shareLink?: string };
    lastErr?: unknown;
  }> {
    const attempts: Array<{ extMode: boolean; withBots: boolean }> = (
      params.isExternalRequester ? [true, false] : [false]
    ).flatMap((extMode) => [
      { extMode, withBots: true },
      { extMode, withBots: false },
    ]);

    let lastErr: unknown = null;
    for (const { extMode, withBots } of attempts) {
      try {
        const chatId = await params.tryCreate(params.ownerOnlyMembers, extMode, withBots);
        if (!chatId) continue;
        await this.finalizeCreatedWorkerGroup({
          chatId,
          stage: params.stage,
          botIds: params.botIds,
          workspaceDir: params.run.workspace_dir,
          needUserBotInvite: !withBots,
        });
        let requesterIncluded = false;
        if (extMode && (params.requesterUnionId || params.requesterOpenId)) {
          const inv = await this.larkCli
            .inviteUserToChatAsUser(
              chatId,
              params.requesterUnionId || params.requesterOpenId,
              params.requesterUnionId ? "union_id" : "open_id",
              params.run.workspace_dir,
            )
            .catch(() => ({ ok: false }));
          requesterIncluded = inv.ok;
        }
        const shareLink =
          extMode && !requesterIncluded
            ? await this.generatePermanentChatShareLink(params.cmd, chatId)
            : undefined;
        return { result: { chatId, requesterIncluded, shareLink } };
      } catch (err) {
        lastErr = err;
      }
    }
    return { lastErr };
  }

  async createStageWorkerTopicGroup(
    run: WorkflowRunRow,
    stage: "research" | "development",
    groupName: string,
  ): Promise<{ chatId: string; requesterIncluded: boolean; shareLink?: string } | null> {
    const cmd = this.bots.get("commander");
    if (!cmd) return null;

    const stageRoles: RoleName[] =
      stage === "research"
        ? ["planner", "plan_reviewer"]
        : ["spec_writer", "developer", "dev_reviewer"];
    const botIds = stageRoles
      .map((r) => this.config.feishu.bots[r].app_id)
      .filter(Boolean);

    // Owner (admin) is ALWAYS invited into every task's worker group as group owner
    const ownerOpenId = this.config.feishu.owner_open_id?.trim() || "";
    const requesterOpenId = run.requester_open_id?.trim() || "";
    const requesterUnionId = run.requester_union_id?.trim() || "";
    const isExternalRequester = Boolean(this.resolveRunRequester(run)?.isExternal);
    const allMembers = Array.from(new Set([ownerOpenId, requesterOpenId].filter(Boolean)));
    const ownerOnlyMembers = ownerOpenId ? [ownerOpenId] : allMembers;
    const isSameAsOwner = !requesterOpenId || requesterOpenId === ownerOpenId;

    const tryCreate = async (
      members: string[],
      externalFlag: boolean,
      withBots: boolean,
    ): Promise<string | null> => {
      const base = {
        name: groupName,
        description: `Super Agent ${stage === "research" ? "研究" : "研发"}协作话题群 (${run.run_id})`,
        chat_mode: "topic" as const,
        chat_type: "private" as const,
        ...(externalFlag ? { external: true } : {}),
        owner_id: ownerOpenId || requesterOpenId || undefined,
        user_id_list: members,
      };
      const resp = await cmd.client.im.chat.create({
        params: { user_id_type: "open_id", set_bot_manager: true },
        data: withBots ? { ...base, bot_id_list: botIds } : base,
      });
      return resp?.data?.chat_id ? String(resp.data.chat_id) : null;
    };

    // 1) Try creating group with BOTH owner + requester (first with bots, then personal-edition fallback)
    let lastErr: unknown = null;
    for (const withBots of [true, false]) {
      try {
        const chatId = await tryCreate(allMembers, isExternalRequester, withBots);
        if (chatId) {
          return {
            chatId: await this.finalizeCreatedWorkerGroup({
              chatId,
              stage,
              botIds,
              workspaceDir: run.workspace_dir,
              needUserBotInvite: !withBots,
            }),
            requesterIncluded: true,
          };
        }
      } catch (err) {
        lastErr = err;
      }
    }

    // 2) External-requester two-step recovery (when Bot hits 232043 on un-paired external user)
    if (!isSameAsOwner && ownerOnlyMembers.length > 0) {
      const fb = await this.tryCreateOwnerFallbackGroup({
        cmd,
        run,
        stage,
        botIds,
        ownerOnlyMembers,
        isExternalRequester,
        requesterOpenId,
        requesterUnionId,
        tryCreate,
      });
      if (fb.result) return fb.result;
      if (fb.lastErr) lastErr = fb.lastErr;
    }

    if (lastErr) {
      const errResp = asRecord(asRecord(lastErr)?.response);
      console.warn(
        `[FeishuChannel] createStageWorkerTopicGroup failed: ${JSON.stringify(errResp?.data || (lastErr instanceof Error ? lastErr.message : lastErr)).slice(0, 300)}`,
      );
    }
    return null;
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

  private trackOutboxCardIfSent(
    row: OutboxMessageRow,
    payload: Record<string, unknown>,
    sentMsgId: string | null,
  ): void {
    if (!row.run_id || !sentMsgId) return;
    const meta = inferCardTrackingMeta(row, payload);
    this.trackInteractiveCard(row.run_id, {
      messageId: sentMsgId,
      role: row.bot_role as RoleName,
      ...meta,
      createdAt: new Date().toISOString(),
    });
  }

  private async deliverReplyOutbox(
    bot: FeishuBotRuntime,
    row: OutboxMessageRow,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const text = String(payload.text || "");
    const title = typeof payload.title === "string" ? payload.title : undefined;
    const useRich = shouldRenderAsRichPost(text);
    const postContent = useRich ? JSON.stringify(buildFeishuPostPayload(text, { title })) : "";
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
  }

  private async sendChatPostWithPlainFallback(
    client: lark.Client,
    chatId: string,
    postContent: string,
    plainText: string,
    contextLabel: string,
    rethrowGroupBlocked = false,
  ): Promise<void> {
    try {
      const res = await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "post", content: postContent },
      });
      assertFeishuOk(res, `${contextLabel} post`);
    } catch (postErr) {
      const errStr = postErr instanceof Error ? postErr.message : String(postErr);
      if (rethrowGroupBlocked && (errStr.includes("230003") || errStr.includes("230002"))) {
        throw postErr;
      }
      const textRes = await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: plainText }) },
      });
      assertFeishuOk(textRes, `${contextLabel} text fallback`);
    }
  }

  private async deliverChatOutbox(
    bot: FeishuBotRuntime,
    row: OutboxMessageRow,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const text = String(payload.text || "");
    const title = typeof payload.title === "string" ? payload.title : undefined;
    const postContent = JSON.stringify(buildFeishuPostPayload(text, { title }));
    try {
      await this.sendChatPostWithPlainFallback(
        bot.client,
        row.target_id,
        postContent,
        text,
        "Feishu chat",
        true,
      );
    } catch (chatErr) {
      // Graceful personal-edition relay via commander (group manager) with role attribution
      const cmd = this.bots.get("commander");
      if (!cmd || row.bot_role === "commander") throw chatErr;
      const roleLabel =
        this.config.feishu.bots[row.bot_role as RoleName]?.display_name || row.bot_role;
      const relayPost = JSON.stringify(
        buildFeishuPostPayload(text, { title, rolePrefix: `【${roleLabel}】` }),
      );
      await this.sendChatPostWithPlainFallback(
        cmd.client,
        row.target_id,
        relayPost,
        `【${roleLabel}】\n${text}`,
        "Commander relay",
      );
    }
  }

  private async deliverCardOutbox(
    bot: FeishuBotRuntime,
    row: OutboxMessageRow,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const content = JSON.stringify(payload);
    if (row.target_type === "chat_card" || row.target_type === "dm_card") {
      const receiveIdType = row.target_type === "dm_card" ? "open_id" : "chat_id";
      const res = await bot.client.im.message.create({
        params: { receive_id_type: receiveIdType },
        data: { receive_id: row.target_id, msg_type: "interactive", content },
      });
      assertFeishuOk(res, `Feishu ${row.target_type}`);
      this.trackOutboxCardIfSent(row, payload, extractFeishuMessageId(res));
      return;
    }

    let sentMsgId: string | null = null;
    try {
      const res = await bot.client.im.message.reply({
        path: { message_id: row.target_id },
        data: { msg_type: "interactive", content, reply_in_thread: true },
      });
      assertFeishuOk(res, "Feishu card reply");
      sentMsgId = extractFeishuMessageId(res);
    } catch {
      const fbRes = await bot.client.im.message.reply({
        path: { message_id: row.target_id },
        data: { msg_type: "interactive", content },
      });
      assertFeishuOk(fbRes, "Feishu card reply fallback");
      sentMsgId = extractFeishuMessageId(fbRes);
    }
    this.trackOutboxCardIfSent(row, payload, sentMsgId);
  }

  private async deliverDmTextOutbox(
    bot: FeishuBotRuntime,
    row: OutboxMessageRow,
    payload: Record<string, unknown>,
  ): Promise<void> {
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
        data: { receive_id: row.target_id, msg_type: "text", content: JSON.stringify({ text }) },
      });
      assertFeishuOk(fbRes, "Feishu dm_text fallback");
    }
  }

  private recordOutboxMetric(
    row: OutboxMessageRow,
    durationMs: number,
    success: boolean,
    errorCode?: string,
  ): void {
    if (!row.run_id || !this.metricsStore) return;
    const stage = !success
      ? "system"
      : row.bot_role === "planner" || row.bot_role === "plan_reviewer"
        ? "research"
        : row.bot_role === "spec_writer" ||
            row.bot_role === "developer" ||
            row.bot_role === "dev_reviewer"
          ? "development"
          : "intake";
    this.metricsStore.recordEvent({
      tsMs: Date.now(),
      runId: row.run_id,
      stage,
      category: "other",
      name: "feishu_message_send",
      role: row.bot_role,
      durationMs,
      success,
      ...(errorCode ? { errorCode } : {}),
      source: "live",
      meta: { targetType: row.target_type },
    });
  }

  private async deliverOutboxRow(row: OutboxMessageRow): Promise<void> {
    const bot = this.bots.get(row.bot_role as RoleName) || this.bots.get("commander");
    if (!bot) return;

    const deliverStart = Date.now();
    try {
      const payload = asRecord(JSON.parse(row.payload_json)) ?? {};
      switch (row.target_type) {
        case "reply":
          await this.deliverReplyOutbox(bot, row, payload);
          break;
        case "chat":
          await this.deliverChatOutbox(bot, row, payload);
          break;
        case "chat_card":
        case "card":
        case "dm_card":
          await this.deliverCardOutbox(bot, row, payload);
          break;
        case "dm_text":
          await this.deliverDmTextOutbox(bot, row, payload);
          break;
        case "reaction":
          await this.addReactionGet(row.bot_role as RoleName, row.target_id);
          break;
      }
      this.store.markOutboxSent(row.id);
      this.recordOutboxMetric(row, Date.now() - deliverStart, true);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.recordOutboxMetric(row, Date.now() - deliverStart, false, errMsg);
      this.store.markOutboxRetry(row.id, errMsg);
    }
  }
}

/**
 * Legacy compatibility wrapper returning image-only attachment refs.
 * New callers should prefer `extractFeishuAttachmentRefs` (which supports images, post images, and files/PDFs).
 */
export function extractFeishuImageRefs(
  msgType: string,
  rawContent: string,
  messageId: string,
): InboundImageRef[] {
  return extractFeishuAttachmentRefs(msgType, rawContent, messageId)
    .filter((ref) => ref.kind === "image")
    .map((ref) => ({
      messageId: ref.messageId,
      ...(ref.fileKey ? { imageKey: ref.fileKey } : {}),
      ...(ref.localPath ? { localPath: ref.localPath } : {}),
    }));
}
