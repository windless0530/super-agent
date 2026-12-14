import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { createSuperAgentApp } from "../../src/index.js";
import { backfillHistoricalMetrics } from "../../src/store/metrics-backfill.js";
import {
  MetricsStore,
  measureOtherOperation,
  resolveMetricsDbPath,
} from "../../src/store/metrics-store.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";

test("MetricsStore records LLM/Tool/Other events, binds correlationId, and aggregates single-task & cross-task metrics", () => {
  assert.equal(resolveMetricsDbPath("/tmp/super-agent.db"), "/tmp/super-agent-metrics.db");
  assert.equal(resolveMetricsDbPath(":memory:"), ":memory:");

  const store = new MetricsStore(":memory:");
  try {
    const baseTs = Date.parse("2026-12-14T10:00:00.000Z");

    // Pre-run intake event correlated by messageId
    store.recordEvent({
      tsMs: baseTs,
      correlationId: "om_msg_1",
      stage: "intake",
      category: "llm",
      name: "commander",
      role: "commander",
      model: "gemini-4-hydrogen-medium",
      harness: "agy_cli",
      durationMs: 4200,
      success: true,
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
    });
    const bound = store.bindCorrelationToRunId("om_msg_1", "SA-20261214-001");
    assert.equal(bound, 1);

    // Research LLM & Tools & Other
    store.recordEvent({
      tsMs: baseTs + 10_000,
      runId: "SA-20261214-001",
      stage: "research",
      category: "llm",
      name: "planner",
      role: "planner",
      model: "gemini-4-neon-high",
      durationMs: 20_000,
      success: true,
      totalTokens: 50_000,
    });
    store.recordEvent({
      tsMs: baseTs + 11_000,
      runId: "SA-20261214-001",
      stage: "research",
      category: "tool",
      name: "read_file",
      role: "planner",
      durationMs: 1200,
      success: true,
    });
    store.recordEvent({
      tsMs: baseTs + 12_000,
      runId: "SA-20261214-001",
      stage: "research",
      category: "tool",
      name: "read_file",
      role: "planner",
      durationMs: 800,
      success: false,
      errorCode: "ENOENT",
    });
    store.recordEvent({
      tsMs: baseTs + 13_000,
      runId: "SA-20261214-001",
      stage: "research",
      category: "tool",
      name: "web_search_prime",
      role: "planner",
      durationMs: 3000,
      success: true,
    });
    store.recordEvent({
      tsMs: baseTs + 20_000,
      runId: "SA-20261214-001",
      stage: "research",
      category: "other",
      name: "feishu_doc_publish",
      role: "planner",
      durationMs: 800,
      success: true,
    });

    // Second task for cross-task aggregation
    store.recordEvent({
      tsMs: baseTs + 86_400_000,
      runId: "SA-20261215-001",
      stage: "development",
      category: "llm",
      name: "developer",
      role: "developer",
      model: "glm-5.4",
      durationMs: 10_000,
      success: true,
      totalTokens: 20_000,
    });
    store.recordEvent({
      tsMs: baseTs + 86_401_000,
      runId: "SA-20261215-001",
      stage: "development",
      category: "tool",
      name: "read_file",
      role: "developer",
      durationMs: 500,
      success: true,
    });

    // Single-task detail verification
    const run1 = store.getRunMetrics("SA-20261214-001");
    assert.equal(run1.excludesHumanWaitTime, true);
    assert.equal(run1.totalActiveDurationMs, 4200 + 20_000 + 1200 + 800 + 3000 + 800);
    assert.equal(run1.categories.llm.count, 2);
    assert.equal(run1.categories.llm.durationMs, 24_200);
    assert.equal(run1.categories.llm.successRate, 100);
    assert.equal(run1.categories.tool.count, 3);
    assert.equal(run1.categories.tool.durationMs, 5000);
    assert.equal(run1.categories.tool.successRate, 66.7);
    assert.equal(run1.categories.other.count, 1);
    assert.equal(run1.categories.other.durationMs, 800);

    // Per-tool breakdown sorted by durationMs DESC
    assert.equal(run1.toolBreakdown[0]?.name, "web_search_prime");
    assert.equal(run1.toolBreakdown[0]?.durationMs, 3000);
    assert.equal(run1.toolBreakdown[1]?.name, "read_file");
    assert.equal(run1.toolBreakdown[1]?.count, 2);
    assert.equal(run1.toolBreakdown[1]?.durationMs, 2000);
    assert.equal(run1.toolBreakdown[1]?.successRate, 50);

    // Cross-task global summary
    const global = store.getGlobalMetricsSummary();
    assert.equal(global.totalRunsWithMetrics, 2);
    assert.equal(global.categories.llm.count, 3);
    assert.equal(global.categories.tool.count, 4);
    assert.equal(global.categories.other.count, 1);
    assert.equal(global.dailyTrend.length, 2);
    const readFileGlobal = global.topTools.find((t) => t.name === "read_file");
    assert.equal(readFileGlobal?.count, 3);
    assert.equal(readFileGlobal?.durationMs, 2500);
  } finally {
    store.close();
  }
});

