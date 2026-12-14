import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MetricStage, MetricsStore } from "./metrics-store.js";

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

    let rawText: string;
    try {
      rawText = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const rawLines = rawText.trim().split("\n");
    if (rawLines.length === 0) continue;

    let firstStep: TranscriptLine;
    try {
      firstStep = JSON.parse(rawLines[0] || "{}") as TranscriptLine;
    } catch {
      continue;
    }

    const classified = classifyTranscriptPrompt(String(firstStep.content || ""));
    if (!classified || !knownRunIds.has(classified.runId)) continue;

    const steps: TranscriptLine[] = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      try {
        steps.push(JSON.parse(line) as TranscriptLine);
      } catch {
        // ignore malformed line
      }
    }
    if (steps.length < 2) continue;

    transcriptsMatched += 1;
    const roleSet = coveredRunRoles.get(classified.runId) ?? new Set<string>();
    roleSet.add(classified.role);
    coveredRunRoles.set(classified.runId, roleSet);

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

      if (step.type === "PLANNER_RESPONSE") {
        llmTurns += 1;
        if (step.model) resolvedModel = step.model;
        totalInputTokens += Math.max(0, Number(step.input_tokens || 0));
        totalOutputTokens += Math.max(0, Number(step.output_tokens || 0));

        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        if (calls.length > 0) {
          let batchStartMin = Infinity;
          let batchEndMax = 0;
          for (let j = 0; j < calls.length; j += 1) {
            const call = calls[j];
            if (!call) continue;
            const resultStep = steps[i + 1 + j];
            const toolName = normalizeTranscriptToolName(call);
            let toolDur = 0;
            let toolOk = true;
            let toolTs = stepTs ?? sessionStartMs;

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
                if (bounds.endMs > sessionEndMs) sessionEndMs = bounds.endMs;
              }
              toolOk =
                resultStep.status !== "ERROR" &&
                (resultStep.exit_code === undefined || resultStep.exit_code === 0);
            }

            onRecorded(
              classified.runId,
              metricsStore.recordEvent({
                id: `bf:tr:${convId}:tool:${i}:${j}`,
                tsMs: toolTs,
                runId: classified.runId,
                stage: classified.stage,
                category: "tool",
                name: toolName,
                role: classified.role,
                harness: "agy_cli",
                durationMs: toolDur,
                success: toolOk,
                source: "backfill",
              }),
            );
          }
          if (batchEndMax > batchStartMin && Number.isFinite(batchStartMin)) {
            totalParallelToolWallMs += batchEndMax - batchStartMin;
          }
        }
      }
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
  }

  return { transcriptsMatched, coveredRunRoles };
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
    const runs = mainDb
      .prepare(
        `SELECT run_id, kind, status, created_at, updated_at, workspace_dir, thread_a_root_msg_id
         FROM workflow_runs
         ORDER BY created_at ASC`,
      )
      .all() as unknown as MainRunRow[];

    const record = (runId: string, inserted: boolean) => {
      if (inserted) {
        result.eventsInserted += 1;
        result.byRun[runId] = (result.byRun[runId] ?? 0) + 1;
      } else {
        result.eventsSkipped += 1;
      }
    };

    // Pass 1: Exact per-tool & per-LLM-subcall backfill from Antigravity CLI transcripts
    const knownRunIds = new Set(runs.map((r) => r.run_id));
    const brainDir =
      options.agyBrainDir === undefined
        ? path.join(os.homedir(), ".gemini", "antigravity-cli", "brain")
        : options.agyBrainDir;
    const transcriptStats = brainDir
      ? backfillFromAgyTranscripts(brainDir, knownRunIds, metricsStore, record)
      : { transcriptsMatched: 0, coveredRunRoles: new Map<string, Set<string>>() };
    result.transcriptsMatched = transcriptStats.transcriptsMatched;

    const allCommanderLedger = mainDb
      .prepare(
        `SELECT id, run_id, agent_role, input_tokens, output_tokens, total_tokens, created_at
         FROM user_usage_ledger
         WHERE agent_role = 'commander'
         ORDER BY created_at ASC`,
      )
      .all() as unknown as MainLedgerRow[];
    const usedCommanderLedger = new Set<string>();

    // Pass 2: System ops (`worker_group_setup`, `feishu_doc_publish`), intake commander calls,
    // and fallback for any run/role not already covered by transcripts.
    for (const run of runs) {
      result.runsScanned += 1;
      const runCreatedMs = parseIsoMs(run.created_at);
      const coveredRoles = transcriptStats.coveredRunRoles.get(run.run_id) ?? new Set<string>();

      // 1. Intake commander LLM call (inbox_events -> workflow_runs.created_at)
      if (!coveredRoles.has("commander") && run.thread_a_root_msg_id && runCreatedMs !== null) {
        const inboxRow = mainDb
          .prepare("SELECT created_at FROM inbox_events WHERE message_id = ? LIMIT 1")
          .get(run.thread_a_root_msg_id) as { created_at?: string } | undefined;
        const inboxMs = parseIsoMs(inboxRow?.created_at);
        if (inboxMs !== null) {
          const intakeDur = runCreatedMs - inboxMs;
          if (intakeDur > 0 && intakeDur <= 180_000) {
            const cmdLedger = claimNearestLedgerRow(
              allCommanderLedger,
              usedCommanderLedger,
              "commander",
              runCreatedMs,
              15_000,
            );
            record(
              run.run_id,
              metricsStore.recordEvent({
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
        }
      }

      const outbox = mainDb
        .prepare(
          `SELECT id, bot_role, target_type, idempotency_key, payload_json, created_at
           FROM outbox_messages
           WHERE run_id = ?
           ORDER BY created_at ASC`,
        )
        .all(run.run_id) as unknown as MainOutboxRow[];

      const runLedger = mainDb
        .prepare(
          `SELECT id, run_id, agent_role, input_tokens, output_tokens, total_tokens, created_at
           FROM user_usage_ledger
           WHERE run_id = ?
           ORDER BY created_at ASC`,
        )
        .all(run.run_id) as unknown as MainLedgerRow[];
      const usedRunLedger = new Set<string>();

      // 2. Worker group setup (`other: worker_group_setup`)
      const firstDispatch = outbox.find((o) =>
        o.idempotency_key.startsWith("dispatch_card:"),
      );
      if (firstDispatch && runCreatedMs !== null) {
        const dispatchMs = parseIsoMs(firstDispatch.created_at);
        if (dispatchMs !== null) {
          const setupDur = dispatchMs - runCreatedMs;
          if (setupDur > 0 && setupDur <= 120_000) {
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:other:worker_group_setup:0`,
                tsMs: dispatchMs,
                runId: run.run_id,
                stage: run.kind === "development" ? "development" : "research",
                category: "other",
                name: "worker_group_setup",
                role: "commander",
                durationMs: setupDur,
                success: true,
                source: "backfill",
              }),
            );
          }
        }
      }

      // 3. Reconstruct `feishu_doc_publish` + fallback LLM/tool rows for uncovered roles
      let activePlannerStartMs: number | null = null;
      let activeReviewerStartMs: number | null = null;
      let lastReviewDoneMs: number | null = null;
      let plannerIdx = 0;
      let reviewerIdx = 0;
      let publishIdx = 0;
      let foundAnyOutboxRound = false;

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
          activePlannerStartMs = ts;
          activeReviewerStartMs = null;
          continue;
        }

        if (row.bot_role === "planner" && /(?:方案已提交|方案已经提交)/.test(text)) {
          foundAnyOutboxRound = true;
          plannerIdx += 1;
          if (!coveredRoles.has("planner")) {
            const dur =
              activePlannerStartMs !== null &&
              ts > activePlannerStartMs &&
              ts - activePlannerStartMs <= 3_600_000
                ? ts - activePlannerStartMs
                : 0;
            const ledger = claimNearestLedgerRow(runLedger, usedRunLedger, "planner", ts, 20_000);
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:llm:planner:${plannerIdx}`,
                tsMs: ts,
                runId: run.run_id,
                stage: "research",
                category: "llm",
                name: "research_plan",
                role: "planner",
                model: "gemini-4-neon-high",
                harness: "agy_cli",
                durationMs: dur,
                success: true,
                inputTokens: ledger?.input_tokens ?? 0,
                outputTokens: ledger?.output_tokens ?? 0,
                totalTokens: ledger?.total_tokens ?? 0,
                source: "backfill",
              }),
            );

            const toolInfo = parseToolSummaryFromPlannerMsg(text);
            if (toolInfo && toolInfo.count > 0) {
              record(
                run.run_id,
                metricsStore.recordEvent({
                  id: `bf:${run.run_id}:research:tool:agg:${plannerIdx}`,
                  tsMs: ts,
                  runId: run.run_id,
                  stage: "research",
                  category: "tool",
                  name: "historical_tools_aggregate",
                  role: "planner",
                  durationMs: 0,
                  success: true,
                  count: toolInfo.count,
                  source: "backfill",
                  meta: {
                    toolsUsed: toolInfo.toolsUsed,
                    durationUnavailable: true,
                  },
                }),
              );
            }
          }

          activePlannerStartMs = null;
          activeReviewerStartMs = ts;
          continue;
        }

        if (
          row.bot_role === "plan_reviewer" &&
          /(?:评审通过|评审打回|评审结果)/.test(text)
        ) {
          foundAnyOutboxRound = true;
          reviewerIdx += 1;
          if (!coveredRoles.has("plan_reviewer")) {
            const dur =
              activeReviewerStartMs !== null &&
              ts > activeReviewerStartMs &&
              ts - activeReviewerStartMs <= 3_600_000
                ? ts - activeReviewerStartMs
                : 0;
            const ledger = claimNearestLedgerRow(
              runLedger,
              usedRunLedger,
              "plan_reviewer",
              ts,
              20_000,
            );
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:llm:plan_reviewer:${reviewerIdx}`,
                tsMs: ts,
                runId: run.run_id,
                stage: "research",
                category: "llm",
                name: "research_review",
                role: "plan_reviewer",
                model: "gemini-4-carbon-high",
                harness: "agy_cli",
                durationMs: dur,
                success: true,
                inputTokens: ledger?.input_tokens ?? 0,
                outputTokens: ledger?.output_tokens ?? 0,
                totalTokens: ledger?.total_tokens ?? 0,
                source: "backfill",
              }),
            );
          }
          activeReviewerStartMs = null;
          lastReviewDoneMs = ts;
          continue;
        }

        if (
          row.bot_role === "commander" &&
          /❌\s*调研执行失败/.test(text) &&
          !/shutting down/i.test(text)
        ) {
          if (activeReviewerStartMs !== null) {
            reviewerIdx += 1;
            const dur = Math.max(0, Math.min(3_600_000, ts - activeReviewerStartMs));
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:llm:plan_reviewer:fail:${reviewerIdx}`,
                tsMs: ts,
                runId: run.run_id,
                stage: "research",
                category: "llm",
                name: "research_review",
                role: "plan_reviewer",
                model: "gemini-4-carbon-high",
                harness: "agy_cli",
                durationMs: dur,
                success: false,
                errorCode: text.slice(0, 180),
                source: "backfill",
              }),
            );
            activeReviewerStartMs = null;
          } else if (activePlannerStartMs !== null) {
            plannerIdx += 1;
            const dur = Math.max(0, Math.min(3_600_000, ts - activePlannerStartMs));
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:llm:planner:fail:${plannerIdx}`,
                tsMs: ts,
                runId: run.run_id,
                stage: "research",
                category: "llm",
                name: "research_plan",
                role: "planner",
                model: "gemini-4-neon-high",
                harness: "agy_cli",
                durationMs: dur,
                success: false,
                errorCode: text.slice(0, 180),
                source: "backfill",
              }),
            );
            activePlannerStartMs = null;
          }
          continue;
        }

        if (
          lastReviewDoneMs !== null &&
          (row.idempotency_key.startsWith("research_ready_card:") ||
            row.idempotency_key.startsWith("research_ready:"))
        ) {
          const pubDur = ts - lastReviewDoneMs;
          if (pubDur > 0 && pubDur <= 180_000) {
            publishIdx += 1;
            record(
              run.run_id,
              metricsStore.recordEvent({
                id: `bf:${run.run_id}:research:other:feishu_doc_publish:${publishIdx}`,
                tsMs: ts,
                runId: run.run_id,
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
          lastReviewDoneMs = null;
        }
      }

      // 4. Fallback for earliest runs with zero outbox rows & no transcripts
      if (!foundAnyOutboxRound && !coveredRoles.has("planner")) {
        const resDir = path.join(run.workspace_dir || path.join(workspaceRoot, run.run_id), "research");
        const planPath = path.join(resDir, "round-1-plan.md");
        const revPath = path.join(resDir, "round-1-review.json");
        if (fs.existsSync(planPath) && runCreatedMs !== null) {
          const planMtime = Math.floor(fs.statSync(planPath).mtimeMs);
          const planDur =
            planMtime > runCreatedMs && planMtime - runCreatedMs <= 3_600_000
              ? planMtime - runCreatedMs
              : 0;
          record(
            run.run_id,
            metricsStore.recordEvent({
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
          if (fs.existsSync(revPath) && !coveredRoles.has("plan_reviewer")) {
            const revMtime = Math.floor(fs.statSync(revPath).mtimeMs);
            const revDur =
              revMtime > planMtime && revMtime - planMtime <= 3_600_000
                ? revMtime - planMtime
                : 0;
            record(
              run.run_id,
              metricsStore.recordEvent({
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
                record(
                  run.run_id,
                  metricsStore.recordEvent({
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
        }
      }
    }
  } finally {
    mainDb.close();
  }

  return result;
}
