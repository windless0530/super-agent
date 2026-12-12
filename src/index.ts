import {
  AgentRegistry,
  createAgentRegistryFromConfig,
  createDefaultHarnessRegistry,
  type HarnessRegistry,
} from "./agents/index.js";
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
import { Semaphore } from "./runtime/semaphore.js";
import { SuperAgentHttpServer } from "./server/http-server.js";
import { HostSkillCatalog } from "./skills/host-skill-catalog.js";
import { SqliteStore } from "./store/sqlite-store.js";

export interface SuperAgentApp {
  config: RuntimeConfig;
  store: SqliteStore;
  harnesses: HarnessRegistry;
  agentRegistry: AgentRegistry;
  httpServer: SuperAgentHttpServer;
  feishuChannel: FeishuChannel;
  commentService: DocCommentEditService;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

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

  const repoProvisioner = new RepoProvisioner(config);
  const deliveryGate = new DevDeliveryGate(config);
  const researchWorkflow = new ResearchWorkflow(
    config,
    store,
    agentRegistry,
    skillCatalog,
  );
  const devOrchestrator = new DevelopmentOrchestrator(
    config,
    store,
    agentRegistry,
    repoProvisioner,
    deliveryGate,
    skillCatalog,
  );
  const larkCli = new LarkCliClient(config, store);
  const clarifier = new IntentClarifier(agentRegistry);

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
  );

  const commentService = new DocCommentEditService(
    config,
    store,
    larkCli,
    agentRegistry,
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
    agentRegistry,
    feishuChannel,
    commentService,
    workflowSemaphore,
    cliSemaphore,
  });

  return {
    config,
    store,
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
      agentRegistry.abortAll("SuperAgent shutting down");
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