test("measureOtherOperation records both successful and failed non-LLM system ops", async () => {
  const store = new MetricsStore(":memory:");
  try {
    const out = await measureOtherOperation(
      store,
      { name: "git_repo_provision", runId: "SA-20261215-002", stage: "development" },
      async () => "ok",
    );
    assert.equal(out, "ok");

    await assert.rejects(
      measureOtherOperation(
        store,
        { name: "git_delivery_push", runId: "SA-20261215-002", stage: "development" },
        async () => {
          throw new Error("remote rejected");
        },
      ),
      /remote rejected/,
    );

    const m = store.getRunMetrics("SA-20261215-002");
    assert.equal(m.categories.other.count, 2);
    assert.equal(m.categories.other.successCount, 1);
    assert.equal(m.categories.other.failCount, 1);
    assert.equal(m.categories.other.successRate, 50);
  } finally {
    store.close();
  }
});

test("backfillHistoricalMetrics reconstructs verifiable LLM, tool counts, and other ops while excluding human wait time and remaining idempotent", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-metrics-backfill-"));
  const mainDbPath = path.join(tmp, "super-agent.db");
  const metricsDbPath = path.join(tmp, "super-agent-metrics.db");
  const store = new SqliteStore(mainDbPath);
  const metricsStore = new MetricsStore(metricsDbPath);

  try {
    const runWs = path.join(tmp, "SA-20261214-010");
    fs.mkdirSync(path.join(runWs, "research"), { recursive: true });

    // Record inbox event -> 15s intake -> workflow_run created
    store.recordInboxEvent({
      event_id: "evt_bf_1",
      source: "feishu_ws",
      bot_role: "commander",
      chat_id: "oc_bf",
      message_id: "om_bf_root",
      root_id: null,
      parent_id: null,
      sender_open_id: "ou_owner",
      text_content: "调研时序库方案",
      raw_json: "{}",
    });
    // Backdate inbox_events & workflow_runs timestamps precisely via raw SQLite
    const run = store.createWorkflowRun({
      run_id: "SA-20261214-010",
      project_name: "时序库选型调研",
      kind: "research",
      status: "调研成功",
      phase: "research_done",
      prompt: "调研时序库方案",
      intent_contract: null,
      workspace_dir: runWs,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/mock",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_bf",
      thread_a_root_msg_id: "om_bf_root",
      worker_chat_id: "oc_bf_grp",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });
    assert.equal(run.run_id, "SA-20261214-010");

    // Enqueue realistic outbox timeline + 5-hour human acceptance wait afterwards
    const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    rawDb.prepare("UPDATE inbox_events SET created_at = ? WHERE message_id = ?").run("2026-12-14T10:00:00.000Z", "om_bf_root");
    rawDb.prepare("UPDATE workflow_runs SET created_at = ?, updated_at = ? WHERE run_id = ?").run(
      "2026-12-14T10:00:15.000Z",
      "2026-12-14T15:10:00.000Z", // 5 hours later when human clicked approve!
      "SA-20261214-010",
    );

    const insertOutbox = (id: string, key: string, role: string, type: string, text: string, iso: string) => {
      rawDb
        .prepare(
          `INSERT INTO outbox_messages (id, idempotency_key, run_id, bot_role, target_type, target_id, payload_json, status, priority, attempts, created_at)
           VALUES (?, ?, 'SA-20261214-010', ?, ?, 'oc_bf_grp', ?, 'sent', 10, 1, ?)`,
        )
        .run(id, key, role, type, JSON.stringify({ text }), iso);
    };

    insertOutbox("o1", "dispatch_card:research:SA-20261214-010", "commander", "card", "🚀 已接单派发", "2026-12-14T10:00:20.000Z"); // +5s setup
    insertOutbox("o2", "chat:planner:1", "planner", "chat", "🧭 接单开始调研｜第 1/3 轮（SA-20261214-010）", "2026-12-14T10:00:21.000Z");
    insertOutbox(
      "o3",
      "chat:planner:2",
      "planner",
      "chat",
      "📝 第 1/3 轮方案已提交，请圣裁评审\n- **检索证据**：执行 **12** 次工具调用（`read_file`、`search_web`）",
      "2026-12-14T10:02:21.000Z", // +120s planner
    );
    insertOutbox("o4", "chat:plan_reviewer:1", "plan_reviewer", "chat", "✅ 第 1/3 轮方案评审通过", "2026-12-14T10:03:21.000Z"); // +60s reviewer
    insertOutbox("o5", "research_ready_card:SA-20261214-010:r1", "commander", "card", "📋 方案调研待验收", "2026-12-14T10:03:29.000Z"); // +8s doc publish

    const first = backfillHistoricalMetrics(mainDbPath, metricsStore, tmp, { agyBrainDir: null });
    assert.equal(first.runsScanned, 1);
    assert.equal(first.eventsInserted, 6); // commander + group_setup + planner + tool_agg(12) + reviewer + doc_publish

    // Second run MUST be 100% idempotent
    const second = backfillHistoricalMetrics(mainDbPath, metricsStore, tmp, { agyBrainDir: null });
    assert.equal(second.eventsInserted, 0);
    assert.equal(second.eventsSkipped, 6);

    const m = metricsStore.getRunMetrics("SA-20261214-010");
    // Exact active duration = 15s (intake) + 5s (setup) + 120s (planner) + 60s (reviewer) + 8s (doc publish) = 208s
    // The 5-hour human acceptance wait MUST NOT be counted!
    assert.equal(m.totalActiveDurationMs, 208_000);
    assert.equal(m.categories.llm.count, 3);
    assert.equal(m.categories.llm.durationMs, 195_000);
    assert.equal(m.categories.tool.count, 12);
    assert.equal(m.categories.other.count, 2);
    assert.equal(m.categories.other.durationMs, 13_000);
    assert.equal(m.hasBackfillData, true);
    assert.deepEqual(m.toolBreakdown[0]?.toolsUsed, ["read_file", "search_web"]);
  } finally {
    metricsStore.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("backfillHistoricalMetrics parses agy transcript_full.jsonl for exact per-tool & pure-LLM sub-call breakdown and clearBackfillEvents preserves live events", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-metrics-transcript-"));
  const mainDbPath = path.join(tmp, "super-agent.db");
  const metricsDbPath = path.join(tmp, "super-agent-metrics.db");
  const brainDir = path.join(tmp, "agy-brain");
  const store = new SqliteStore(mainDbPath);
  const metricsStore = new MetricsStore(metricsDbPath);

  try {
    const runWs = path.join(tmp, "SA-20261214-020");
    fs.mkdirSync(path.join(runWs, "research"), { recursive: true });
    store.createWorkflowRun({
      run_id: "SA-20261214-020",
      project_name: "转录细粒度测试",
      kind: "research",
      status: "调研成功",
      phase: "research_done",
      prompt: "测试转录细粒度",
      intent_contract: null,
      workspace_dir: runWs,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/mock2",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_tr",
      thread_a_root_msg_id: "om_tr_root",
      worker_chat_id: "oc_tr_grp",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    // Write a realistic agy transcript_full.jsonl for planner (total wall: 40s, parallel tool batch wall: 10s -> pure LLM: 30s)
    const convLogDir = path.join(brainDir, "conv-001", ".system_generated", "logs");
    fs.mkdirSync(convLogDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-14T11:00:00.000Z",
        content: "<system_instructions>\n你是 SA-方案-导师（planner）\n</system_instructions>\n任务编号：SA-20261214-020",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T11:00:05.000Z",
        model: "gemini-4-neon-high",
        input_tokens: 8000,
        output_tokens: 1000,
        tool_calls: [
          { name: "call_mcp_tool", args: { ServerName: "glm-web-reader", ToolName: "webReader" } },
          { name: "search_web", args: { query: "tsdb benchmark" } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-12-14T11:00:05.000Z",
        status: "DONE",
        content: "Created At: 2026-12-14T11:00:05.000Z\nCompleted At: 2026-12-14T11:00:15.000Z\nok",
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        created_at: "2026-12-14T11:00:07.000Z",
        status: "ERROR",
        content: "Created At: 2026-12-14T11:00:07.000Z\nCompleted At: 2026-12-14T11:00:12.000Z\nerror",
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T11:00:40.000Z",
        model: "gemini-4-neon-high",
        input_tokens: 4000,
        output_tokens: 2000,
        status: "DONE",
        content: "最终调研报告",
      }),
    ];
    fs.writeFileSync(path.join(convLogDir, "transcript_full.jsonl"), `${lines.join("\n")}\n`, "utf8");

    // Also insert a live event to verify clearBackfillEvents() leaves live events untouched
    metricsStore.recordEvent({
      runId: "SA-20261214-020",
      stage: "system",
      category: "other",
      name: "feishu_message_send",
      durationMs: 250,
      success: true,
      source: "live",
    });

    const summary = backfillHistoricalMetrics(mainDbPath, metricsStore, tmp, { agyBrainDir: brainDir });
    assert.equal(summary.transcriptsMatched, 1);

    const m = metricsStore.getRunMetrics("SA-20261214-020");
    // Pure LLM duration = 40s session wall - 10s parallel tool wall = 30s
    assert.equal(m.categories.llm.count, 1);
    assert.equal(m.categories.llm.durationMs, 30_000);
    assert.equal(m.llmBreakdown[0]?.name, "research_plan");
    assert.equal(m.llmBreakdown[0]?.label, "方案调研与撰写");
    assert.equal(m.llmBreakdown[0]?.totalTokens, 15_000);
    // Tools broken down individually with exact durations (10s + 5s = 15s sum of individual tool durations)
    assert.equal(m.categories.tool.count, 2);
    assert.equal(m.categories.tool.durationMs, 15_000);
    assert.equal(m.categories.tool.successRate, 50);
    const webReader = m.toolBreakdown.find((t) => t.name === "mcp:webReader");
    assert.equal(webReader?.count, 1);
    assert.equal(webReader?.durationMs, 10_000);
    assert.equal(webReader?.successRate, 100);
    const searchWeb = m.toolBreakdown.find((t) => t.name === "search_web");
    assert.equal(searchWeb?.count, 1);
    assert.equal(searchWeb?.durationMs, 5_000);
    assert.equal(searchWeb?.successRate, 0);

    // clearBackfillEvents only removes source='backfill', preserving the 1 live event
    const removed = metricsStore.clearBackfillEvents();
    assert.ok(removed >= 3);
    const afterClear = metricsStore.getRunMetrics("SA-20261214-020");
    assert.equal(afterClear.totalCalls, 1);
    assert.equal(afterClear.categories.other.count, 1);
    assert.equal(afterClear.hasLiveData, true);
    assert.equal(afterClear.hasBackfillData, false);
  } finally {
    metricsStore.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("E2E Live Instrumentation & Dashboard Metrics APIs capture LLM, per-tool, and other ops automatically", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-metrics-e2e-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  let reviewerDone = false;
  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander") {
        return {
          text: JSON.stringify({
            action: "start_workflow",
            workflowKind: "research",
            title: "时序监控链路验证",
            intentId: "default",
            needsClarification: false,
            questions: [],
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          durationMs: 320,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner") {
        return {
          text: '<title>方案</title><h1 seq="auto">监控设计</h1><p>正文</p>',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [
            { tool: "read_file", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString(), durationMs: 120 },
            { tool: "web_search_prime", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString(), durationMs: 480 },
            { tool: "web_search_prime", input: {}, outputPreview: "timeout", isError: true, timestamp: new Date().toISOString(), durationMs: 300 },
          ],
          usage: { inputTokens: 500, outputTokens: 200, totalTokens: 700 },
          durationMs: 2500, // 2500 wall - 900 tools = 1600 pure LLM
          sessionId: ctx.sessionId,
        };
      }
      reviewerDone = true;
      return {
        text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "ok", "issues": []}\n```',
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280 },
        durationMs: 600,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });
  const ch = app.feishuChannel as unknown as {
    larkCli: {
      publishOrUpdateTaskDocument: () => Promise<{
        documentId: string;
        url: string;
        title: string;
        docFormat: "xml";
        usedUserFallback: boolean;
        ownerPermissionGranted: boolean;
      }>;
    };
  };
  ch.larkCli.publishOrUpdateTaskDocument = async () => ({
    documentId: "doxcnMetric1",
    url: "https://my.feishu.cn/docx/doxcnMetric1",
    title: "mock",
    docFormat: "xml",
    usedUserFallback: false,
    ownerPermissionGranted: true,
  });

  const { host, port } = await app.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    const res = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_metrics_e2e_1",
      botRole: "commander",
      chatId: "oc_owner_p2p",
      messageId: "om_metrics_e2e_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "帮我调研一下轻量级本地时序数据库方案",
    });
    assert.ok(res.runId);

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      (!reviewerDone || app.store.getWorkflowRun(res.runId!)?.status !== "调研待验收")
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // 1. Single-task metrics API
    const detailRes = (await fetch(
      `${baseUrl}/api/dashboard/projects/${encodeURIComponent(res.runId!)}/metrics`,
    ).then((r) => r.json())) as {
      ok: boolean;
      metrics: {
        runId: string;
        totalActiveDurationMs: number;
        categories: {
          llm: { count: number; durationMs: number; successRate: number };
          tool: { count: number; durationMs: number; successRate: number };
          other: { count: number; successRate: number };
        };
        toolBreakdown: Array<{ name: string; count: number; durationMs: number; successRate: number }>;
        llmBreakdown: Array<{ name: string; label: string; count: number; durationMs: number }>;
      };
    };
    assert.equal(detailRes.ok, true);
    assert.equal(detailRes.metrics.runId, res.runId);
    // LLM: commander(320) + planner pure(2500-900=1600) + plan_reviewer(600) = 2520ms
    assert.equal(detailRes.metrics.categories.llm.count, 3);
    assert.equal(detailRes.metrics.categories.llm.durationMs, 2520);
    assert.equal(detailRes.metrics.categories.llm.successRate, 100);
    assert.ok(detailRes.metrics.llmBreakdown.some((x) => x.name === "intake_understand" && x.durationMs === 320));
    assert.ok(detailRes.metrics.llmBreakdown.some((x) => x.name === "research_plan" && x.durationMs === 1600));
    assert.ok(detailRes.metrics.llmBreakdown.some((x) => x.name === "research_review" && x.durationMs === 600));
    // Tools: read_file(120) + web_search_prime(480+300=780, 1 fail) = 900ms, 3 calls, 66.7%
    assert.equal(detailRes.metrics.categories.tool.count, 3);
    assert.equal(detailRes.metrics.categories.tool.durationMs, 900);
    assert.equal(detailRes.metrics.categories.tool.successRate, 66.7);
    const wsTool = detailRes.metrics.toolBreakdown.find((t) => t.name === "web_search_prime");
    assert.equal(wsTool?.count, 2);
    assert.equal(wsTool?.durationMs, 780);
    assert.equal(wsTool?.successRate, 50);
    // Other: worker_group_setup + feishu_doc_publish
    assert.ok(detailRes.metrics.categories.other.count >= 1);

    // 2. Global summary API + Dashboard projects preview
    const sumRes = (await fetch(`${baseUrl}/api/dashboard/metrics/summary`).then((r) =>
      r.json(),
    )) as { ok: boolean; metricsSummary: { totalRunsWithMetrics: number; categories: { llm: { count: number } } } };
    assert.equal(sumRes.ok, true);
    assert.equal(sumRes.metricsSummary.totalRunsWithMetrics, 1);
    assert.equal(sumRes.metricsSummary.categories.llm.count, 3);

    const projRes = (await fetch(`${baseUrl}/api/dashboard/projects`).then((r) => r.json())) as {
      metricsSummary: { totalRunsWithMetrics: number } | null;
      projects: Array<{ runId: string; metricsPreview: { hasData: boolean; llmCount: number; toolCount: number } | null }>;
    };
    assert.equal(projRes.metricsSummary?.totalRunsWithMetrics, 1);
    assert.equal(projRes.projects[0]?.metricsPreview?.hasData, true);
    assert.equal(projRes.projects[0]?.metricsPreview?.llmCount, 3);
    assert.equal(projRes.projects[0]?.metricsPreview?.toolCount, 3);

    // 3. Dashboard HTML renders cross-task monitor, SSR bootstrap, ETag/304 & zero-overflow timing tables
    const htmlRes = await fetch(`${baseUrl}/`, { headers: { "accept-encoding": "br, gzip" } });
    assert.equal(htmlRes.status, 200);
    const etag = htmlRes.headers.get("etag");
    assert.ok(etag);
    const html = await htmlRes.text();
    assert.ok(html.includes("跨任务执行耗时监控"));
    assert.ok(html.includes("toggleRunDetail"));
    assert.ok(html.includes("工具调用细分"));
    assert.ok(html.includes("window.__SA_INIT__="));
    assert.ok(html.includes("runMetricsById"));
    assert.match(html, /table-layout:\s*fixed/);

    // Conditional GET returns 304 Not Modified immediately
    const notModRes = await fetch(`${baseUrl}/`, { headers: { "if-none-match": etag } });
    assert.equal(notModRes.status, 304);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
