import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MetricStage, MetricsStore } from "./metrics-store.js";
import { queryAll } from "./sqlite-helpers.js";

export interface BackfillResult {
  runsScanned: number;
  eventsInserted: number;
  eventsSkipped: number;
  transcriptsMatched: number;
  byRun: Record<string, number>;
}

export interface BackfillOptions {
  /**
   * Directory containing Antigravity CLI transcripts (`<dir>/<convId>/.system_generated/logs/transcript*.jsonl`).
   * Pass `null` to skip transcript scanning (e.g. isolated unit tests).
   * Defaults to `~/.gemini/antigravity-cli/brain`.
   */
  agyBrainDir?: string | null;
}

interface MainRunRow {
  run_id: string;
  kind: string;
  status: string;
  created_at: string;
  updated_at: string;
  workspace_dir: string;
  thread_a_root_msg_id: string | null;
}

interface MainOutboxRow {
  id: string;
  bot_role: string;
  target_type: string;
  idempotency_key: string;
  payload_json: string;
  created_at: string;
}

interface MainLedgerRow {
  id: string;
  run_id: string | null;
  agent_role: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  created_at: string;
}

interface TranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  exit_code?: number;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
  }>;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function extractOutboxText(payloadJson: string): string {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    if (typeof parsed.text === "string") return parsed.text;
    const header = parsed.header as Record<string, unknown> | undefined;
    const title = header?.title as Record<string, unknown> | undefined;
    if (typeof title?.content === "string") return title.content;
    return "";
  } catch {
    return "";
  }
}

