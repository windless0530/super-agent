import {
  type AgentRegistry,
  createAgentRegistryFromConfig,
  createDefaultHarnessRegistry,
  type HarnessRegistry,
} from "./agents/index.js";
import { DocCommentEditService } from "./channels/feishu/doc-edit-tools.js";
import {
  FeishuChannel,
  type FeishuInboundEvent,
} from "./channels/feishu/feishu-channel.js";
import { IntentClarifier } from "./channels/feishu/intent-clarifier.js";
import { LarkCliClient } from "./channels/feishu/lark-cli-client.js";
import { DevDeliveryGate } from "./collaboration/dev-delivery.js";
import { DevelopmentOrchestrator } from "./collaboration/orchestrator.js";
import { RepoProvisioner } from "./collaboration/repo-provisioner.js";
import { ResearchWorkflow } from "./collaboration/research-workflow.js";
import { IntentCatalog } from "./config/intents.js";
import { loadRuntimeConfig } from "./config/loader.js";
import { ALL_ROLES, type RoleName, type RuntimeConfig } from "./config/schema.js";
import { UserDirectory } from "./config/users.js";
import { runDetached } from "./runtime/detached.js";
import { Semaphore } from "./runtime/semaphore.js";
import { mapRunToDashboardDTO } from "./server/dashboard.js";
import {
  SuperAgentHttpServer,
  type WorkerRuntimeTelemetry,
} from "./server/http-server.js";
import { HostSkillCatalog } from "./skills/host-skill-catalog.js";
import { backfillHistoricalMetrics } from "./store/metrics-backfill.js";
import {
  inferRunIdFromContext,
  inferStageFromContext,
  MetricsStore,
  normalizeLlmCallName,
  resolveMetricsDbPath,
} from "./store/metrics-store.js";
import {
  SqliteStore,
  type ControlCommandRow,
  type StageDecisionKind,
  type WorkflowKind,
} from "./store/sqlite-store.js";

export type RuntimeMode = "all" | "web" | "worker";

