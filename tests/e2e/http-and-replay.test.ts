import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AgentAbortError,
  HarnessRegistry,
  type AgentHarness,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
} from "../../src/agents/index.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import {
  createSuperAgentApp,
  createWebApp,
  createWorkerApp,
} from "../../src/index.js";

test("E2E HTTP Server: dashboard, SVG asset fallback, skills API, workflows, replay, decision, and arbitrations", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-e2e-"));
  const config = loadRuntimeConfig();
  config.server.port = 0; // ephemeral free port
  config.server.host = "127.0.0.1";
  config.server.db_path = path.join(tmp, "e2e.db");
  config.server.workspace_root = tmp;

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockExec = async (ctx: { model: string; sessionId: string }) => ({
    text: JSON.stringify({
      action: "greeting",
      replyHint: "你好！我是 SA-先知，有什么可以帮你？",
      workflowKind: "research",
      title: "问候",
      intentId: "default",
      needsClarification: false,
      questions: [],
    }),
    harness: "agy_cli" as const,
    model: ctx.model,
    finishReason: "stop" as const,
    toolTrace: [],
    usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
    durationMs: 5,
    sessionId: ctx.sessionId,
  });
  const mockHarnesses = new HarnessRegistry()
    .register({ kind: "agy_cli", execute: mockExec })
    .register({ kind: "claude_code", execute: mockExec });

  const app = createSuperAgentApp(config, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  const { host, port } = await app.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    // 1. Healthz
    const hz = (await fetch(`${baseUrl}/healthz`).then((r) => r.json())) as {
      ok: boolean;
      memory: { rssMb: number };
    };
    assert.equal(hz.ok, true);
    assert.ok(hz.memory.rssMb > 0 && hz.memory.rssMb < 512);

    // 2. Dashboard HTML works both on / and /super-agent/ with Metro 5-column & 4-summary layout
    const html1 = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html1.includes("项目总数与全局分布"));
    assert.ok(html1.includes("项目与关联产物"));
    assert.ok(html1.includes("执行流水线"));
    const html2 = await fetch(`${baseUrl}/super-agent/dashboard`).then((r) => r.text());
    assert.ok(html2.includes("border-radius: 0 !important"));
    assert.ok(
      html2.includes(
        '--font-sans: "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;',
      ),
    );
    assert.ok(
      html2.includes(
        '--font-mono: "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, Menlo, monospace;',
      ),
    );
    assert.ok(html2.includes("text-rendering: optimizeLegibility;"));
    assert.ok(html2.includes("font-variant-numeric: tabular-nums;"));
    assert.ok(!/fonts\.googleapis\.com|fonts\.gstatic\.com|@import\s+url/i.test(html2));

    // 3. Banner & favicon return 200 OK (real PNG from assets/web/ or SVG fallback)
    const bannerRes = await fetch(`${baseUrl}/assets/banner.png`);
    assert.equal(bannerRes.status, 200);
    assert.ok(/image\/(png|svg\+xml)/.test(bannerRes.headers.get("content-type") || ""));
    const favRes = await fetch(`${baseUrl}/assets/favicon.png`);
    assert.equal(favRes.status, 200);
    assert.ok(/image\/(png|svg\+xml)/.test(favRes.headers.get("content-type") || ""));

    // 4. Skills API exposes host skills with realPath & updatedAt
    const skillsRes = (await fetch(`${baseUrl}/api/skills`).then((r) => r.json())) as {
      count: number;
      skills: Array<{ realPath?: string; updatedAt?: string }>;
    };
    assert.ok(skillsRes.count > 0);
    assert.ok(skillsRes.skills[0]?.realPath);
    assert.ok(skillsRes.skills[0]?.updatedAt);

    // 5. Create workflow (autoStart=false for deterministic API test) & inspect dashboard projects
    const createRes = (await fetch(`${baseUrl}/api/workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "调研分布式调度架构",
        projectName: "分布式调度调研",
        kind: "research",
        autoStart: false,
      }),
    }).then((r) => r.json())) as { ok: boolean; workflow: { run_id: string } };
    assert.equal(createRes.ok, true);
    const runId = createRes.workflow.run_id;
    assert.match(runId, /^SA-\d{8}-\d{3}$/);

    // Simulate transitioning to awaiting acceptance & approve via Dashboard API
    app.store.updateWorkflowRun(runId, { status: "调研待验收" });
    const projList = (await fetch(
      `${baseUrl}/api/dashboard/projects?status=${encodeURIComponent("调研待验收")}`,
    ).then((r) => r.json())) as { projects: Array<{ canAccept: boolean }> };
    assert.equal(projList.projects.length, 1);
    assert.equal(projList.projects[0]?.canAccept, true);

    const decRes = (await fetch(
      `${baseUrl}/api/dashboard/projects/${encodeURIComponent(runId)}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", decidedBy: "e2e_owner" }),
      },
    ).then((r) => r.json())) as { ok: boolean; project: { status: string } };
    assert.equal(decRes.ok, true);
    assert.equal(decRes.project.status, "调研成功");

    // 6. Feishu replay endpoint (greeting) + outbox inspection
    const replayRes = (await fetch(`${baseUrl}/api/feishu/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt_e2e_greet_1",
        botRole: "commander",
        chatId: "oc_e2e",
        messageId: "om_e2e_1",
        text: "你好",
      }),
    }).then((r) => r.json())) as { accepted: boolean };
    assert.equal(replayRes.accepted, true);

    const outboxRes = (await fetch(`${baseUrl}/api/outbox`).then((r) => r.json())) as {
      messages: unknown[];
    };
    assert.ok(outboxRes.messages.length >= 1);

    // 7. Arbitrations & comment-edits endpoints
    const arbRes = (await fetch(`${baseUrl}/api/arbitrations`).then((r) => r.json())) as {
      arbitrations: unknown[];
    };
    assert.ok(Array.isArray(arbRes.arbitrations));
    const ceRes = (await fetch(`${baseUrl}/api/feishu/comment-edits`).then((r) => r.json())) as {
      tasks: unknown[];
    };
    assert.ok(Array.isArray(ceRes.tasks));

    // 8. GET /api/agents exposes all 6 fixed-role singletons with snapshots
    interface AgentApiSnapshot {
      id: string;
      role: string;
      status: string;
      harness: string;
      model: string;
      activeSessionCount: number;
      totalRuns: number;
      failedRuns: number;
      externalIdentity?: { feishuBot?: { appId?: string } };
    }
    const agentsRes = (await fetch(`${baseUrl}/api/agents`).then((r) => r.json())) as {
      count: number;
      agents: AgentApiSnapshot[];
    };
    assert.equal(agentsRes.count, 6);
    assert.ok(Array.isArray(agentsRes.agents));
    const plannerSnap = agentsRes.agents.find((a) => a.role === "planner");
    const devSnap = agentsRes.agents.find((a) => a.role === "developer");
    assert.equal(plannerSnap?.status, "idle");
    assert.equal(plannerSnap?.harness, "agy_cli");
    assert.equal(devSnap?.harness, "claude_code");
    assert.equal(devSnap?.model, "glm-5.4");
    assert.ok(plannerSnap?.externalIdentity?.feishuBot?.appId);

    const singleRes = await fetch(`${baseUrl}/api/agents/planner`);
    assert.equal(singleRes.status, 200);
    const unknownAgentRes = await fetch(`${baseUrl}/api/agents/no-such-agent`);
    assert.equal(unknownAgentRes.status, 404);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("E2E Agent Control API: GET /api/agents reflects live busy/usage and POST /api/agents/:id/abort aborts by session or role", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-e2e-agents-"));
  const config = loadRuntimeConfig();
  config.server.port = 0;
  config.server.host = "127.0.0.1";
  config.server.db_path = path.join(tmp, "e2e-agents.db");
  config.server.workspace_root = tmp;
  config.models.default_harness = "builtin_loop";
  delete config.models.roles.developer.harness;

  const pendingResolvers = new Map<string, (res: HarnessExecutionResult) => void>();
  const mockHarness: AgentHarness = {
    kind: "builtin_loop",
    execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pendingResolvers.delete(ctx.sessionId);
          reject(new AgentAbortError(`Aborted session ${ctx.sessionId}`));
        };
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        pendingResolvers.set(ctx.sessionId, (res) => {
          ctx.signal.removeEventListener("abort", onAbort);
          resolve(res);
        });
      });
    },
  };

  const harnesses = new HarnessRegistry().register(mockHarness);
  const app = createSuperAgentApp(config, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses,
  });

  const { host, port } = await app.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    const planner = app.agentRegistry.getByRole("planner");
    const run1 = planner.run({
      sessionId: "e2e-sess-1",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "task 1" }],
      workspaceDir: tmp,
    });
    const run2 = planner.run({
      sessionId: "e2e-sess-2",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "task 2" }],
      workspaceDir: tmp,
    });
    // Attach rejection handlers up front so async HTTP abort never triggers unhandledRejection
    const run1Expect = assert.rejects(() => run1, /Aborted session e2e-sess-1/);
    const run2Expect = assert.rejects(() => run2, /Aborted session e2e-sess-2/);

    // Verify GET /api/agents shows busy with 2 active sessions
    const liveList = (await fetch(`${baseUrl}/api/agents`).then((r) => r.json())) as {
      agents: Array<{ id: string; status: string; activeSessionCount: number }>;
    };
    const livePlanner = liveList.agents.find((a) => a.id === "planner");
    assert.equal(livePlanner?.status, "busy");
    assert.equal(livePlanner?.activeSessionCount, 2);

    // Abort ONLY e2e-sess-1 via POST /api/agents/planner/abort
    const abortOneRes = await fetch(`${baseUrl}/api/agents/planner/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "e2e-sess-1", reason: "operator_cancel" }),
    });
    assert.equal(abortOneRes.status, 200);
    const abortOneJson = (await abortOneRes.json()) as { ok: boolean; abortedSessionIds: string[] };
    assert.equal(abortOneJson.ok, true);
    assert.deepEqual(abortOneJson.abortedSessionIds, ["e2e-sess-1"]);
    await run1Expect;

    // Aborting non-existent sessionId returns 404
    const missingSessRes = await fetch(`${baseUrl}/api/agents/planner/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "e2e-sess-1" }),
    });
    assert.equal(missingSessRes.status, 404);

    // e2e-sess-2 is still alive -> abortAll via POST /api/agents/planner/abort without sessionId
    const abortAllRes = await fetch(`${baseUrl}/api/agents/planner/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(abortAllRes.status, 200);
    const abortAllJson = (await abortAllRes.json()) as { ok: boolean; abortedSessionIds: string[] };
    assert.equal(abortAllJson.ok, true);
    assert.deepEqual(abortAllJson.abortedSessionIds, ["e2e-sess-2"]);
    await run2Expect;

    // Unknown agent returns 404
    const unknownAbort = await fetch(`${baseUrl}/api/agents/unknown/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(unknownAbort.status, 404);

    // Final snapshot reflects idle and 2 failed runs
    const finalSnap = (await fetch(`${baseUrl}/api/agents/planner`).then((r) => r.json())) as {
      agent: { status: string; totalRuns: number; failedRuns: number };
    };
    assert.equal(finalSnap.agent.status, "idle");
    assert.equal(finalSnap.agent.totalRuns, 2);
    assert.equal(finalSnap.agent.failedRuns, 2);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("E2E Decoupled Web/Worker mode: SQLite IPC telemetry, command dispatch, and Web restart without interrupting Worker", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-decoupled-e2e-"));
  const dbPath = path.join(tmp, "shared.db");
  const wsRoot = path.join(tmp, "ws");
  fs.mkdirSync(wsRoot, { recursive: true });

  const makeCfg = () => {
    const cfg = loadRuntimeConfig();
    cfg.server.host = "127.0.0.1";
    cfg.server.port = 0;
    cfg.server.db_path = dbPath;
    cfg.server.workspace_root = wsRoot;
    cfg.models.default_harness = "builtin_loop";
    delete cfg.models.roles.developer.harness;
    return cfg;
  };

  let sessionCompleted = false;
  const holdHarness: AgentHarness = {
    kind: "builtin_loop",
    async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new AgentAbortError(`aborted:${ctx.sessionId}`));
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        setTimeout(() => {
          ctx.signal.removeEventListener("abort", onAbort);
          sessionCompleted = true;
          resolve({
            text: "WORKER_STILL_ALIVE",
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            durationMs: 250,
            sessionId: ctx.sessionId,
          });
        }, 400);
      });
    },
  };

  const worker = createWorkerApp(makeCfg(), {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: new HarnessRegistry().register(holdHarness),
    heartbeatIntervalMs: 100,
    commandPollIntervalMs: 50,
  });
  let web = createWebApp(makeCfg());

  try {
    await worker.start();
    let bound = await web.start();
    let baseUrl = `http://${bound.host}:${bound.port}${web.config.server.base_path}`;

    // Create a run directly in shared SQLite
    const run = worker.feishuChannel.createRunAndBindThread({
      prompt: "解耦验证任务",
      kind: "research",
    });
    worker.store.updateWorkflowRun(run.run_id, {
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
    });

    // Start an active agent session on Worker
    const activeRun = worker.agentRegistry.getByRole("planner").run({
      sessionId: "worker-live-sess",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "stay alive across web restart" }],
      workspaceDir: wsRoot,
    });

    // Wait briefly for Worker heartbeat to publish busy state into SQLite
    await new Promise((r) => setTimeout(r, 150));

    // Web reads live Worker telemetry via SQLite
    const health = (await fetch(`${baseUrl}/healthz`).then((r) => r.json())) as Record<string, unknown>;
    assert.equal(health.mode, "web");
    assert.equal(health.workerOnline, true);

    const agentsBefore = (await fetch(`${baseUrl}/api/agents`).then((r) => r.json())) as {
      workerOnline: boolean;
      agents: Array<{ role: string; status: string; activeSessionCount: number }>;
    };
    assert.equal(agentsBefore.workerOnline, true);
    const busyPlanner = agentsBefore.agents.find((a) => a.role === "planner");
    assert.equal(busyPlanner?.status, "busy");
    assert.equal(busyPlanner?.activeSessionCount, 1);

    // RESTART Web server completely while Worker session is running!
    await web.stop();
    web = createWebApp(makeCfg());
    bound = await web.start();
    baseUrl = `http://${bound.host}:${bound.port}${web.config.server.base_path}`;

    // Worker session must survive Web restart and complete cleanly!
    const activeRes = await activeRun;
    assert.equal(activeRes.text, "WORKER_STILL_ALIVE");
    assert.equal(sessionCompleted, true);

    // Web sends stage decision -> Worker executes via SQLite control_commands
    const decRes = await fetch(
      `${baseUrl}/api/dashboard/projects/${encodeURIComponent(run.run_id)}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", decidedBy: "web_owner" }),
      },
    );
    assert.equal(decRes.status, 200);
    const decJson = (await decRes.json()) as { ok: boolean; project: { status: string } };
    assert.equal(decJson.ok, true);
    assert.equal(decJson.project.status, "调研成功");

    // Cross-entry real-time SSE push: Worker updates SQLite (e.g., Feishu card click) -> Web SSE notifies browser < 1.5s
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/dashboard/events`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
    assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const readUntil = async (needle: string, timeoutMs = 2500): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuf.includes(needle)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE "${needle}", got: ${sseBuf}`);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) => {
            timer = setTimeout(() => resolve({ done: true, value: undefined }), remaining);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (next.value) {
          sseBuf += decoder.decode(next.value, { stream: true });
        } else if (next.done) {
          throw new Error(`SSE ended/timed out before "${needle}", got: ${sseBuf}`);
        }
      }
      return sseBuf;
    };

    await readUntil("event: connected");

    // Trigger a Feishu card click on the separate Worker process
    const run2 = worker.feishuChannel.createRunAndBindThread({
      prompt: "飞书卡片触发实时同步验证",
      kind: "research",
    });
    worker.store.updateWorkflowRun(run2.run_id, {
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
    });
    await worker.feishuChannel.handleCardAction({
      actionValue: {
        action: "stage_decision",
        runId: run2.run_id,
        stage: "research",
        decision: "approve",
      },
      operatorOpenId: worker.config.feishu.owner_open_id,
    });

    const sseOutput = await readUntil("event: state", 2500);
    assert.ok(sseOutput.includes("event: state"));
    sseAbort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await web.stop();
    await worker.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