function parseToolSummaryFromPlannerMsg(
  text: string,
): { count: number; toolsUsed: string[] } | null {
  const m = text.match(/执行\s*\*{0,2}(\d+)\*{0,2}\s*次工具调用(?:（([^）]+)）)?/);
  if (!m?.[1]) return null;
  const count = Number.parseInt(m[1], 10);
  if (!Number.isFinite(count) || count <= 0) return null;
  const rawTools = m[2] || "";
  const toolsUsed = rawTools
    .split(/[、,，]/)
    .map((t) => t.replace(/[`*\s]/g, "").trim())
    .filter((t) => Boolean(t) && t !== "无");
  return { count, toolsUsed };
}

function claimNearestLedgerRow(
  rows: MainLedgerRow[],
  usedIds: Set<string>,
  role: string,
  targetMs: number,
  windowMs = 20_000,
): MainLedgerRow | null {
  let best: MainLedgerRow | null = null;
  let bestDiff = Infinity;
  for (const row of rows) {
    if (usedIds.has(row.id)) continue;
    if (row.agent_role !== role) continue;
    const ts = parseIsoMs(row.created_at);
    if (ts === null) continue;
    const diff = Math.abs(ts - targetMs);
    if (diff <= windowMs && diff < bestDiff) {
      best = row;
      bestDiff = diff;
    }
  }
  if (best) usedIds.add(best.id);
  return best;
}

function classifyTranscriptPrompt(
  promptText: string,
): {
  runId: string;
  role: string;
  llmName: string;
  stage: MetricStage;
} | null {
  if (!promptText.includes("<system_instructions>")) return null;
  const runMatch =
    promptText.match(/任务编号[:：]\s*(SA-\d{8}-\d{3,})/) ||
    promptText.match(/当前上下文任务[:：]\s*(SA-\d{8}-\d{3,})/) ||
    promptText.match(/任务[:：]\s*(SA-\d{8}-\d{3,})/) ||
    promptText.match(/\b(SA-\d{8}-\d{3,})\b/);
  const runId = runMatch?.[1];
  if (!runId) return null;

  if (promptText.includes("受控单文档评论")) {
    const roleMatch = promptText.match(/责任作者（([a-z_]+)）/);
    return {
      runId,
      role: roleMatch?.[1] || "planner",
      llmName: "doc_comment_edit",
      stage: "comment_edit",
    };
  }
  if (promptText.includes("SA-方案-圣裁") || promptText.includes("plan_reviewer")) {
    return { runId, role: "plan_reviewer", llmName: "research_review", stage: "research" };
  }
  if (promptText.includes("SA-方案-导师") || promptText.includes("（planner）")) {
    return { runId, role: "planner", llmName: "research_plan", stage: "research" };
  }
  if (promptText.includes("SA-研发-导师") || promptText.includes("spec_writer")) {
    return { runId, role: "spec_writer", llmName: "dev_spec", stage: "development" };
  }
  if (promptText.includes("SA-研发-战神") || promptText.includes("（developer）")) {
    return { runId, role: "developer", llmName: "dev_coding", stage: "development" };
  }
  if (promptText.includes("SA-研发-圣裁") || promptText.includes("dev_reviewer")) {
    const isCodeReview = promptText.includes("Git Diff") || promptText.includes("SelfTestHandoff");
    return {
      runId,
      role: "dev_reviewer",
      llmName: isCodeReview ? "dev_code_review" : "dev_spec_review",
      stage: "development",
    };
  }
  if (promptText.includes("SA-先知") || promptText.includes("（commander）")) {
    if (promptText.includes("多模态附件理解与 OCR")) {
      return { runId, role: "commander", llmName: "intake_multimodal", stage: "intake" };
    }
    if (promptText.includes("已绑定任务话题")) {
      return { runId, role: "commander", llmName: "bound_route", stage: "intake" };
    }
    if (promptText.includes("前置需求理解")) {
      return { runId, role: "commander", llmName: "intake_understand", stage: "intake" };
    }
    if (promptText.includes("当前上下文任务")) {
      return { runId, role: "commander", llmName: "contextual_qa", stage: "research" };
    }
    return { runId, role: "commander", llmName: "intake_understand", stage: "intake" };
  }
  return null;
}

function normalizeTranscriptToolName(call: {
  name?: string;
  args?: Record<string, unknown>;
}): string {
  const rawName = String(call.name || "unknown_tool").trim();
  if (rawName === "call_mcp_tool" && call.args?.ToolName) {
    const toolName = String(call.args.ToolName).replace(/^"|"$/g, "").trim();
    if (toolName) return `mcp:${toolName}`;
  }
  return rawName;
}

function parseGenericStepBounds(step: TranscriptLine): {
  startMs: number | null;
  endMs: number | null;
  durationMs: number;
} {
  const content = String(step.content || "");
  const m1 = content.match(/Created At:\s*([^\n]+)/);
  const m2 = content.match(/Completed At:\s*([^\n]+)/);
  const startMs = parseIsoMs(m1?.[1]?.trim()) ?? parseIsoMs(step.created_at);
  const endMs = parseIsoMs(m2?.[1]?.trim()) ?? startMs;
  const durationMs =
    startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : 0;
  return { startMs, endMs, durationMs };
}

interface ClassifiedTranscript {
  runId: string;
  role: string;
  llmName: string;
  stage: MetricStage;
}

function readTranscriptSteps(filePath: string): TranscriptLine[] | null {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const rawLines = rawText.trim().split("\n");
  if (rawLines.length < 2) return null;
  const steps: TranscriptLine[] = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    try {
      steps.push(JSON.parse(line) as TranscriptLine);
    } catch {
      // ignore malformed line
    }
  }
  return steps.length >= 2 ? steps : null;
}

function recordTranscriptToolBatch(params: {
  convId: string;
  stepIndex: number;
  stepTs: number;
  calls: NonNullable<TranscriptLine["tool_calls"]>;
  steps: TranscriptLine[];
  classified: ClassifiedTranscript;
  metricsStore: MetricsStore;
  onRecorded: (runId: string, inserted: boolean) => void;
}): { parallelWallMs: number; maxEndMs: number } {
  let batchStartMin = Infinity;
  let batchEndMax = 0;
  let maxEndMs = params.stepTs;

  for (let j = 0; j < params.calls.length; j += 1) {
    const call = params.calls[j];
    if (!call) continue;
    const resultStep = params.steps[params.stepIndex + 1 + j];
    const toolName = normalizeTranscriptToolName(call);
    let toolDur = 0;
    let toolOk = true;
    let toolTs = params.stepTs;

    if (resultStep && resultStep.type === "GENERIC") {
      const bounds = parseGenericStepBounds(resultStep);
      toolDur = bounds.durationMs;
      if (bounds.startMs !== null && bounds.startMs < batchStartMin) {
        batchStartMin = bounds.startMs;
      }
      if (bounds.endMs !== null && bounds.endMs > batchEndMax) {
        batchEndMax = bounds.endMs;
      }
      if (bounds.endMs !== null) {
        toolTs = bounds.endMs;
        if (bounds.endMs > maxEndMs) maxEndMs = bounds.endMs;
      }
      toolOk =
        resultStep.status !== "ERROR" &&
        (resultStep.exit_code === undefined || resultStep.exit_code === 0);
    }

    params.onRecorded(
      params.classified.runId,
      params.metricsStore.recordEvent({
        id: `bf:tr:${params.convId}:tool:${params.stepIndex}:${j}`,
        tsMs: toolTs,
        runId: params.classified.runId,
        stage: params.classified.stage,
        category: "tool",
        name: toolName,
        role: params.classified.role,
        harness: "agy_cli",
        durationMs: toolDur,
        success: toolOk,
        source: "backfill",
      }),
    );
  }

  const parallelWallMs =
    batchEndMax > batchStartMin && Number.isFinite(batchStartMin)
      ? batchEndMax - batchStartMin
      : 0;
  return { parallelWallMs, maxEndMs };
}

function backfillSingleTranscript(
  convId: string,
  filePath: string,
  knownRunIds: Set<string>,
  metricsStore: MetricsStore,
  onRecorded: (runId: string, inserted: boolean) => void,
): ClassifiedTranscript | null {
  const steps = readTranscriptSteps(filePath);
  if (!steps) return null;
  const classified = classifyTranscriptPrompt(String(steps[0]?.content || ""));
  if (!classified || !knownRunIds.has(classified.runId)) return null;

  const sessionStartMs = parseIsoMs(steps[0]?.created_at) ?? Date.now();
  let sessionEndMs = sessionStartMs;
  let totalParallelToolWallMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let resolvedModel = "";
  let llmTurns = 0;
  let lastStatus = "DONE";

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step) continue;
    const stepTs = parseIsoMs(step.created_at);
    if (stepTs !== null && stepTs > sessionEndMs) sessionEndMs = stepTs;
    if (step.status) lastStatus = step.status;
    if (step.type !== "PLANNER_RESPONSE") continue;

    llmTurns += 1;
    if (step.model) resolvedModel = step.model;
    totalInputTokens += Math.max(0, Number(step.input_tokens || 0));
    totalOutputTokens += Math.max(0, Number(step.output_tokens || 0));

    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) continue;

    const batch = recordTranscriptToolBatch({
      convId,
      stepIndex: i,
      stepTs: stepTs ?? sessionStartMs,
      calls,
      steps,
      classified,
      metricsStore,
      onRecorded,
    });
    totalParallelToolWallMs += batch.parallelWallMs;
    if (batch.maxEndMs > sessionEndMs) sessionEndMs = batch.maxEndMs;
  }

  const totalSessionWallMs = Math.max(0, sessionEndMs - sessionStartMs);
  const pureLlmDurationMs = Math.max(0, totalSessionWallMs - totalParallelToolWallMs);
  const sessionSuccess = lastStatus !== "ERROR" && llmTurns > 0;

  onRecorded(
    classified.runId,
    metricsStore.recordEvent({
      id: `bf:tr:${convId}:llm`,
      tsMs: sessionEndMs,
      runId: classified.runId,
      stage: classified.stage,
      category: "llm",
      name: classified.llmName,
      role: classified.role,
      model: resolvedModel || null,
      harness: "agy_cli",
      durationMs: pureLlmDurationMs,
      success: sessionSuccess,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      source: "backfill",
      meta: {
        convId,
        llmTurns,
        wallDurationMs: totalSessionWallMs,
        parallelToolWallMs: totalParallelToolWallMs,
      },
    }),
  );

  return classified;
}

function backfillFromAgyTranscripts(
  agyBrainDir: string,
  knownRunIds: Set<string>,
  metricsStore: MetricsStore,
  onRecorded: (runId: string, inserted: boolean) => void,
): {
  transcriptsMatched: number;
  coveredRunRoles: Map<string, Set<string>>;
} {
  const coveredRunRoles = new Map<string, Set<string>>();
  let transcriptsMatched = 0;

  if (!agyBrainDir || !fs.existsSync(agyBrainDir)) {
    return { transcriptsMatched, coveredRunRoles };
  }

  let dirs: string[];
  try {
    dirs = fs.readdirSync(agyBrainDir);
  } catch {
    return { transcriptsMatched, coveredRunRoles };
  }

  for (const convId of dirs) {
    const logsDir = path.join(agyBrainDir, convId, ".system_generated", "logs");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const filePath = fs.existsSync(fullPath)
      ? fullPath
      : fs.existsSync(compactPath)
        ? compactPath
        : null;
    if (!filePath) continue;

    const classified = backfillSingleTranscript(
      convId,
      filePath,
      knownRunIds,
      metricsStore,
      onRecorded,
    );
    if (!classified) continue;

    transcriptsMatched += 1;
    const roleSet = coveredRunRoles.get(classified.runId) ?? new Set<string>();
    roleSet.add(classified.role);
    coveredRunRoles.set(classified.runId, roleSet);
  }

  return { transcriptsMatched, coveredRunRoles };
}

interface RunBackfillContext {
  mainDb: DatabaseSync;
  metricsStore: MetricsStore;
  workspaceRoot: string;
  run: MainRunRow;
  runCreatedMs: number | null;
  coveredRoles: Set<string>;
  allCommanderLedger: MainLedgerRow[];
  usedCommanderLedger: Set<string>;
  record: (runId: string, inserted: boolean) => void;
}

function backfillRunIntake(ctx: RunBackfillContext): void {
  const { run, runCreatedMs } = ctx;
  if (ctx.coveredRoles.has("commander") || !run.thread_a_root_msg_id || runCreatedMs === null) {
    return;
  }
  const inboxRow = ctx.mainDb
    .prepare("SELECT created_at FROM inbox_events WHERE message_id = ? LIMIT 1")
    .get(run.thread_a_root_msg_id) as { created_at?: string } | undefined;
  const inboxMs = parseIsoMs(inboxRow?.created_at);
  if (inboxMs === null) return;

  const intakeDur = runCreatedMs - inboxMs;
  if (intakeDur <= 0 || intakeDur > 180_000) return;

  const cmdLedger = claimNearestLedgerRow(
    ctx.allCommanderLedger,
    ctx.usedCommanderLedger,
    "commander",
    runCreatedMs,
    15_000,
  );
  ctx.record(
    run.run_id,
    ctx.metricsStore.recordEvent({
      id: `bf:${run.run_id}:intake:llm:commander:0`,
      tsMs: runCreatedMs,
      runId: run.run_id,
      stage: "intake",
      category: "llm",
      name: "intake_understand",
      role: "commander",
      model: "gemini-4-hydrogen-medium",
      harness: "agy_cli",
      durationMs: intakeDur,
      success: true,
      inputTokens: cmdLedger?.input_tokens ?? 0,
      outputTokens: cmdLedger?.output_tokens ?? 0,
      totalTokens: cmdLedger?.total_tokens ?? 0,
      source: "backfill",
    }),
  );
}

function backfillRunWorkerSetup(ctx: RunBackfillContext, outbox: MainOutboxRow[]): void {
  if (ctx.runCreatedMs === null) return;
  const firstDispatch = outbox.find((o) => o.idempotency_key.startsWith("dispatch_card:"));
  const dispatchMs = parseIsoMs(firstDispatch?.created_at);
  if (dispatchMs === null) return;

  const setupDur = dispatchMs - ctx.runCreatedMs;
  if (setupDur <= 0 || setupDur > 120_000) return;

  ctx.record(
    ctx.run.run_id,
    ctx.metricsStore.recordEvent({
      id: `bf:${ctx.run.run_id}:research:other:worker_group_setup:0`,
      tsMs: dispatchMs,
      runId: ctx.run.run_id,
      stage: ctx.run.kind === "development" ? "development" : "research",
      category: "other",
      name: "worker_group_setup",
      role: "commander",
      durationMs: setupDur,
      success: true,
      source: "backfill",
    }),
  );
}

interface OutboxTimelineState {
  ctx: RunBackfillContext;
  runLedger: MainLedgerRow[];
  usedRunLedger: Set<string>;
  activePlannerStartMs: number | null;
  activeReviewerStartMs: number | null;
  lastReviewDoneMs: number | null;
  plannerIdx: number;
  reviewerIdx: number;
  publishIdx: number;
  foundAnyOutboxRound: boolean;
}

function boundedDurationMs(startMs: number | null, endMs: number): number {
  return startMs !== null && endMs > startMs && endMs - startMs <= 3_600_000
    ? endMs - startMs
    : 0;
}

function handleOutboxPlannerSubmit(state: OutboxTimelineState, ts: number, text: string): void {
  const { ctx } = state;
  state.foundAnyOutboxRound = true;
  state.plannerIdx += 1;
  if (!ctx.coveredRoles.has("planner")) {
    const ledger = claimNearestLedgerRow(state.runLedger, state.usedRunLedger, "planner", ts, 20_000);
    ctx.record(
      ctx.run.run_id,
      ctx.metricsStore.recordEvent({
        id: `bf:${ctx.run.run_id}:research:llm:planner:${state.plannerIdx}`,
        tsMs: ts,
        runId: ctx.run.run_id,
        stage: "research",
        category: "llm",
        name: "research_plan",
        role: "planner",
        model: "gemini-4-neon-high",
        harness: "agy_cli",
        durationMs: boundedDurationMs(state.activePlannerStartMs, ts),
        success: true,
        inputTokens: ledger?.input_tokens ?? 0,
        outputTokens: ledger?.output_tokens ?? 0,
        totalTokens: ledger?.total_tokens ?? 0,
        source: "backfill",
      }),
    );
    const toolInfo = parseToolSummaryFromPlannerMsg(text);
    if (toolInfo && toolInfo.count > 0) {
      ctx.record(
        ctx.run.run_id,
        ctx.metricsStore.recordEvent({
          id: `bf:${ctx.run.run_id}:research:tool:agg:${state.plannerIdx}`,
          tsMs: ts,
          runId: ctx.run.run_id,
          stage: "research",
          category: "tool",
          name: "historical_tools_aggregate",
          role: "planner",
          durationMs: 0,
          success: true,
          count: toolInfo.count,
          source: "backfill",
          meta: { toolsUsed: toolInfo.toolsUsed, durationUnavailable: true },
        }),
      );
    }
  }
  state.activePlannerStartMs = null;
  state.activeReviewerStartMs = ts;
}

function handleOutboxReviewerOutcome(state: OutboxTimelineState, ts: number): void {
  const { ctx } = state;
  state.foundAnyOutboxRound = true;
  state.reviewerIdx += 1;
  if (!ctx.coveredRoles.has("plan_reviewer")) {
    const ledger = claimNearestLedgerRow(
      state.runLedger,
      state.usedRunLedger,
      "plan_reviewer",
      ts,
      20_000,
    );
    ctx.record(
      ctx.run.run_id,
      ctx.metricsStore.recordEvent({
        id: `bf:${ctx.run.run_id}:research:llm:plan_reviewer:${state.reviewerIdx}`,
        tsMs: ts,
        runId: ctx.run.run_id,
        stage: "research",
        category: "llm",
        name: "research_review",
        role: "plan_reviewer",
        model: "gemini-4-carbon-high",
        harness: "agy_cli",
        durationMs: boundedDurationMs(state.activeReviewerStartMs, ts),
        success: true,
        inputTokens: ledger?.input_tokens ?? 0,
        outputTokens: ledger?.output_tokens ?? 0,
        totalTokens: ledger?.total_tokens ?? 0,
        source: "backfill",
      }),
    );
  }
  state.activeReviewerStartMs = null;
  state.lastReviewDoneMs = ts;
}

function handleOutboxResearchFailure(state: OutboxTimelineState, ts: number, text: string): void {
  const { ctx } = state;
  if (state.activeReviewerStartMs !== null) {
    state.reviewerIdx += 1;
    ctx.record(
      ctx.run.run_id,
      ctx.metricsStore.recordEvent({
        id: `bf:${ctx.run.run_id}:research:llm:plan_reviewer:fail:${state.reviewerIdx}`,
        tsMs: ts,
        runId: ctx.run.run_id,
        stage: "research",
        category: "llm",
        name: "research_review",
        role: "plan_reviewer",
        model: "gemini-4-carbon-high",
        harness: "agy_cli",
        durationMs: Math.max(0, Math.min(3_600_000, ts - state.activeReviewerStartMs)),
        success: false,
        errorCode: text.slice(0, 180),
        source: "backfill",
      }),
    );
    state.activeReviewerStartMs = null;
  } else if (state.activePlannerStartMs !== null) {
    state.plannerIdx += 1;
    ctx.record(
      ctx.run.run_id,
      ctx.metricsStore.recordEvent({
        id: `bf:${ctx.run.run_id}:research:llm:planner:fail:${state.plannerIdx}`,
        tsMs: ts,
        runId: ctx.run.run_id,
        stage: "research",
        category: "llm",
        name: "research_plan",
        role: "planner",
        model: "gemini-4-neon-high",
        harness: "agy_cli",
        durationMs: Math.max(0, Math.min(3_600_000, ts - state.activePlannerStartMs)),
        success: false,
        errorCode: text.slice(0, 180),
        source: "backfill",
      }),
    );
    state.activePlannerStartMs = null;
  }
}

function backfillRunOutboxTimeline(
  ctx: RunBackfillContext,
  outbox: MainOutboxRow[],
  runLedger: MainLedgerRow[],
): boolean {
  const state: OutboxTimelineState = {
    ctx,
    runLedger,
    usedRunLedger: new Set<string>(),
    activePlannerStartMs: null,
    activeReviewerStartMs: null,
    lastReviewDoneMs: null,
    plannerIdx: 0,
    reviewerIdx: 0,
    publishIdx: 0,
    foundAnyOutboxRound: false,
  };

  for (const row of outbox) {
    const ts = parseIsoMs(row.created_at);
    if (ts === null) continue;
    const text = extractOutboxText(row.payload_json);

    if (
      row.bot_role === "planner" &&
      /(?:收到指令，开始处理|接单开始调研|收到第\s*\d+\s*轮.*(?:修订|反馈)|启动第\s*\d+\s*轮修订)/.test(
        text,
      )
    ) {
      state.activePlannerStartMs = ts;
      state.activeReviewerStartMs = null;
      continue;
    }

    if (row.bot_role === "planner" && /(?:方案已提交|方案已经提交)/.test(text)) {
      handleOutboxPlannerSubmit(state, ts, text);
      continue;
    }

    if (row.bot_role === "plan_reviewer" && /(?:评审通过|评审打回|评审结果)/.test(text)) {
      handleOutboxReviewerOutcome(state, ts);
      continue;
    }

    if (
      row.bot_role === "commander" &&
      /❌\s*调研执行失败/.test(text) &&
      !/shutting down/i.test(text)
    ) {
      handleOutboxResearchFailure(state, ts, text);
      continue;
    }

    if (
      state.lastReviewDoneMs !== null &&
      (row.idempotency_key.startsWith("research_ready_card:") ||
        row.idempotency_key.startsWith("research_ready:"))
    ) {
      const pubDur = ts - state.lastReviewDoneMs;
      if (pubDur > 0 && pubDur <= 180_000) {
        state.publishIdx += 1;
        ctx.record(
          ctx.run.run_id,
          ctx.metricsStore.recordEvent({
            id: `bf:${ctx.run.run_id}:research:other:feishu_doc_publish:${state.publishIdx}`,
            tsMs: ts,
            runId: ctx.run.run_id,
            stage: "research",
            category: "other",
            name: "feishu_doc_publish",
            role: "planner",
            durationMs: pubDur,
            success: true,
            source: "backfill",
          }),
        );
      }
      state.lastReviewDoneMs = null;
    }
  }

  return state.foundAnyOutboxRound;
}

function backfillRunWorkspaceFallback(ctx: RunBackfillContext): void {
  const { run, runCreatedMs } = ctx;
  if (ctx.coveredRoles.has("planner") || runCreatedMs === null) return;

  const resDir = path.join(run.workspace_dir || path.join(ctx.workspaceRoot, run.run_id), "research");
  const planPath = path.join(resDir, "round-1-plan.md");
  if (!fs.existsSync(planPath)) return;

  const planMtime = Math.floor(fs.statSync(planPath).mtimeMs);
  const planDur =
    planMtime > runCreatedMs && planMtime - runCreatedMs <= 3_600_000
      ? planMtime - runCreatedMs
      : 0;
  ctx.record(
    run.run_id,
    ctx.metricsStore.recordEvent({
      id: `bf:${run.run_id}:research:llm:planner:ws1`,
      tsMs: planMtime,
      runId: run.run_id,
      stage: "research",
      category: "llm",
      name: "research_plan",
      role: "planner",
      model: "gemini-4-neon-high",
      harness: "agy_cli",
      durationMs: planDur,
      success: true,
      source: "backfill",
    }),
  );

  const revPath = path.join(resDir, "round-1-review.json");
  if (!fs.existsSync(revPath) || ctx.coveredRoles.has("plan_reviewer")) return;

  const revMtime = Math.floor(fs.statSync(revPath).mtimeMs);
  const revDur =
    revMtime > planMtime && revMtime - planMtime <= 3_600_000 ? revMtime - planMtime : 0;
  ctx.record(
    run.run_id,
    ctx.metricsStore.recordEvent({
      id: `bf:${run.run_id}:research:llm:plan_reviewer:ws1`,
      tsMs: revMtime,
      runId: run.run_id,
      stage: "research",
      category: "llm",
      name: "research_review",
      role: "plan_reviewer",
      model: "gemini-4-carbon-high",
      harness: "agy_cli",
      durationMs: revDur,
      success: true,
      source: "backfill",
    }),
  );

  try {
    const revJson = JSON.parse(fs.readFileSync(revPath, "utf8")) as {
      toolTraceCount?: number;
    };
    if (typeof revJson.toolTraceCount === "number" && revJson.toolTraceCount > 0) {
      ctx.record(
        run.run_id,
        ctx.metricsStore.recordEvent({
          id: `bf:${run.run_id}:research:tool:agg:ws1`,
          tsMs: planMtime,
          runId: run.run_id,
          stage: "research",
          category: "tool",
          name: "historical_tools_aggregate",
          role: "planner",
          durationMs: 0,
          success: true,
          count: revJson.toolTraceCount,
          source: "backfill",
          meta: { durationUnavailable: true },
        }),
      );
    }
  } catch {
    // ignore malformed review json
  }
}

/**
 * Idempotently backfills verifiable historical timing & call counts from:
 * 1) Antigravity CLI transcripts (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`)
 *    for exact per-tool counts, per-tool durations, MCP sub-tool names, and pure LLM inference times;
 * 2) `super-agent.db` (`workflow_runs`, `inbox_events`, `outbox_messages`, `user_usage_ledger`)
 *    for non-LLM system ops (`worker_group_setup`, `feishu_doc_publish`), intake commander calls,
 *    and fallback for any run/role without local transcripts.
 *
 * Never includes human idle waiting intervals.
 */
export function backfillHistoricalMetrics(
  mainDbPath: string,
  metricsStore: MetricsStore,
  workspaceRoot: string,
  options: BackfillOptions = {},
): BackfillResult {
  const result: BackfillResult = {
    runsScanned: 0,
    eventsInserted: 0,
    eventsSkipped: 0,
    transcriptsMatched: 0,
    byRun: {},
  };

  if (!mainDbPath || mainDbPath === ":memory:" || !fs.existsSync(mainDbPath)) {
    return result;
  }

  const mainDb = new DatabaseSync(mainDbPath, { readOnly: true });
  try {
    const runs = queryAll<MainRunRow>(
      mainDb,
      `SELECT run_id, kind, status, created_at, updated_at, workspace_dir, thread_a_root_msg_id
       FROM workflow_runs
       ORDER BY created_at ASC`,
    );

    const record = (runId: string, inserted: boolean) => {
      if (inserted) {
        result.eventsInserted += 1;
        result.byRun[runId] = (result.byRun[runId] ?? 0) + 1;
      } else {
        result.eventsSkipped += 1;
      }
    };

    const knownRunIds = new Set(runs.map((r) => r.run_id));
    const brainDir =
      options.agyBrainDir === undefined
        ? path.join(os.homedir(), ".gemini", "antigravity-cli", "brain")
        : options.agyBrainDir;
    const transcriptStats = brainDir
      ? backfillFromAgyTranscripts(brainDir, knownRunIds, metricsStore, record)
      : { transcriptsMatched: 0, coveredRunRoles: new Map<string, Set<string>>() };
    result.transcriptsMatched = transcriptStats.transcriptsMatched;

    const allCommanderLedger = queryAll<MainLedgerRow>(
      mainDb,
      `SELECT id, run_id, agent_role, input_tokens, output_tokens, total_tokens, created_at
       FROM user_usage_ledger
       WHERE agent_role = 'commander'
       ORDER BY created_at ASC`,
    );
    const usedCommanderLedger = new Set<string>();

    for (const run of runs) {
      result.runsScanned += 1;
      const runCtx: RunBackfillContext = {
        mainDb,
        metricsStore,
        workspaceRoot,
        run,
        runCreatedMs: parseIsoMs(run.created_at),
        coveredRoles: transcriptStats.coveredRunRoles.get(run.run_id) ?? new Set<string>(),
        allCommanderLedger,
        usedCommanderLedger,
        record,
      };

      backfillRunIntake(runCtx);

      const outbox = queryAll<MainOutboxRow>(
        mainDb,
        `SELECT id, bot_role, target_type, idempotency_key, payload_json, created_at
         FROM outbox_messages
         WHERE run_id = ?
         ORDER BY created_at ASC`,
        run.run_id,
      );
      const runLedger = queryAll<MainLedgerRow>(
        mainDb,
        `SELECT id, run_id, agent_role, input_tokens, output_tokens, total_tokens, created_at
         FROM user_usage_ledger
         WHERE run_id = ?
         ORDER BY created_at ASC`,
        run.run_id,
      );

      backfillRunWorkerSetup(runCtx, outbox);
      const foundOutboxRounds = backfillRunOutboxTimeline(runCtx, outbox, runLedger);
      if (!foundOutboxRounds) {
        backfillRunWorkspaceFallback(runCtx);
      }
    }
  } finally {
    mainDb.close();
  }

  return result;
}
