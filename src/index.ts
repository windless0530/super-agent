import { AgyCliBackend } from "./backends/agy-cli.js";
import { ClaudeCliBackend } from "./backends/claude-cli.js";
import { DirectHttpBackend } from "./backends/direct-http.js";
import { BackendRegistry } from "./backends/registry.js";
import { DocCommentEditService } from "./channels/feishu/doc-edit-tools.js";
import { FeishuChannel } from "./channels/feishu/feishu-channel.js";
import { IntentClarifier } from "./channels/feishu/intent-clarifier.js";
import { LarkCliClient } from "./channels/feishu/lark-cli-client.js";
import { DevDeliveryGate } from "./collaboration/dev-delivery.js";
import { DevelopmentOrchestrator } from "./collaboration/orchestrator.js";
import { RepoProvisioner } from "./collaboration/repo-provisioner.js";
import { ResearchWorkflow } from "./collaboration/research-workflow.js";
import { loadRuntimeConfig } from "./config/loader.js";
import type { RuntimeConfig } from "./config/schema.js";
import { AgentLoop } from "./runtime/agent-loop.js";
import { Semaphore } from "./runtime/semaphore.js";
import { ToolRegistry } from "./runtime/tool-registry.js";
import { HostSkillCatalog } from "./skills/host-skill-catalog.js";
import { SqliteStore } from "./store/sqlite-store.js";
import { SuperAgentHttpServer } from "./server/http-server.js";

export interface SuperAgentApp {
  config: RuntimeConfig;
  store: SqliteStore;
  httpServer: SuperAgentHttpServer;
  feishuChannel: FeishuChannel;
  commentService: DocCommentEditService;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export function createSuperAgentApp(
  configOverride?: RuntimeConfig,
  opts?: { enableFeishu?: boolean; enableCommentPolling?: boolean },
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

  const backends = new BackendRegistry();
  backends.register(
    new DirectHttpBackend(globalThis.fetch, {
      idleTimeoutMs: config.models.defaults.sse_idle_timeout_ms,
      hardTimeoutMs: config.models.defaults.hard_timeout_ms,
      maxTimeoutRetries: config.models.defaults.max_timeout_retries,
      maxLengthContinuations: config.models.defaults.max_length_continuations,
    }),
  );
  backends.register(new ClaudeCliBackend(cliSemaphore));
  backends.register(new AgyCliBackend(cliSemaphore));

  const tools = new ToolRegistry(skillCatalog);
  const agentLoop = new AgentLoop(config, backends, tools);

  const repoProvisioner = new RepoProvisioner(config);
  const deliveryGate = new DevDeliveryGate(config);
  const researchWorkflow = new ResearchWorkflow(
    config,
    store,
    agentLoop,
    skillCatalog,
  );
  const devOrchestrator = new DevelopmentOrchestrator(
    config,
    store,
    agentLoop,
    repoProvisioner,
    deliveryGate,
    skillCatalog,
  );
  const larkCli = new LarkCliClient(config, store);
  const clarifier = new IntentClarifier(agentLoop);

  const feishuChannel = new FeishuChannel(
    config,
    store,
    workflowSemaphore,
    agentLoop,
    clarifier,
    researchWorkflow,
    devOrchestrator,
    repoProvisioner,
    deliveryGate,
    larkCli,
  );

  const commentService = new DocCommentEditService(
    config,
    store,
    larkCli,
    agentLoop,
    async ({ runId, summary }) => {
      const run = store.getWorkflowRun(runId);
      if (run?.worker_chat_id) {
        feishuChannel.enqueueChat("planner", run.worker_chat_id, summary, runId, 15);
      }
      if (run?.thread_a_root_msg_id) {
        feishuChannel.enqueueReply(
          "commander",
          run.thread_a_root_msg_id,
          summary,
          runId,
          15,
        );
      }
    },
  );

  const httpServer = new SuperAgentHttpServer({
    config,
    store,
    skillCatalog,
    agentLoop,
    feishuChannel,
    commentService,
    workflowSemaphore,
    cliSemaphore,
  });

  return {
    config,
    store,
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
          void workflowSemaphore.run(async () => {
            if (run.status === "研发中") {
              await feishuChannel.executeDevPhase(run.run_id);
            } else {
              await feishuChannel.executeResearchPhase(run.run_id);
            }
          });
        }
      }
      return bound;
    },
    async stop() {
      commentService.stopPolling();
      await feishuChannel.stop();
      await httpServer.stop();
      store.close();
    },
  };
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMain) {
  const app = createSuperAgentApp();
  app.start().catch((err) => {
    console.error("[SuperAgent] Fatal startup error:", err);
    process.exit(1);
  });

  const shutdown = () => {
    console.log("[SuperAgent] Shutting down gracefully...");
    void app.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