export function resolveRuntimeMode(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeMode {
  const modeIdx = argv.indexOf("--mode");
  const cliMode = modeIdx >= 0 ? argv[modeIdx + 1] : undefined;
  const raw = (cliMode || env.SUPER_AGENT_MODE || "all").trim().toLowerCase();
  if (raw === "web" || raw === "worker" || raw === "all") {
    return raw;
  }
  throw new Error(`Invalid SUPER_AGENT_MODE/--mode: "${raw}" (expected web|worker|all)`);
}

export interface SuperAgentApp {
  mode: RuntimeMode;
  config: RuntimeConfig;
  store: SqliteStore;
  metricsStore: MetricsStore;
  harnesses: HarnessRegistry;
  agentRegistry: AgentRegistry;
  httpServer: SuperAgentHttpServer;
  feishuChannel: FeishuChannel;
  commentService: DocCommentEditService;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export interface SuperAgentWebApp {
  mode: "web";
  config: RuntimeConfig;
  store: SqliteStore;
  metricsStore: MetricsStore;
  httpServer: SuperAgentHttpServer;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export interface SuperAgentWorkerApp {
  mode: "worker";
  config: RuntimeConfig;
  store: SqliteStore;
  metricsStore: MetricsStore;
  harnesses: HarnessRegistry;
  agentRegistry: AgentRegistry;
  feishuChannel: FeishuChannel;
  commentService: DocCommentEditService;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Pure Web Dashboard & HTTP API process (communicates with Worker exclusively via SQLite WAL).
 * Zero Feishu WSClients, zero Agent loops -> restarts in <0.3s without interrupting active runs.
 */
function createUserDirectory(config: RuntimeConfig): UserDirectory {
  return new UserDirectory(config.users?.config_file, {
    openId: config.feishu.owner_open_id,
    unionId: config.feishu.owner_union_id,
    displayName: "Elio",
  });
}

function attachTokenLedgerHook(
  agentRegistry: AgentRegistry,
  store: SqliteStore,
  userDirectory: UserDirectory,
): void {
  agentRegistry.setUsageListener(({ role, label, workspaceRoot, usage }) => {
    const runIdMatch =
      label?.match(/\b(SA-\d{8}-\d{3})\b/) ||
      workspaceRoot.match(/\b(SA-\d{8}-\d{3})\b/);
    const runId = runIdMatch?.[1] ?? null;
    const run = runId ? store.getWorkflowRun(runId) : undefined;
    const userId =
      run?.requester_user_id || userDirectory.getOwnerUser()?.id || "usr_owner";
    store.recordUserTokenUsage({
      user_id: userId,
      run_id: runId,
      agent_role: role,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
    });
  });
}

function attachMetricsExecutionHook(
  agentRegistry: AgentRegistry,
  metricsStore: MetricsStore,
): void {
  agentRegistry.setExecutionListener((ev) => {
    const runId = ev.runId ?? inferRunIdFromContext(ev.label, ev.workspaceRoot);
    const stage = ev.stage ?? inferStageFromContext(ev.label, ev.role);
    const nowMs = Date.now();

    let totalKnownToolMs = 0;
    for (const entry of ev.toolTrace) {
      const toolDur =
        typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
          ? Math.max(0, Math.round(entry.durationMs))
          : 0;
      totalKnownToolMs += toolDur;
      const toolTs = entry.timestamp ? Date.parse(entry.timestamp) : nowMs;
      metricsStore.recordEvent({
        tsMs: Number.isFinite(toolTs) ? toolTs : nowMs,
        runId,
        correlationId: ev.correlationId ?? null,
        stage,
        category: "tool",
        name: entry.tool || "unknown_tool",
        role: ev.role,
        harness: ev.harness,
        durationMs: toolDur,
        success: !entry.isError,
        errorCode: entry.isError ? (entry.outputPreview || "tool_error").slice(0, 180) : null,
        source: "live",
        meta:
          entry.durationMs === undefined
            ? { durationUnavailable: true }
            : null,
      });
    }

    // Pure LLM active duration avoids double-counting tool execution time inside agent wall-clock time
    const pureLlmDurationMs = Math.max(0, Math.round(ev.durationMs) - totalKnownToolMs);
    const llmCallName = normalizeLlmCallName(ev.label, ev.role);
    metricsStore.recordEvent({
      tsMs: nowMs,
      runId,
      correlationId: ev.correlationId ?? null,
      stage,
      category: "llm",
      name: llmCallName,
      role: ev.role,
      model: ev.model,
      harness: ev.harness,
      durationMs: pureLlmDurationMs,
      success: ev.success,
      errorCode: ev.success ? null : (ev.errorMessage || "llm_error").slice(0, 180),
      inputTokens: ev.usage?.inputTokens ?? 0,
      outputTokens: ev.usage?.outputTokens ?? 0,
      totalTokens: ev.usage?.totalTokens ?? 0,
      source: "live",
      meta: {
        wallDurationMs: Math.round(ev.durationMs),
        toolDurationMs: totalKnownToolMs,
        toolCalls: ev.toolTrace.length,
        ...(ev.label ? { label: ev.label } : {}),
      },
    });
  });
}

export function createWebApp(configOverride?: RuntimeConfig): SuperAgentWebApp {
  const config = configOverride ?? loadRuntimeConfig();
  const store = new SqliteStore(config.server.db_path);
  const metricsStore = new MetricsStore(
    resolveMetricsDbPath(config.server.db_path, config.server.metrics_db_path),
  );
  const skillCatalog = new HostSkillCatalog(
    config.skills.host_skill_dirs,
    config.skills.reload_ttl_ms,
    config.skills.max_file_bytes,
    config.skills.default_doc_skills,
  );
  const intentCatalog = new IntentCatalog(config.intents?.config_file);
  const userDirectory = createUserDirectory(config);
  for (const u of userDirectory.getSnapshot().users) {
    store.upsertUser({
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
  const webOwner = userDirectory.getOwnerUser();
  if (webOwner) {
    store.backfillLegacyRunRequester({
      id: webOwner.id,
      union_id: webOwner.unionId,
      open_id: webOwner.openId || config.feishu.owner_open_id || null,
    });
  }
  const larkCli = new LarkCliClient(config, store);
  const httpServer = new SuperAgentHttpServer({
    config,
    store,
    metricsStore,
    skillCatalog,
    intentCatalog,
    userDirectory,
    larkCli,
  });

  return {
    mode: "web",
    config,
    store,
    metricsStore,
    httpServer,
    async start() {
      const bound = await httpServer.start();
      console.log(
        `[SuperAgent][web] Listening on http://${bound.host}:${bound.port}${config.server.base_path || ""} (SQLite-decoupled mode)`,
      );
      return bound;
    },
    async stop() {
      await httpServer.stop();
      metricsStore.close();
      store.close();
    },
  };
}

function asObj(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return {};
}

/**
 * Headless background execution daemon (Feishu 6-Bot WSClient, AgentRegistry, dual workflows,
 * comment polling, outbox delivery, heartbeat publisher, and SQLite control-command consumer).
 */
export function createWorkerApp(
  configOverride?: RuntimeConfig,
  opts?: {
    enableFeishu?: boolean;
    enableCommentPolling?: boolean;
    harnesses?: HarnessRegistry;
    heartbeatIntervalMs?: number;
    commandPollIntervalMs?: number;
  },
): SuperAgentWorkerApp {
  const config = configOverride ?? loadRuntimeConfig();
  const store = new SqliteStore(config.server.db_path);
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  const workflowSemaphore = new Semaphore(
    config.concurrency.max_concurrent_workflows,
  );
  const cliSemaphore = new Semaphore(
    config.concurrency.max_concurrent_cli_subprocesses,
  );

  const skillCatalog = new HostSkillCatalog(
    config.skills.host_skill_dirs,
    config.skills.reload_ttl_ms,
    config.skills.max_file_bytes,
    config.skills.default_doc_skills,
  );

  const harnesses =
    opts?.harnesses ??
    createDefaultHarnessRegistry({
      cliSemaphore,
      config,
    });

  const agentRegistry = createAgentRegistryFromConfig({
    config,
    harnesses,
    skillCatalog,
  });

  const intentCatalog = new IntentCatalog(config.intents?.config_file);
  const userDirectory = createUserDirectory(config);
  const metricsStore = new MetricsStore(
    resolveMetricsDbPath(config.server.db_path, config.server.metrics_db_path),
  );
  attachTokenLedgerHook(agentRegistry, store, userDirectory);
  attachMetricsExecutionHook(agentRegistry, metricsStore);
  const repoProvisioner = new RepoProvisioner(config);
  const deliveryGate = new DevDeliveryGate(config);
  const researchWorkflow = new ResearchWorkflow(
    config,
    store,
    agentRegistry,
    skillCatalog,
    { intentCatalog },
  );
  const devOrchestrator = new DevelopmentOrchestrator(
    config,
    store,
    agentRegistry,
    repoProvisioner,
    deliveryGate,
    skillCatalog,
    { metricsStore },
  );
  const larkCli = new LarkCliClient(config, store, undefined, cliSemaphore);
  const clarifier = new IntentClarifier(agentRegistry, intentCatalog);

  const feishuChannel = new FeishuChannel(
    config,
    store,
    workflowSemaphore,
    agentRegistry,
    clarifier,
    researchWorkflow,
    devOrchestrator,
    repoProvisioner,
    deliveryGate,
    larkCli,
    intentCatalog,
    userDirectory,
    metricsStore,
  );

  const commentService = new DocCommentEditService(
    config,
    store,
    larkCli,
    agentRegistry,
    async ({ runId, fileToken, summary }) => {
      const run = store.getWorkflowRun(runId);
      if (!run) return;
      const binding = store.getDocumentBinding(fileToken);
      const stage: "research" | "development" =
        binding?.doc_type === "research" ? "research" : "development";
      const targetChatId =
        feishuChannel.getStageChatId(run, stage) || run.worker_chat_id;
      const notifyRole =
        binding?.doc_type === "research" ? "planner" : "spec_writer";
      if (targetChatId) {
        feishuChannel.enqueueChat(notifyRole, targetChatId, summary, runId, 15);
      }
      if (run.thread_a_root_msg_id) {
        feishuChannel.enqueueReply(
          "commander",
          run.thread_a_root_msg_id,
          summary,
          runId,
          15,
        );
      }
    },
    metricsStore,
  );
  feishuChannel.setDocCommentService(commentService);

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let commandTimer: ReturnType<typeof setInterval> | null = null;
  let pollingCommands = false;

  const publishTelemetry = (status: "running" | "stopped" = "running") => {
    const mem = process.memoryUsage();
    const payload: WorkerRuntimeTelemetry = {
      uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
      memory: {
        rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        limitMb: config.server.memory_limit_mb,
      },
      concurrency: {
        activeWorkflows: workflowSemaphore.activeCount,
        maxWorkflows: workflowSemaphore.limit,
        activeCliSubprocesses: cliSemaphore.activeCount,
        maxCliSubprocesses: cliSemaphore.limit,
      },
      bots: feishuChannel.getBotStatuses(),
      defaultHarness: agentRegistry.defaultHarness,
      agents: agentRegistry.getSnapshots(),
    };
    try {
      store.upsertRuntimeState({
        service_name: "worker",
        pid: process.pid,
        status,
        started_at: startedAtIso,
        payload_json: JSON.stringify(payload),
      });
    } catch {
      // ignore if DB already closed during shutdown
    }
  };

  const executeControlCommand = async (cmd: ControlCommandRow): Promise<void> => {
    const p = asObj(cmd.payload_json);
    try {
      let statusCode = 200;
      let body: unknown = { ok: true };

      switch (cmd.command_type) {
        case "stage_decision": {
          const runId = String(p.runId || cmd.target_id || "");
          const updated = await feishuChannel.applyStageDecision({
            runId,
            decision: String(p.decision || "") as StageDecisionKind,
            feedback: typeof p.feedback === "string" ? p.feedback : undefined,
            repoUrl: typeof p.repoUrl === "string" ? p.repoUrl : undefined,
            decidedBy: String(p.decidedBy || "dashboard_owner"),
            triggerSource:
              typeof p.triggerSource === "string" && p.triggerSource
                ? p.triggerSource
                : "dashboard",
          });
          if (!updated) {
            statusCode = 404;
            body = { error: `Run not found: ${runId}` };
          } else {
            body = { ok: true, project: mapRunToDashboardDTO(updated) };
          }
          break;
        }
        case "agent_abort": {
          const agentId = String(p.agentId || cmd.target_id || "");
          const sessionId =
            typeof p.sessionId === "string" && p.sessionId ? p.sessionId : undefined;
          const reason =
            typeof p.reason === "string" && p.reason ? p.reason : undefined;
          const abortRes = agentRegistry.abort(agentId, sessionId, reason);
          if (!abortRes.found) {
            statusCode = 404;
            body = { ok: false, error: `Agent not found: ${agentId}` };
          } else if (sessionId && !abortRes.aborted) {
            statusCode = 404;
            body = {
              ok: false,
              agentId: abortRes.agentId,
              role: abortRes.role,
              aborted: false,
              abortedSessionIds: [],
              error: `Active session not found on agent ${abortRes.agentId}: ${sessionId}`,
            };
          } else {
            body = {
              ok: true,
              agentId: abortRes.agentId,
              role: abortRes.role,
              aborted: abortRes.aborted,
              abortedSessionIds: abortRes.abortedSessionIds,
              agent: agentRegistry.getSnapshot(agentId),
            };
          }
          break;
        }
        case "create_workflow": {
          const rawPrompt = String(p.prompt || "");
          const explicitName =
            typeof p.projectName === "string" && p.projectName.trim()
              ? p.projectName.trim()
              : await feishuChannel.summarizeProjectTitle(rawPrompt);
          const run = feishuChannel.createRunAndBindThread({
            prompt: rawPrompt,
            projectName: explicitName,
            kind: (p.kind || "research") as WorkflowKind,
            repoUrl: typeof p.repoUrl === "string" ? p.repoUrl : null,
          });
          if (p.autoStart !== false) {
            runDetached(`cmd-launch:${run.run_id}`, () =>
              feishuChannel.launchDispatchedRun(run.run_id),
            );
          }
          statusCode = 201;
          body = { ok: true, workflow: run };
          break;
        }
        case "resolve_arbitration": {
          const arbId = String(p.arbId || cmd.target_id || "");
          const out = await feishuChannel.resolveArbitration(
            arbId,
            String(p.decision || ""),
            String(p.decidedBy || "http_api"),
          );
          if (!out.ok) {
            statusCode = 404;
            body = { error: `Pending arbitration not found: ${arbId}` };
          } else {
            body = out;
          }
          break;
        }
        case "apply_comments": {
          const fileToken = String(p.fileToken || cmd.target_id || "");
          const res = await commentService.drainDocumentQueue(fileToken);
          body = { ok: true, ...res };
          break;
        }
        case "chat": {
          const role = String(p.role || cmd.target_id || "commander");
          const agent = agentRegistry.get(role);
          if (!agent) {
            statusCode = 404;
            body = { error: `Agent not found: ${role}` };
          } else {
            const result = await agent.run({
              label: "http-chat",
              sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
              systemPrompt: String(
                p.systemPrompt || `You are ${agent.displayName}. Reply concisely.`,
              ),
              messages: [{ role: "user", content: String(p.message || "") }],
              workspaceDir: String(p.workspaceDir || config.server.workspace_root),
            });
            body = { ok: true, result };
          }
          break;
        }
        case "feishu_replay": {
          const rawRole = typeof p.botRole === "string" ? p.botRole : "commander";
          const botRole: RoleName = (ALL_ROLES as readonly string[]).includes(rawRole)
            ? (rawRole as RoleName)
            : "commander";
          const replayEvt: FeishuInboundEvent = {
            eventId: String(p.eventId || `replay_${Date.now()}`),
            botRole,
            chatId: String(p.chatId || "oc_replay"),
            chatType: typeof p.chatType === "string" ? p.chatType : undefined,
            messageId: String(p.messageId || `om_replay_${Date.now()}`),
            rootId: typeof p.rootId === "string" ? p.rootId : null,
            parentId: typeof p.parentId === "string" ? p.parentId : null,
            senderOpenId: String(p.senderOpenId || config.feishu.owner_open_id),
            senderUnionId: typeof p.senderUnionId === "string" ? p.senderUnionId : undefined,
            text: String(p.text || ""),
            raw: p.raw ?? p,
          };
          const out = await feishuChannel.handleInboundEvent(replayEvt);
          body = out;
          break;
        }
      }

      store.completeControlCommand(cmd.id, JSON.stringify({ statusCode, body }));
      publishTelemetry("running");
    } catch (err) {
      store.failControlCommand(
        cmd.id,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const pollControlCommands = async () => {
    if (pollingCommands) return;
    pollingCommands = true;
    try {
      const cmds = store.claimPendingControlCommands(10);
      for (const cmd of cmds) {
        if (cmd.command_type === "chat") {
          runDetached(`control-cmd:${cmd.id}`, () => executeControlCommand(cmd));
        } else {
          await executeControlCommand(cmd);
        }
      }
    } finally {
      pollingCommands = false;
    }
  };

  return {
    mode: "worker",
    config,
    store,
    metricsStore,
    harnesses,
    agentRegistry,
    feishuChannel,
    commentService,
    async start() {
      store.resetStaleProcessingCommands();
      const recovery = store.getRecoverySnapshot();
      console.log(
        `[SuperAgent][worker] Crash recovery snapshot: interruptedRuns=${recovery.interruptedRuns.length}, pendingArbitrations=${recovery.pendingArbitrations.length}, queuedCommentEdits=${recovery.unfinishedCommentEdits.length}, readyOutbox=${recovery.readyOutbox.length}`,
      );

      if (opts?.enableFeishu !== false) {
        await feishuChannel.start();
      }
      if (opts?.enableCommentPolling !== false) {
        commentService.startPolling();
        await commentService.recoverPendingQueues();
      }

      publishTelemetry("running");
      heartbeatTimer = setInterval(
        () => publishTelemetry("running"),
        opts?.heartbeatIntervalMs ?? 5_000,
      );
      heartbeatTimer.unref?.();

      commandTimer = setInterval(
        () => runDetached("control-cmd-poll", pollControlCommands),
        opts?.commandPollIntervalMs ?? 300,
      );
      commandTimer.unref?.();

      console.log(`[SuperAgent][worker] Background daemon ready (pid=${process.pid})`);

      if (opts?.enableFeishu !== false && recovery.interruptedRuns.length > 0) {
        for (const run of recovery.interruptedRuns) {
          const hasPendingArb = Boolean(store.findPendingArbitrationForRun(run.run_id));
          const hasPendingSetup = Boolean(store.getPendingDevSetup(run.run_id));
          if (hasPendingArb || hasPendingSetup) continue;
          console.log(
            `[SuperAgent][worker] Resuming interrupted workflow ${run.run_id} (${run.status})`,
          );
          runDetached(`resume:${run.run_id}`, () =>
            workflowSemaphore.run(async () => {
              if (run.status === "研发中") {
                await feishuChannel.executeDevPhase(run.run_id);
              } else {
                await feishuChannel.executeResearchPhase(run.run_id);
              }
            }),
          );
        }
      }
    },
    async stop() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (commandTimer) {
        clearInterval(commandTimer);
        commandTimer = null;
      }
      commentService.stopPolling();
      // Mark FeishuChannel stopped BEFORE aborting agents so shutdown aborts preserve 调研中/研发中
      await feishuChannel.stop();
      agentRegistry.abortAll("SuperAgent shutting down");
      const settleDeadline = Date.now() + 8_000;
      while (Date.now() < settleDeadline) {
        const activeCount = agentRegistry
          .getSnapshots()
          .reduce((acc, a) => acc + a.activeSessionCount, 0);
        if (activeCount === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      publishTelemetry("stopped");
      metricsStore.close();
      store.close();
    },
  };
}

/**
 * Combined single-process mode (`all`) — retained for local dev & E2E tests.
 */
export function createSuperAgentApp(
  configOverride?: RuntimeConfig,
  opts?: {
    enableFeishu?: boolean;
    enableCommentPolling?: boolean;
    harnesses?: HarnessRegistry;
  },
): SuperAgentApp {
  const config = configOverride ?? loadRuntimeConfig();
  const store = new SqliteStore(config.server.db_path);

  const workflowSemaphore = new Semaphore(
    config.concurrency.max_concurrent_workflows,
  );
  const cliSemaphore = new Semaphore(
    config.concurrency.max_concurrent_cli_subprocesses,
  );

  const skillCatalog = new HostSkillCatalog(
    config.skills.host_skill_dirs,
    config.skills.reload_ttl_ms,
    config.skills.max_file_bytes,
    config.skills.default_doc_skills,
  );

  const harnesses =
    opts?.harnesses ??
    createDefaultHarnessRegistry({
      cliSemaphore,
      config,
    });

  const agentRegistry = createAgentRegistryFromConfig({
    config,
    harnesses,
    skillCatalog,
  });

  const intentCatalog = new IntentCatalog(config.intents?.config_file);
  const userDirectory = createUserDirectory(config);
  const metricsStore = new MetricsStore(
    resolveMetricsDbPath(config.server.db_path, config.server.metrics_db_path),
  );
  attachTokenLedgerHook(agentRegistry, store, userDirectory);
  attachMetricsExecutionHook(agentRegistry, metricsStore);
  const repoProvisioner = new RepoProvisioner(config);
  const deliveryGate = new DevDeliveryGate(config);
  const researchWorkflow = new ResearchWorkflow(
    config,
    store,
    agentRegistry,
    skillCatalog,
    { intentCatalog },
  );
  const devOrchestrator = new DevelopmentOrchestrator(
    config,
    store,
    agentRegistry,
    repoProvisioner,
    deliveryGate,
    skillCatalog,
    { metricsStore },
  );
  const larkCli = new LarkCliClient(config, store, undefined, cliSemaphore);
  const clarifier = new IntentClarifier(agentRegistry, intentCatalog);

  const feishuChannel = new FeishuChannel(
    config,
    store,
    workflowSemaphore,
    agentRegistry,
    clarifier,
    researchWorkflow,
    devOrchestrator,
    repoProvisioner,
    deliveryGate,
    larkCli,
    intentCatalog,
    userDirectory,
    metricsStore,
  );

  const commentService = new DocCommentEditService(
    config,
    store,
    larkCli,
    agentRegistry,
    async ({ runId, fileToken, summary }) => {
      const run = store.getWorkflowRun(runId);
      if (!run) return;
      const binding = store.getDocumentBinding(fileToken);
      const stage: "research" | "development" =
        binding?.doc_type === "research" ? "research" : "development";
      const targetChatId =
        feishuChannel.getStageChatId(run, stage) || run.worker_chat_id;
      const notifyRole =
        binding?.doc_type === "research" ? "planner" : "spec_writer";
      if (targetChatId) {
        feishuChannel.enqueueChat(notifyRole, targetChatId, summary, runId, 15);
      }
      if (run.thread_a_root_msg_id) {
        feishuChannel.enqueueReply(
          "commander",
          run.thread_a_root_msg_id,
          summary,
          runId,
          15,
        );
      }
    },
    metricsStore,
  );
  feishuChannel.setDocCommentService(commentService);

  const httpServer = new SuperAgentHttpServer({
    config,
    store,
    metricsStore,
    skillCatalog,
    intentCatalog,
    userDirectory,
    larkCli,
    agentRegistry,
    feishuChannel,
    commentService,
    workflowSemaphore,
    cliSemaphore,
  });

  return {
    mode: "all",
    config,
    store,
    metricsStore,
    harnesses,
    agentRegistry,
    httpServer,
    feishuChannel,
    commentService,
    async start() {
      const recovery = store.getRecoverySnapshot();
      console.log(
        `[SuperAgent] Crash recovery snapshot: interruptedRuns=${recovery.interruptedRuns.length}, pendingArbitrations=${recovery.pendingArbitrations.length}, queuedCommentEdits=${recovery.unfinishedCommentEdits.length}, readyOutbox=${recovery.readyOutbox.length}`,
      );

      if (opts?.enableFeishu !== false) {
        await feishuChannel.start();
      }
      if (opts?.enableCommentPolling !== false) {
        commentService.startPolling();
        await commentService.recoverPendingQueues();
      }
      const bound = await httpServer.start();
      console.log(
        `[SuperAgent] Listening on http://${bound.host}:${bound.port}${config.server.base_path || ""}`,
      );

      // Automatically resume interrupted workflows after startup (crash recovery)
      if (opts?.enableFeishu !== false && recovery.interruptedRuns.length > 0) {
        for (const run of recovery.interruptedRuns) {
          const hasPendingArb = Boolean(store.findPendingArbitrationForRun(run.run_id));
          const hasPendingSetup = Boolean(store.getPendingDevSetup(run.run_id));
          if (hasPendingArb || hasPendingSetup) continue;
          console.log(`[SuperAgent] Resuming interrupted workflow ${run.run_id} (${run.status})`);
          runDetached(`resume:${run.run_id}`, () =>
            workflowSemaphore.run(async () => {
              if (run.status === "研发中") {
                await feishuChannel.executeDevPhase(run.run_id);
              } else {
                await feishuChannel.executeResearchPhase(run.run_id);
              }
            }),
          );
        }
      }
      return bound;
    },
    async stop() {
      // 1. Stop ingress & pollers first so no new work starts
      commentService.stopPolling();
      await httpServer.stop();
      // 2. Mark FeishuChannel stopped BEFORE aborting agents so shutdown aborts preserve 调研中/研发中
      await feishuChannel.stop();
      agentRegistry.abortAll("SuperAgent shutting down");
      const settleDeadline = Date.now() + 8_000;
      while (Date.now() < settleDeadline) {
        const activeCount = agentRegistry
          .getSnapshots()
          .reduce((acc, a) => acc + a.activeSessionCount, 0);
        if (activeCount === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // 3. Close SQLite last
      metricsStore.close();
      store.close();
    },
  };
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMain && process.argv.includes("--backfill-metrics")) {
  const config = loadRuntimeConfig();
  const metricsStore = new MetricsStore(
    resolveMetricsDbPath(config.server.db_path, config.server.metrics_db_path),
  );
  try {
    if (process.argv.includes("--rebuild")) {
      const removed = metricsStore.clearBackfillEvents();
      console.log(`[SuperAgent][metrics-backfill] Cleared ${removed} previous backfill events`);
    }
    const res = backfillHistoricalMetrics(
      config.server.db_path,
      metricsStore,
      config.server.workspace_root,
    );
    console.log(
      `[SuperAgent][metrics-backfill] Scanned ${res.runsScanned} runs: inserted=${res.eventsInserted}, skipped=${res.eventsSkipped}, transcriptsMatched=${res.transcriptsMatched}`,
    );
    console.log(JSON.stringify(res.byRun, null, 2));
  } finally {
    metricsStore.close();
  }
  process.exit(0);
} else if (isMain) {
  const mode = resolveRuntimeMode();
  const app =
    mode === "web"
      ? createWebApp()
      : mode === "worker"
        ? createWorkerApp()
        : createSuperAgentApp();

  app.start().catch((err) => {
    console.error(`[SuperAgent][${mode}] Fatal startup error:`, err);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SuperAgent][${mode}] Received ${signal}, shutting down gracefully...`);
    void app
      .stop()
      .catch((err) => console.error(`[SuperAgent][${mode}] Error during shutdown:`, err))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
