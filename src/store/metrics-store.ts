import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queryAll } from "./sqlite-helpers.js";

export type MetricCategory = "llm" | "tool" | "other";
export type MetricStage = "intake" | "research" | "development" | "comment_edit" | "system";
export type MetricSource = "live" | "backfill";

export interface RecordMetricEventInput {
  id?: string;
  tsMs?: number;
  runId?: string | null;
  correlationId?: string | null;
  stage?: MetricStage;
  category: MetricCategory;
  name: string;
  role?: string | null;
  model?: string | null;
  harness?: string | null;
  durationMs: number;
  success: boolean;
  errorCode?: string | null;
  count?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  source?: MetricSource;
  meta?: Record<string, unknown> | null;
}

export interface MetricEventRow {
  id: string;
  ts_ms: number;
  run_id: string | null;
  correlation_id: string | null;
  stage: MetricStage;
  category: MetricCategory;
  name: string;
  role: string | null;
  model: string | null;
  harness: string | null;
  duration_ms: number;
  success: number;
  error_code: string | null;
  count: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  source: MetricSource;
  meta_json: string | null;
}

export interface CategoryMetricSummary {
  count: number;
  successCount: number;
  failCount: number;
  successRate: number | null;
  durationMs: number;
  avgDurationMs: number;
  sharePct: number;
  totalTokens?: number;
}

export interface NamedMetricSummary {
  name: string;
  label: string;
  count: number;
  successCount: number;
  failCount: number;
  successRate: number | null;
  durationMs: number;
  avgDurationMs: number;
  sharePct: number;
  isHistoricalAggregate?: boolean;
  toolsUsed?: string[];
  durationUnavailable?: boolean;
}

export interface LlmBreakdownItem {
  name: string;
  label: string;
  role: string;
  roleLabel: string;
  model: string;
  stage: string;
  count: number;
  successCount: number;
  failCount: number;
  successRate: number | null;
  durationMs: number;
  avgDurationMs: number;
  sharePct: number;
  totalTokens: number;
}

export interface StageMetricSummary {
  stage: string;
  label: string;
  count: number;
  successCount: number;
  failCount: number;
  successRate: number | null;
  durationMs: number;
  sharePct: number;
}

export interface TaskMetricsPreviewDTO {
  totalActiveDurationMs: number;
  totalCalls: number;
  llmCount: number;
  llmDurationMs: number;
  toolCount: number;
  toolDurationMs: number;
  otherCount: number;
  otherDurationMs: number;
  successRate: number | null;
  hasData: boolean;
}

export interface TaskMetricsDetailDTO {
  runId: string;
  totalActiveDurationMs: number;
  totalCalls: number;
  successCount: number;
  failCount: number;
  overallSuccessRate: number | null;
  totalTokens: number;
  hasLiveData: boolean;
  hasBackfillData: boolean;
  excludesHumanWaitTime: true;
  categories: {
    llm: CategoryMetricSummary;
    tool: CategoryMetricSummary;
    other: CategoryMetricSummary;
  };
  toolBreakdown: NamedMetricSummary[];
  llmBreakdown: LlmBreakdownItem[];
  otherBreakdown: NamedMetricSummary[];
  stageBreakdown: StageMetricSummary[];
}

export interface DailyMetricPoint {
  date: string;
  totalActiveDurationMs: number;
  llmDurationMs: number;
  toolDurationMs: number;
  otherDurationMs: number;
  llmCount: number;
  toolCount: number;
  otherCount: number;
}

export interface GlobalMetricsSummaryDTO {
  totalRunsWithMetrics: number;
  totalActiveDurationMs: number;
  totalCalls: number;
  overallSuccessRate: number | null;
  totalTokens: number;
  excludesHumanWaitTime: true;
  categories: {
    llm: CategoryMetricSummary;
    tool: CategoryMetricSummary;
    other: CategoryMetricSummary;
  };
  topTools: NamedMetricSummary[];
  otherBreakdown: NamedMetricSummary[];
  llmByRole: LlmBreakdownItem[];
  stageBreakdown: StageMetricSummary[];
  dailyTrend: DailyMetricPoint[];
}

export const ROLE_DISPLAY_LABELS: Record<string, string> = {
  commander: "SA-先知",
  planner: "SA-方案-导师",
  plan_reviewer: "SA-方案-圣裁",
  spec_writer: "SA-研发-导师",
  developer: "SA-研发-战神",
  dev_reviewer: "SA-研发-圣裁",
};

export const LLM_CALL_LABELS: Record<string, string> = {
  intake_understand: "需求前置理解与分流",
  intake_multimodal: "多模态附件理解/OCR",
  intake_title: "任务标题摘要提炼",
  bound_route: "话题语义路由与答疑",
  contextual_qa: "任务上下文追问答疑",
  research_plan: "方案调研与撰写",
  research_review: "方案硬证据与规范评审",
  dev_spec: "研发工程 Spec 编写",
  dev_spec_review: "研发 Spec 规范评审",
  dev_coding: "代码开发与自测",
  dev_code_review: "Git Diff 代码评审",
  doc_comment_edit: "飞书文档评论改稿",
  doc_chat_edit: "对话整体修改文档",
  commander: "需求前置理解与分流",
  planner: "方案调研与撰写",
  plan_reviewer: "方案硬证据与规范评审",
  spec_writer: "研发工程 Spec 编写",
  developer: "代码开发与自测",
  dev_reviewer: "研发规范与代码评审",
};

export const OTHER_OP_LABELS: Record<string, string> = {
  feishu_doc_publish: "飞书文档发布/更新",
  feishu_doc_fetch: "飞书文档正文拉取",
  feishu_comment_reply: "飞书评论回复",
  worker_group_setup: "创建协作群与派发",
  feishu_message_send: "飞书消息/卡片投递",
  feishu_card_sync: "飞书卡片实时刷新",
  attachment_download: "多模态附件下载",
  git_repo_provision: "Git 仓库克隆/建分支",
  git_diff_collect: "Git Diff 采集",
  self_test_gate: "自测准入门禁校验",
  git_delivery_push: "Git 推送与交付门禁",
  doc_comment_poll: "文档评论同步",
};

export const STAGE_LABELS: Record<string, string> = {
  intake: "需求接入",
  research: "方案调研",
  development: "研发交付",
  comment_edit: "评论改稿",
  system: "系统操作",
};

export const TOOL_DISPLAY_LABELS: Record<string, string> = {
  historical_tools_aggregate: "历史工具调用汇总",
  "mcp:web_search_prime": "mcp:web_search_prime (智谱搜索)",
  "mcp:webReader": "mcp:webReader (智谱读网页)",
};

export function normalizeLlmCallName(label?: string | null, role?: string | null): string {
  const l = (label || "").toLowerCase();
  if (l.startsWith("unified-intake:") || l.startsWith("clarify:")) return "intake_understand";
  if (l.startsWith("multimodal-intake:")) return "intake_multimodal";
  if (l.startsWith("summarize-project-title")) return "intake_title";
  if (l.startsWith("bound-route:")) return "bound_route";
  if (l.startsWith("contextual-qa:")) return "contextual_qa";
  if (l.startsWith("research-review:")) return "research_review";
  if (l.startsWith("research:")) return "research_plan";
  if (l.startsWith("dev-phase1-spec:")) return "dev_spec";
  if (l.startsWith("dev-phase1-review:")) return "dev_spec_review";
  if (l.startsWith("dev-phase2-review:")) return "dev_code_review";
  if (l.startsWith("dev-phase2:")) return "dev_coding";
  if (l.startsWith("comment-edit:")) return "doc_comment_edit";
  if (l.startsWith("chat-doc-edit:")) return "doc_chat_edit";
  switch (role) {
    case "commander":
      return "intake_understand";
    case "planner":
      return "research_plan";
    case "plan_reviewer":
      return "research_review";
    case "spec_writer":
      return "dev_spec";
    case "developer":
      return "dev_coding";
    case "dev_reviewer":
      return "dev_code_review";
    default:
      return role || "llm_call";
  }
}

export function resolveMetricsDbPath(dbPath: string, explicitMetricsPath?: string): string {
  if (explicitMetricsPath && explicitMetricsPath.trim()) {
    return explicitMetricsPath.trim();
  }
  if (dbPath === ":memory:") return ":memory:";
  if (dbPath.endsWith(".db")) {
    return `${dbPath.slice(0, -3)}-metrics.db`;
  }
  return `${dbPath}-metrics.db`;
}

export function inferRunIdFromContext(
  label?: string | null,
  workspaceRoot?: string | null,
): string | null {
  const fromLabel = label?.match(/\b(SA-\d{8}-\d{3,})\b/)?.[1];
  if (fromLabel) return fromLabel;
  const fromWs = workspaceRoot?.match(/\b(SA-\d{8}-\d{3,})\b/)?.[1];
  if (fromWs) return fromWs;
  return null;
}

export function inferStageFromContext(
  label?: string | null,
  role?: string | null,
): MetricStage {
  const l = (label || "").toLowerCase();
  if (l.startsWith("unified-intake:") || l.startsWith("clarify:") || l.startsWith("summarize-project-title") || l.startsWith("multimodal-intake:") || l.startsWith("bound-route:")) {
    return "intake";
  }
  if (l.startsWith("research:") || l.startsWith("research-review:")) {
    return "research";
  }
  if (l.startsWith("dev-") || l.startsWith("development:")) {
    return "development";
  }
  if (l.startsWith("comment-edit:") || l.startsWith("chat-doc-edit:")) {
    return "comment_edit";
  }
  if (role === "planner" || role === "plan_reviewer") return "research";
  if (role === "spec_writer" || role === "developer" || role === "dev_reviewer") return "development";
  if (role === "commander") return "intake";
  return "system";
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function computeRate(successCount: number, totalCount: number): number | null {
  if (totalCount <= 0) return null;
  return round1((successCount / totalCount) * 100);
}

function computeShare(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return round1((part / total) * 100);
}

function makeEmptyCategory(includeTokens = false): CategoryMetricSummary {
  return {
    count: 0,
    successCount: 0,
    failCount: 0,
    successRate: null,
    durationMs: 0,
    avgDurationMs: 0,
    sharePct: 0,
    ...(includeTokens ? { totalTokens: 0 } : {}),
  };
}

interface MetricEventSample {
  count: number;
  ok: number;
  fail: number;
  durationMs: number;
  tokens: number;
  stageKey: string;
}

interface ToolAccEntry {
  count: number;
  successCount: number;
  failCount: number;
  durationMs: number;
  isHistoricalAggregate: boolean;
  toolsUsed: Set<string>;
  durationUnavailable: boolean;
}

interface LlmAccEntry {
  name: string;
  role: string;
  model: string;
  stage: string;
  count: number;
  successCount: number;
  failCount: number;
  durationMs: number;
  totalTokens: number;
}

interface SimpleAccEntry {
  count: number;
  successCount: number;
  failCount: number;
  durationMs: number;
}

function parseMetaJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function accumulateToolEvent(
  toolMap: Map<string, ToolAccEntry>,
  ev: MetricEventRow,
  sample: MetricEventSample,
): void {
  const meta = parseMetaJson(ev.meta_json);
  const entry = toolMap.get(ev.name) ?? {
    count: 0,
    successCount: 0,
    failCount: 0,
    durationMs: 0,
    isHistoricalAggregate: ev.name === "historical_tools_aggregate",
    toolsUsed: new Set<string>(),
    durationUnavailable: false,
  };
  entry.count += sample.count;
  entry.successCount += sample.ok;
  entry.failCount += sample.fail;
  entry.durationMs += sample.durationMs;
  if (meta?.durationUnavailable) entry.durationUnavailable = true;
  if (Array.isArray(meta?.toolsUsed)) {
    for (const t of meta.toolsUsed) {
      if (typeof t === "string" && t.trim()) entry.toolsUsed.add(t.trim());
    }
  }
  toolMap.set(ev.name, entry);
}

function accumulateLlmEvent(
  llmMap: Map<string, LlmAccEntry>,
  ev: MetricEventRow,
  sample: MetricEventSample,
): void {
  const name = ev.name || ev.role || "unknown";
  const role = ev.role || ev.name || "unknown";
  const model = ev.model || "-";
  const key = `${name}::${role}::${model}::${sample.stageKey}`;
  const entry = llmMap.get(key) ?? {
    name,
    role,
    model,
    stage: sample.stageKey,
    count: 0,
    successCount: 0,
    failCount: 0,
    durationMs: 0,
    totalTokens: 0,
  };
  entry.count += sample.count;
  entry.successCount += sample.ok;
  entry.failCount += sample.fail;
  entry.durationMs += sample.durationMs;
  entry.totalTokens += sample.tokens;
  llmMap.set(key, entry);
}

function accumulateSimpleEvent(
  map: Map<string, SimpleAccEntry>,
  key: string,
  sample: MetricEventSample,
): void {
  const entry = map.get(key) ?? { count: 0, successCount: 0, failCount: 0, durationMs: 0 };
  entry.count += sample.count;
  entry.successCount += sample.ok;
  entry.failCount += sample.fail;
  entry.durationMs += sample.durationMs;
  map.set(key, entry);
}

/**
 * Lightweight embedded local time-series store built on Node 24's native `node:sqlite`.
 * Zero extra background daemons, <=4MB page cache cap, WAL mode for concurrent Web reads & Worker writes.
 * Records ONLY active machine execution spans (LLM, Tool, Other); human idle wait time is never recorded.
 */
export class MetricsStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;
  private closed = false;
  private writeVersion = 0;
  private cacheVersion = "";
  private readonly stmtDataVersion: ReturnType<DatabaseSync["prepare"]>;
  private readonly previewsCache = new Map<string, Map<string, TaskMetricsPreviewDTO>>();
  private readonly runMetricsCache = new Map<string, TaskMetricsDetailDTO>();
  private readonly globalSummaryCache = new Map<string, GlobalMetricsSummaryDTO>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA cache_size = -4000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.initSchema();
    this.stmtDataVersion = this.db.prepare("PRAGMA data_version");
  }

  /**
   * Cheap (~10us) cross-process + in-process version token.
   * Changes immediately whenever either this process or the Worker process commits to the DB.
   */
  getVersionKey(): string {
    if (this.closed) return "closed";
    const row = this.stmtDataVersion.get() as { data_version?: number } | undefined;
    return `${row?.data_version ?? 0}:${this.writeVersion}`;
  }

  private syncCacheVersion(): string {
    const v = this.getVersionKey();
    if (v !== this.cacheVersion) {
      this.cacheVersion = v;
      this.previewsCache.clear();
      this.runMetricsCache.clear();
      this.globalSummaryCache.clear();
    }
    return v;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metric_events (
        id TEXT PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        run_id TEXT,
        correlation_id TEXT,
        stage TEXT NOT NULL DEFAULT 'system',
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT,
        model TEXT,
        harness TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        success INTEGER NOT NULL DEFAULT 1,
        error_code TEXT,
        count INTEGER NOT NULL DEFAULT 1,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'live',
        meta_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_metric_ts_cat
        ON metric_events(ts_ms DESC, category, name);
      CREATE INDEX IF NOT EXISTS idx_metric_run_cat
        ON metric_events(run_id, stage, category, name);
      CREATE INDEX IF NOT EXISTS idx_metric_corr
        ON metric_events(correlation_id);
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.previewsCache.clear();
    this.runMetricsCache.clear();
    this.globalSummaryCache.clear();
    this.db.close();
  }

  recordEvent(input: RecordMetricEventInput): boolean {
    if (this.closed) return false;
    const id = input.id || `me_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const tsMs =
      typeof input.tsMs === "number" && Number.isFinite(input.tsMs)
        ? Math.floor(input.tsMs)
        : Date.now();
    const durationMs = Math.max(0, Math.round(Number(input.durationMs) || 0));
    const count = Math.max(1, Math.floor(Number(input.count ?? 1) || 1));
    const successInt = input.success ? 1 : 0;
    const inputTokens = Math.max(0, Math.floor(Number(input.inputTokens ?? 0) || 0));
    const outputTokens = Math.max(0, Math.floor(Number(input.outputTokens ?? 0) || 0));
    const totalTokens = Math.max(
      inputTokens + outputTokens,
      Math.floor(Number(input.totalTokens ?? 0) || 0),
    );
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;

    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO metric_events (
          id, ts_ms, run_id, correlation_id, stage, category, name,
          role, model, harness, duration_ms, success, error_code,
          count, input_tokens, output_tokens, total_tokens, source, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tsMs,
        input.runId ?? null,
        input.correlationId ?? null,
        input.stage ?? "system",
        input.category,
        input.name,
        input.role ?? null,
        input.model ?? null,
        input.harness ?? null,
        durationMs,
        successInt,
        input.errorCode ? input.errorCode.slice(0, 240) : null,
        count,
        inputTokens,
        outputTokens,
        totalTokens,
        input.source ?? "live",
        metaJson,
      );
    const inserted = Number(res.changes) > 0;
    if (inserted) this.writeVersion += 1;
    return inserted;
  }

  bindCorrelationToRunId(correlationId: string, runId: string): number {
    if (this.closed || !correlationId || !runId) return 0;
    const res = this.db
      .prepare(
        `UPDATE metric_events
         SET run_id = ?
         WHERE correlation_id = ? AND (run_id IS NULL OR run_id = '')`,
      )
      .run(runId, correlationId);
    const changed = Number(res.changes);
    if (changed > 0) this.writeVersion += 1;
    return changed;
  }

  clearBackfillEvents(): number {
    if (this.closed) return 0;
    const res = this.db
      .prepare("DELETE FROM metric_events WHERE source = 'backfill'")
      .run();
    const changed = Number(res.changes);
    if (changed > 0) this.writeVersion += 1;
    return changed;
  }

  listRunEvents(runId: string): MetricEventRow[] {
    if (this.closed) return [];
    return queryAll<MetricEventRow>(
      this.db,
      "SELECT * FROM metric_events WHERE run_id = ? ORDER BY ts_ms ASC",
      runId,
    );
  }

  getRunPreviews(runIds?: string[]): Map<string, TaskMetricsPreviewDTO> {
    if (this.closed) return new Map();
    this.syncCacheVersion();
    const cacheKey = runIds && runIds.length > 0 ? [...runIds].sort().join(",") : "*";
    const cached = this.previewsCache.get(cacheKey);
    if (cached) return cached;

    const map = new Map<string, TaskMetricsPreviewDTO>();
    let sql = `
      SELECT
        run_id,
        category,
        SUM(count) AS total_count,
        SUM(CASE WHEN success = 1 THEN count ELSE 0 END) AS ok_count,
        SUM(duration_ms) AS total_duration_ms
      FROM metric_events
      WHERE run_id IS NOT NULL AND run_id != ''
    `;
    const params: string[] = [];
    if (runIds && runIds.length > 0) {
      const placeholders = runIds.map(() => "?").join(",");
      sql += ` AND run_id IN (${placeholders})`;
      params.push(...runIds);
    }
    sql += " GROUP BY run_id, category";

    const rows = this.db.prepare(sql).all(...params) as Array<{
      run_id: string;
      category: MetricCategory;
      total_count: number;
      ok_count: number;
      total_duration_ms: number;
    }>;

    const okByRun = new Map<string, { ok: number; total: number }>();

    for (const r of rows) {
      let dto = map.get(r.run_id);
      if (!dto) {
        dto = {
          totalActiveDurationMs: 0,
          totalCalls: 0,
          llmCount: 0,
          llmDurationMs: 0,
          toolCount: 0,
          toolDurationMs: 0,
          otherCount: 0,
          otherDurationMs: 0,
          successRate: null,
          hasData: true,
        };
        map.set(r.run_id, dto);
      }
      const c = Number(r.total_count || 0);
      const ok = Number(r.ok_count || 0);
      const d = Number(r.total_duration_ms || 0);
      dto.totalActiveDurationMs += d;
      dto.totalCalls += c;
      if (r.category === "llm") {
        dto.llmCount += c;
        dto.llmDurationMs += d;
      } else if (r.category === "tool") {
        dto.toolCount += c;
        dto.toolDurationMs += d;
      } else {
        dto.otherCount += c;
        dto.otherDurationMs += d;
      }
      const acc = okByRun.get(r.run_id) ?? { ok: 0, total: 0 };
      acc.ok += ok;
      acc.total += c;
      okByRun.set(r.run_id, acc);
    }

    for (const [runId, dto] of map.entries()) {
      const acc = okByRun.get(runId);
      if (acc) {
        dto.successRate = computeRate(acc.ok, acc.total);
      }
    }

    if (this.previewsCache.size >= 64) this.previewsCache.clear();
    this.previewsCache.set(cacheKey, map);
    return map;
  }

  getRunMetrics(runId: string): TaskMetricsDetailDTO {
    this.syncCacheVersion();
    const cached = this.runMetricsCache.get(runId);
    if (cached) return cached;

    const events = this.listRunEvents(runId);
    const agg = this.aggregateEvents(events);
    const result: TaskMetricsDetailDTO = {
      runId,
      totalActiveDurationMs: agg.totalActiveDurationMs,
      totalCalls: agg.totalCalls,
      successCount: agg.successCount,
      failCount: agg.failCount,
      overallSuccessRate: agg.overallSuccessRate,
      totalTokens: agg.totalTokens,
      hasLiveData: agg.hasLiveData,
      hasBackfillData: agg.hasBackfillData,
      excludesHumanWaitTime: true,
      categories: agg.categories,
      toolBreakdown: agg.toolBreakdown,
      llmBreakdown: agg.llmBreakdown,
      otherBreakdown: agg.otherBreakdown,
      stageBreakdown: agg.stageBreakdown,
    };
    if (this.runMetricsCache.size >= 256) this.runMetricsCache.clear();
    this.runMetricsCache.set(runId, result);
    return result;
  }

  /**
   * Batch-fetches detailed metrics for multiple runIds in a single SQL query (for SSR bootstrap).
   */
  getRunMetricsBatch(runIds: string[]): Record<string, TaskMetricsDetailDTO> {
    const out: Record<string, TaskMetricsDetailDTO> = {};
    if (this.closed || runIds.length === 0) return out;
    this.syncCacheVersion();

    const missing: string[] = [];
    for (const rid of runIds) {
      const cached = this.runMetricsCache.get(rid);
      if (cached) {
        out[rid] = cached;
      } else {
        missing.push(rid);
      }
    }
    if (missing.length === 0) return out;

    const placeholders = missing.map(() => "?").join(",");
    const rows = queryAll<MetricEventRow>(
      this.db,
      `SELECT ts_ms, run_id, stage, category, name, role, model, duration_ms, success, count, total_tokens, source, meta_json
       FROM metric_events
       WHERE run_id IN (${placeholders})`,
      ...missing,
    );

    const byRun = new Map<string, MetricEventRow[]>();
    for (const r of rows) {
      if (!r.run_id) continue;
      let list = byRun.get(r.run_id);
      if (!list) {
        list = [];
        byRun.set(r.run_id, list);
      }
      list.push(r);
    }

    if (this.runMetricsCache.size + missing.length > 256) {
      this.runMetricsCache.clear();
    }
    for (const rid of missing) {
      const agg = this.aggregateEvents(byRun.get(rid) ?? []);
      const detail: TaskMetricsDetailDTO = {
        runId: rid,
        totalActiveDurationMs: agg.totalActiveDurationMs,
        totalCalls: agg.totalCalls,
        successCount: agg.successCount,
        failCount: agg.failCount,
        overallSuccessRate: agg.overallSuccessRate,
        totalTokens: agg.totalTokens,
        hasLiveData: agg.hasLiveData,
        hasBackfillData: agg.hasBackfillData,
        excludesHumanWaitTime: true,
        categories: agg.categories,
        toolBreakdown: agg.toolBreakdown,
        llmBreakdown: agg.llmBreakdown,
        otherBreakdown: agg.otherBreakdown,
        stageBreakdown: agg.stageBreakdown,
      };
      this.runMetricsCache.set(rid, detail);
      out[rid] = detail;
    }
    return out;
  }

  getGlobalMetricsSummary(filter?: {
    runIds?: string[];
    sinceMs?: number;
    untilMs?: number;
    stage?: string;
  }): GlobalMetricsSummaryDTO {
    if (this.closed) {
      return {
        totalRunsWithMetrics: 0,
        totalActiveDurationMs: 0,
        totalCalls: 0,
        overallSuccessRate: null,
        totalTokens: 0,
        excludesHumanWaitTime: true,
        categories: {
          llm: makeEmptyCategory(true),
          tool: makeEmptyCategory(false),
          other: makeEmptyCategory(false),
        },
        topTools: [],
        otherBreakdown: [],
        llmByRole: [],
        stageBreakdown: [],
        dailyTrend: [],
      };
    }

    this.syncCacheVersion();
    const cacheKey = JSON.stringify({
      r: filter?.runIds ? [...filter.runIds].sort() : null,
      s: filter?.sinceMs ?? null,
      u: filter?.untilMs ?? null,
      st: filter?.stage ?? null,
    });
    const cachedSummary = this.globalSummaryCache.get(cacheKey);
    if (cachedSummary) return cachedSummary;

    const where: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.runIds) {
      if (filter.runIds.length === 0) {
        return {
          totalRunsWithMetrics: 0,
          totalActiveDurationMs: 0,
          totalCalls: 0,
          overallSuccessRate: null,
          totalTokens: 0,
          excludesHumanWaitTime: true,
          categories: {
            llm: makeEmptyCategory(true),
            tool: makeEmptyCategory(false),
            other: makeEmptyCategory(false),
          },
          topTools: [],
          otherBreakdown: [],
          llmByRole: [],
          stageBreakdown: [],
          dailyTrend: [],
        };
      }
      where.push(`run_id IN (${filter.runIds.map(() => "?").join(",")})`);
      params.push(...filter.runIds);
    }
    if (typeof filter?.sinceMs === "number") {
      where.push("ts_ms >= ?");
      params.push(filter.sinceMs);
    }
    if (typeof filter?.untilMs === "number") {
      where.push("ts_ms <= ?");
      params.push(filter.untilMs);
    }
    if (filter?.stage) {
      where.push("stage = ?");
      params.push(filter.stage);
    }

    const sql =
      "SELECT ts_ms, run_id, stage, category, name, role, model, duration_ms, success, count, total_tokens, source, meta_json FROM metric_events" +
      (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "");

    const events = queryAll<MetricEventRow>(this.db, sql, ...params);
    const agg = this.aggregateEvents(events);
    const runSet = new Set<string>();
    const dailyMap = new Map<string, DailyMetricPoint>();

    for (const ev of events) {
      if (ev.run_id) runSet.add(ev.run_id);
      const dt = new Date(ev.ts_ms);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateKey = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
      let dp = dailyMap.get(dateKey);
      if (!dp) {
        dp = {
          date: dateKey,
          totalActiveDurationMs: 0,
          llmDurationMs: 0,
          toolDurationMs: 0,
          otherDurationMs: 0,
          llmCount: 0,
          toolCount: 0,
          otherCount: 0,
        };
        dailyMap.set(dateKey, dp);
      }
      const c = Math.max(1, Number(ev.count || 1));
      const d = Math.max(0, Number(ev.duration_ms || 0));
      dp.totalActiveDurationMs += d;
      if (ev.category === "llm") {
        dp.llmDurationMs += d;
        dp.llmCount += c;
      } else if (ev.category === "tool") {
        dp.toolDurationMs += d;
        dp.toolCount += c;
      } else {
        dp.otherDurationMs += d;
        dp.otherCount += c;
      }
    }

    const result: GlobalMetricsSummaryDTO = {
      totalRunsWithMetrics: runSet.size,
      totalActiveDurationMs: agg.totalActiveDurationMs,
      totalCalls: agg.totalCalls,
      overallSuccessRate: agg.overallSuccessRate,
      totalTokens: agg.totalTokens,
      excludesHumanWaitTime: true,
      categories: agg.categories,
      topTools: agg.toolBreakdown.slice(0, 16),
      otherBreakdown: agg.otherBreakdown,
      llmByRole: agg.llmBreakdown,
      stageBreakdown: agg.stageBreakdown,
      dailyTrend: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    };
    if (this.globalSummaryCache.size >= 64) this.globalSummaryCache.clear();
    this.globalSummaryCache.set(cacheKey, result);
    return result;
  }

  private aggregateEvents(events: MetricEventRow[]) {
    const categories = {
      llm: makeEmptyCategory(true),
      tool: makeEmptyCategory(false),
      other: makeEmptyCategory(false),
    };

    let totalActiveDurationMs = 0;
    let totalCalls = 0;
    let successCount = 0;
    let failCount = 0;
    let totalTokens = 0;
    let hasLiveData = false;
    let hasBackfillData = false;

    const toolMap = new Map<string, ToolAccEntry>();
    const otherMap = new Map<string, SimpleAccEntry>();
    const llmMap = new Map<string, LlmAccEntry>();
    const stageMap = new Map<string, SimpleAccEntry>();

    for (const ev of events) {
      const c = Math.max(1, Number(ev.count || 1));
      const d = Math.max(0, Number(ev.duration_ms || 0));
      const ok = ev.success === 1 ? c : 0;
      const fail = ev.success === 1 ? 0 : c;
      const tok = Math.max(0, Number(ev.total_tokens || 0));
      const sample: MetricEventSample = {
        count: c,
        ok,
        fail,
        durationMs: d,
        tokens: tok,
        stageKey: ev.stage || "system",
      };

      if (ev.source === "backfill") hasBackfillData = true;
      else hasLiveData = true;

      totalActiveDurationMs += d;
      totalCalls += c;
      successCount += ok;
      failCount += fail;
      totalTokens += tok;

      const catKey: MetricCategory =
        ev.category === "llm" || ev.category === "tool" ? ev.category : "other";
      const cat = categories[catKey];
      cat.count += c;
      cat.successCount += ok;
      cat.failCount += fail;
      cat.durationMs += d;
      if (catKey === "llm") {
        cat.totalTokens = (cat.totalTokens ?? 0) + tok;
      }

      accumulateSimpleEvent(stageMap, sample.stageKey, sample);

      if (catKey === "tool") {
        accumulateToolEvent(toolMap, ev, sample);
      } else if (catKey === "llm") {
        accumulateLlmEvent(llmMap, ev, sample);
      } else {
        accumulateSimpleEvent(otherMap, ev.name, sample);
      }
    }

    for (const k of ["llm", "tool", "other"] as const) {
      const c = categories[k];
      c.successRate = computeRate(c.successCount, c.count);
      c.avgDurationMs = c.count > 0 ? Math.round(c.durationMs / c.count) : 0;
      c.sharePct = computeShare(c.durationMs, totalActiveDurationMs);
    }

    const toolBreakdown: NamedMetricSummary[] = Array.from(toolMap.entries())
      .map(([name, v]) => ({
        name,
        label: TOOL_DISPLAY_LABELS[name] || name,
        count: v.count,
        successCount: v.successCount,
        failCount: v.failCount,
        successRate: computeRate(v.successCount, v.count),
        durationMs: v.durationMs,
        avgDurationMs: v.count > 0 ? Math.round(v.durationMs / v.count) : 0,
        sharePct:
          categories.tool.durationMs > 0
            ? computeShare(v.durationMs, categories.tool.durationMs)
            : computeShare(v.count, categories.tool.count),
        ...(v.isHistoricalAggregate ? { isHistoricalAggregate: true } : {}),
        ...(v.toolsUsed.size > 0 ? { toolsUsed: Array.from(v.toolsUsed) } : {}),
        ...(v.durationUnavailable && v.durationMs === 0 ? { durationUnavailable: true } : {}),
      }))
      .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count);

    const llmBreakdown: LlmBreakdownItem[] = Array.from(llmMap.values())
      .map((v) => ({
        name: v.name,
        label: LLM_CALL_LABELS[v.name] || v.name,
        role: v.role,
        roleLabel: ROLE_DISPLAY_LABELS[v.role] || v.role,
        model: v.model,
        stage: v.stage,
        count: v.count,
        successCount: v.successCount,
        failCount: v.failCount,
        successRate: computeRate(v.successCount, v.count),
        durationMs: v.durationMs,
        avgDurationMs: v.count > 0 ? Math.round(v.durationMs / v.count) : 0,
        sharePct: computeShare(v.durationMs, categories.llm.durationMs),
        totalTokens: v.totalTokens,
      }))
      .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count);

    const otherBreakdown: NamedMetricSummary[] = Array.from(otherMap.entries())
      .map(([name, v]) => ({
        name,
        label: OTHER_OP_LABELS[name] || name,
        count: v.count,
        successCount: v.successCount,
        failCount: v.failCount,
        successRate: computeRate(v.successCount, v.count),
        durationMs: v.durationMs,
        avgDurationMs: v.count > 0 ? Math.round(v.durationMs / v.count) : 0,
        sharePct: computeShare(v.durationMs, categories.other.durationMs),
      }))
      .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count);

    const stageBreakdown: StageMetricSummary[] = Array.from(stageMap.entries())
      .map(([stage, v]) => ({
        stage,
        label: STAGE_LABELS[stage] || stage,
        count: v.count,
        successCount: v.successCount,
        failCount: v.failCount,
        successRate: computeRate(v.successCount, v.count),
        durationMs: v.durationMs,
        sharePct: computeShare(v.durationMs, totalActiveDurationMs),
      }))
      .sort((a, b) => b.durationMs - a.durationMs);

    return {
      totalActiveDurationMs,
      totalCalls,
      successCount,
      failCount,
      overallSuccessRate: computeRate(successCount, totalCalls),
      totalTokens,
      hasLiveData,
      hasBackfillData,
      categories,
      toolBreakdown,
      llmBreakdown,
      otherBreakdown,
      stageBreakdown,
    };
  }
}

/**
 * Measures an asynchronous non-LLM / non-tool system operation and records it under category='other'.
 */
export async function measureOtherOperation<T>(
  metricsStore: MetricsStore | undefined,
  opts: {
    name: string;
    runId?: string | null;
    correlationId?: string | null;
    stage?: MetricStage;
    role?: string | null;
    meta?: Record<string, unknown> | null;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (!metricsStore) return fn();
  const t0 = Date.now();
  try {
    const out = await fn();
    try {
      metricsStore.recordEvent({
        tsMs: Date.now(),
        runId: opts.runId ?? null,
        correlationId: opts.correlationId ?? null,
        stage: opts.stage ?? "system",
        category: "other",
        name: opts.name,
        role: opts.role ?? null,
        durationMs: Date.now() - t0,
        success: true,
        source: "live",
        meta: opts.meta ?? null,
      });
    } catch {
      // telemetry must never break workflow execution
    }
    return out;
  } catch (err) {
    try {
      metricsStore.recordEvent({
        tsMs: Date.now(),
        runId: opts.runId ?? null,
        correlationId: opts.correlationId ?? null,
        stage: opts.stage ?? "system",
        category: "other",
        name: opts.name,
        role: opts.role ?? null,
        durationMs: Date.now() - t0,
        success: false,
        errorCode: err instanceof Error ? err.message : String(err),
        source: "live",
        meta: opts.meta ?? null,
      });
    } catch {
      // ignore telemetry write failure
    }
    throw err;
  }
}
