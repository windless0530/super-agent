import type { TaskMetricsPreviewDTO } from "../store/metrics-store.js";
import type { StageDecisionKind, UserRow, WorkflowRunRow } from "../store/sqlite-store.js";

export const FALLBACK_BANNER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 580 120" width="580" height="120">
  <rect width="580" height="120" fill="#ffffff"/>
  <rect x="0" y="24" width="72" height="72" fill="#0078d4"/>
  <rect x="18" y="42" width="36" height="36" fill="#ffffff"/>
  <text x="92" y="66" font-family="&quot;Segoe UI&quot;,-apple-system,BlinkMacSystemFont,&quot;PingFang SC&quot;,&quot;Hiragino Sans GB&quot;,&quot;Microsoft YaHei&quot;,sans-serif" font-size="38" font-weight="700" fill="#141937">Super <tspan fill="#0078d4">Agent</tspan></text>
  <text x="94" y="92" font-family="&quot;Cascadia Mono&quot;,Consolas,ui-monospace,SFMono-Regular,Menlo,monospace" font-size="13" letter-spacing="3" fill="#52607a">MULTI-AGENT WORKFLOW</text>
</svg>`;

export const FALLBACK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="#0078d4"/>
  <rect x="16" y="16" width="32" height="32" fill="#ffffff"/>
  <rect x="26" y="26" width="12" height="12" fill="#141937"/>
</svg>`;

export interface PipelineStepDTO {
  index: number;
  label: string;
  state: "pending" | "active" | "waiting" | "done" | "failed";
}

export interface ProjectActionDTO {
  decision: StageDecisionKind;
  label: string;
  tone: "primary" | "warn" | "danger" | "neutral";
  needsInput?: "feedback" | "repo";
  confirmText?: string;
}

export interface DashboardSummaryDTO {
  total: number;
  delivered: number;
  pendingAcceptance: number;
  active: number;
  failed: number;
  archived: number;
  breakdown: {
    waitingClarify: number;
    researching: number;
    researchPending: number;
    researchDone: number;
    researchFailed: number;
    developing: number;
    devPending: number;
    devDone: number;
    devFailed: number;
  };
}

export interface DashboardRequesterDTO {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  role: string;
  isExternal: boolean;
}

export interface DashboardProjectDTO {
  runId: string;
  projectName: string;
  kind: string;
  status: string;
  phase: string;
  startDate: string;
  startTime: string;
  previewUrl: string | null;
  researchDocUrl: string | null;
  specDocUrl: string | null;
  acceptanceDocUrl: string | null;
  hasThreadA: boolean;
  hasWorkerGroup: boolean;
  branchName: string | null;
  requester: DashboardRequesterDTO | null;
  progressNodes: PipelineStepDTO[];
  actions: ProjectActionDTO[];
  canAccept: boolean;
  metricsPreview: TaskMetricsPreviewDTO | null;
}

export function computeDashboardSummary(allRuns: WorkflowRunRow[]): DashboardSummaryDTO {
  const b = {
    waitingClarify: 0,
    researching: 0,
    researchPending: 0,
    researchDone: 0,
    researchFailed: 0,
    developing: 0,
    devPending: 0,
    devDone: 0,
    devFailed: 0,
  };

  for (const r of allRuns) {
    switch (r.status) {
      case "等待澄清":
        b.waitingClarify += 1;
        break;
      case "调研中":
        b.researching += 1;
        break;
      case "调研待验收":
        b.researchPending += 1;
        break;
      case "调研成功":
        b.researchDone += 1;
        break;
      case "调研失败":
        b.researchFailed += 1;
        break;
      case "研发中":
        b.developing += 1;
        break;
      case "研发待验收":
        b.devPending += 1;
        break;
      case "研发成功":
        b.devDone += 1;
        break;
      case "研发失败":
        b.devFailed += 1;
        break;
    }
  }

  const delivered = b.researchDone + b.devDone;
  const pendingAcceptance = b.researchPending + b.devPending;
  const active = b.waitingClarify + b.researching + b.developing;
  const failed = b.researchFailed + b.devFailed;
  const archived = delivered + failed;

  return {
    total: allRuns.length,
    delivered,
    pendingAcceptance,
    active,
    failed,
    archived,
    breakdown: b,
  };
}

export function computePipelineNodes(status: string, phase?: string): PipelineStepDTO[] {
  const awaitingRework = Boolean(phase && phase.endsWith("_awaiting_rework_input"));
  switch (status) {
    case "等待澄清":
      return [
        { index: 1, label: "等待澄清", state: "waiting" },
        { index: 2, label: "待调研验收", state: "pending" },
        { index: 3, label: "待研发", state: "pending" },
        { index: 4, label: "待研发验收", state: "pending" },
      ];
    case "调研中":
      return [
        { index: 1, label: "调研中", state: "active" },
        { index: 2, label: "待调研验收", state: "pending" },
        { index: 3, label: "待研发", state: "pending" },
        { index: 4, label: "待研发验收", state: "pending" },
      ];
    case "调研待验收":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: awaitingRework ? "待回复返工意见" : "待验收", state: "waiting" },
        { index: 3, label: "待研发", state: "pending" },
        { index: 4, label: "待研发验收", state: "pending" },
      ];
    case "调研成功":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: "调研通过", state: "done" },
        { index: 3, label: "待研发", state: "pending" },
        { index: 4, label: "待研发验收", state: "pending" },
      ];
    case "调研失败":
      return [
        { index: 1, label: "调研异常", state: "failed" },
        { index: 2, label: "调研未通过", state: "failed" },
        { index: 3, label: "未研发", state: "pending" },
        { index: 4, label: "未验收", state: "pending" },
      ];
    case "研发中":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: "调研通过", state: "done" },
        { index: 3, label: "研发中", state: "active" },
        { index: 4, label: "待研发验收", state: "pending" },
      ];
    case "研发待验收":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: "调研通过", state: "done" },
        { index: 3, label: "已完成研发", state: "done" },
        { index: 4, label: awaitingRework ? "待回复返工意见" : "待验收", state: "waiting" },
      ];
    case "研发成功":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: "调研通过", state: "done" },
        { index: 3, label: "已完成研发", state: "done" },
        { index: 4, label: "研发通过", state: "done" },
      ];
    case "研发失败":
      return [
        { index: 1, label: "已完成调研", state: "done" },
        { index: 2, label: "调研通过", state: "done" },
        { index: 3, label: "研发异常", state: "failed" },
        { index: 4, label: "研发未通过", state: "failed" },
      ];
    default:
      return [
        { index: 1, label: "调研", state: "pending" },
        { index: 2, label: "调研通过", state: "pending" },
        { index: 3, label: "研发", state: "pending" },
        { index: 4, label: "研发通过", state: "pending" },
      ];
  }
}

export function computeContextualActions(status: string, phase?: string): ProjectActionDTO[] {
  const awaitingRework = Boolean(phase && phase.endsWith("_awaiting_rework_input"));
  switch (status) {
    case "调研待验收":
      return [
        { decision: "approve", label: "验收通过", tone: "primary" },
        ...(!awaitingRework
          ? [{ decision: "rework" as const, label: "打回返工", tone: "warn" as const }]
          : []),
      ];
    case "研发待验收":
      return [
        { decision: "approve", label: "验收通过", tone: "primary" },
        ...(!awaitingRework
          ? [{ decision: "rework" as const, label: "打回返工", tone: "warn" as const }]
          : []),
      ];
    case "调研成功":
      return [
        { decision: "start_dev", label: "启动研发", tone: "primary", needsInput: "repo" },
        { decision: "reopen", label: "重开调研", tone: "neutral" },
      ];
    case "调研失败":
      return [
        { decision: "override_approve", label: "改判通过", tone: "primary" },
        { decision: "reopen", label: "重开调研", tone: "neutral" },
      ];
    case "研发成功":
      return [
        { decision: "reopen", label: "重启研发", tone: "neutral" },
      ];
    case "研发失败":
      return [
        { decision: "override_approve", label: "改判通过", tone: "primary" },
        { decision: "reopen", label: "重启研发", tone: "neutral" },
      ];
    case "等待澄清":
    case "调研中":
    case "研发中":
      return [
        {
          decision: "fail",
          label: "终止驳回",
          tone: "danger",
          confirmText: "该任务仍在执行中，确认强制终止并标记为失败？",
        },
      ];
    default:
      return [];
  }
}

export function mapRunToDashboardDTO(
  run: WorkflowRunRow,
  usersById?: Map<string, UserRow>,
  metricsPreview?: TaskMetricsPreviewDTO | null,
): DashboardProjectDTO {
  const dt = new Date(run.created_at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const startDate = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  const startTime = `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  const reqUser = run.requester_user_id ? usersById?.get(run.requester_user_id) : undefined;
  const requester: DashboardRequesterDTO | null = reqUser
    ? {
        id: reqUser.id,
        displayName: reqUser.display_name,
        avatarUrl: reqUser.avatar_url,
        role: reqUser.role,
        isExternal: Boolean(reqUser.is_external),
      }
    : run.requester_user_id
      ? {
          id: run.requester_user_id,
          displayName: run.requester_user_id,
          avatarUrl: null,
          role: "member",
          isExternal: false,
        }
      : null;

  return {
    runId: run.run_id,
    projectName: run.project_name,
    kind: run.kind,
    status: run.status,
    phase: run.phase,
    startDate,
    startTime,
    previewUrl: run.preview_url,
    researchDocUrl: run.research_doc_url,
    specDocUrl: run.spec_doc_url,
    acceptanceDocUrl: run.acceptance_doc_url,
    hasThreadA: Boolean(run.thread_a_chat_id || run.thread_a_root_msg_id),
    hasWorkerGroup: Boolean(run.worker_chat_id),
    branchName: run.branch_name,
    requester,
    progressNodes: computePipelineNodes(run.status, run.phase),
    actions: computeContextualActions(run.status, run.phase),
    canAccept: run.status === "调研待验收" || run.status === "研发待验收",
    metricsPreview: metricsPreview ?? null,
  };
}

export interface RenderDashboardOptions {
  assetVersion?: string;
  /** Pre-serialized JSON payload for synchronous first-paint SSR hydration. */
  bootstrapJson?: string;
}

/**
 * Safely escapes JSON embedded inside an HTML `<script>` tag to prevent `</script>` breakouts.
 */
export function serializeSafeInlineJson(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Lightly minifies static CSS & HTML indentation in the dashboard shell (keeps `<script>` untouched
 * except trimming leading line indentation) so pre-compressed Brotli/Gzip transfer size is minimal.
 */
export function minifyDashboardShell(html: string): string {
  const styleStart = html.indexOf("<style>");
  const styleEnd = html.indexOf("</style>");
  let out = html;
  if (styleStart !== -1 && styleEnd !== -1 && styleEnd > styleStart) {
    const rawCss = out.slice(styleStart + 7, styleEnd);
    const minCss = rawCss
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s+/gm, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
    out = out.slice(0, styleStart + 7) + minCss + out.slice(styleEnd);
  }
  return out.replace(/^\s+/gm, "").replace(/\n{2,}/g, "\n");
}

export function renderDashboardHtml(
  basePath: string,
  options?: RenderDashboardOptions,
): string {
  const safeBase =
    typeof basePath === "string" && /^\/[a-zA-Z0-9/_-]*$/.test(basePath)
      ? basePath
      : "";
  const bp = safeBase === "/" ? "" : safeBase.replace(/\/+$/, "");
  const vq = options?.assetVersion ? `?v=${encodeURIComponent(options.assetVersion)}` : "";
  const initScript = options?.bootstrapJson
    ? `<script>window.__SA_INIT__=${options.bootstrapJson};</script>`
    : "<!--__SA_INIT__-->";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Super Agent 项目看板</title>
  <link rel="icon" type="image/png" href="${bp}/assets/favicon.png${vq}" />
  <link rel="preload" as="image" href="${bp}/assets/banner.png${vq}" fetchpriority="high" />
  <style>
    /* =========================================================================
       Microsoft Metro Design System — Strict Sharp Geometry (0px radius)
       Harmonious Palette: Slate / Deep Navy + 4 Restrained Semantic Tones
       ========================================================================= */
    :root {
      --bg-canvas: #f2f4f8;
      --bg-surface: #ffffff;
      --bg-subtle: #f7f9fc;
      --ink-primary: #141937;
      --ink-secondary: #4a5568;
      --ink-muted: #7b879c;
      --border: #dce2ec;
      --border-strong: #c2cbd9;

      /* 4 Restrained Metro Semantic Colors */
      --accent-blue: #0078d4;
      --accent-blue-bg: #eef6fc;
      --accent-green: #107c10;
      --accent-green-bg: #edf7ed;
      --accent-amber: #c86a00;
      --accent-amber-bg: #fdf4e8;
      --accent-red: #c50f1f;
      --accent-red-bg: #fdeeee;
      --accent-neutral: #5c6b82;
      --accent-neutral-bg: #eef1f6;

      --container-max: 1440px;
      --gutter-x: 28px;

      /* Self-contained system font stacks (zero external font requests) */
      --font-sans: "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --font-mono: "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    *, *::before, *::after {
      box-sizing: border-box;
      border-radius: 0 !important;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg-canvas);
      color: var(--ink-primary);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }

    button, input, textarea, select {
      font-family: inherit;
    }

    /* Full-width Metro Banner (logo strictly left-aligned with workspace below) */
    .hero-banner {
      width: 100%;
      background: #ffffff;
      border-bottom: 1px solid var(--border);
      position: relative;
    }
    .hero-banner::after {
      content: "";
      display: block;
      width: 100%;
      height: 3px;
      background: linear-gradient(90deg, #00b7e6 0%, #0078d4 45%, #7b5cff 100%);
    }
    .hero-inner {
      max-width: var(--container-max);
      margin: 0 auto;
      padding: 16px var(--gutter-x);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;
    }
    .hero-left {
      display: flex;
      align-items: center;
      gap: 20px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .brand-mark {
      display: flex;
      align-items: center;
      text-decoration: none;
      flex-shrink: 0;
    }
    .brand-mark img {
      display: block;
      height: 68px;
      width: auto;
      object-fit: contain;
    }
    .hero-sep {
      width: 1px;
      height: 36px;
      background: #d3dbe8;
      flex-shrink: 0;
    }
    .hero-meta {
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 3px;
    }
    .hero-console-title {
      font-size: 16px;
      font-weight: 600;
      color: var(--ink-secondary);
      letter-spacing: 0.04em;
      line-height: 1.2;
    }
    .hero-clock {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.02em;
      line-height: 1.2;
    }
    .hero-telemetry {
      display: flex;
      align-items: stretch;
      gap: 1px;
      background: var(--border);
      border: 1px solid var(--border);
      flex-shrink: 0;
    }
    .telemetry-cell {
      background: var(--bg-subtle);
      padding: 8px 14px;
      min-width: 112px;
    }
    .telemetry-label {
      font-family: var(--font-mono);
      font-size: 11px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-muted);
    }
    .telemetry-val {
      font-family: var(--font-mono);
      font-size: 14px;
      font-weight: 700;
      color: var(--ink-primary);
      font-variant-numeric: tabular-nums;
      margin-top: 2px;
    }
    .telemetry-val.online { color: var(--accent-green); }

    /* Main Workspace Container — exact same left edge as .hero-inner */
    .workspace {
      max-width: var(--container-max);
      margin: 0 auto;
      padding: 22px var(--gutter-x) 48px;
    }

    /* Row 1: 4 Horizontal Metro Summary Tiles */
    .summary-grid {
      display: grid;
      grid-template-columns: 1.55fr 1fr 1fr 1fr;
      gap: 16px;
      margin-bottom: 18px;
    }
    .metro-tile {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-top: 3px solid var(--ink-primary);
      padding: 18px 20px 16px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-height: 132px;
      transition: border-color 0.15s ease, background-color 0.15s ease;
    }
    .metro-tile.clickable { cursor: pointer; }
    .metro-tile.clickable:hover {
      background: #fafcff;
      border-color: var(--border-strong);
    }
    .tile-total { border-top-color: var(--ink-primary); }
    .tile-pending { border-top-color: var(--accent-amber); }
    .tile-active { border-top-color: var(--accent-blue); }
    .tile-archived { border-top-color: var(--accent-green); }

    .tile-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }
    .tile-title {
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: var(--ink-secondary);
      text-transform: uppercase;
    }
    .tile-hint {
      font-size: 11px;
      color: var(--ink-muted);
    }
    .tile-hint-en {
      font-family: var(--font-mono);
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .tile-kpi {
      font-family: var(--font-sans);
      font-size: 36px;
      font-weight: 700;
      line-height: 1.1;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
      margin: 8px 0 10px;
      color: var(--ink-primary);
    }
    .tile-pending .tile-kpi { color: var(--accent-amber); }
    .tile-active .tile-kpi { color: var(--accent-blue); }
    .tile-archived .tile-kpi { color: var(--ink-primary); }

    .dist-bar {
      display: flex;
      width: 100%;
      height: 5px;
      background: #e6ebf2;
      margin-bottom: 10px;
      gap: 2px;
    }
    .dist-seg { height: 100%; transition: width 0.25s ease; }
    .seg-delivered { background: var(--accent-green); }
    .seg-pending { background: var(--accent-amber); }
    .seg-active { background: var(--accent-blue); }
    .seg-failed { background: var(--accent-red); }

    .dist-legend {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 14px;
    }
    .dist-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--ink-secondary);
      cursor: pointer;
      white-space: nowrap;
      padding: 2px 5px;
      margin: -2px -5px;
      transition: background-color 0.12s ease, color 0.12s ease;
    }
    .dist-item:hover {
      color: var(--ink-primary);
      background: #eef4fb;
    }
    .swatch {
      width: 8px;
      height: 8px;
      flex-shrink: 0;
    }
    .dist-num {
      font-family: var(--font-mono);
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--ink-primary);
      margin-left: 1px;
    }
    .tile-foot {
      font-size: 12px;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }
    .tile-foot strong {
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
      color: var(--ink-secondary);
      font-weight: 600;
    }

    /* Row 2: Metro Controls Bar */
    .controls-bar {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      padding: 12px 16px;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ctrl-input {
      height: 36px;
      padding: 0 12px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      outline: none;
    }
    .ctrl-input:focus {
      border-color: var(--accent-blue);
      box-shadow: inset 0 0 0 1px var(--accent-blue);
    }

    /* Custom Microsoft Metro Dropdown (zero OS-native popup, pixel-aligned edges & text) */
    .metro-dd {
      position: relative;
      display: inline-block;
      user-select: none;
    }
    .metro-dd-date { width: 196px; }
    .metro-dd-status { width: 176px; }

    /* Custom Microsoft Metro Calendar Picker (zero OS-native date input, 0px radius) */
    .metro-cal {
      position: relative;
      display: inline-block;
      width: 172px;
      user-select: none;
    }
    .metro-cal-btn {
      width: 100%;
      height: 36px;
      padding: 0 36px 0 12px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      text-align: left;
      cursor: pointer;
      display: flex;
      align-items: center;
      position: relative;
      outline: none;
      transition: border-color 0.12s ease, background-color 0.12s ease;
    }
    .metro-cal-btn:hover { border-color: #9ba8bd; background: #fafcff; }
    .metro-cal.open .metro-cal-btn,
    .metro-cal-btn:focus-visible {
      border-color: var(--accent-blue);
      box-shadow: inset 0 0 0 1px var(--accent-blue);
      background: #ffffff;
    }
    .metro-cal-icon {
      position: absolute;
      right: 11px;
      top: 50%;
      width: 14px;
      height: 14px;
      margin-top: -7px;
      pointer-events: none;
    }
    .metro-cal-pop {
      position: absolute;
      top: calc(100% - 1px);
      left: 0;
      width: 280px;
      background: #ffffff;
      border: 1px solid var(--accent-blue);
      box-shadow: 0 10px 28px rgba(20, 25, 55, 0.14);
      z-index: 420;
      display: none;
    }
    .metro-cal.open .metro-cal-pop { display: block; }
    .metro-cal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 10px;
      background: var(--bg-subtle);
      border-bottom: 1px solid var(--border);
    }
    .metro-cal-nav {
      display: flex;
      align-items: center;
      gap: 2px;
    }
    .metro-cal-navbtn {
      width: 28px;
      height: 28px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ink-secondary);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .metro-cal-navbtn:hover {
      background: #e9eff7;
      border-color: var(--border-strong);
      color: var(--ink-primary);
    }
    .metro-cal-ym {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 700;
      color: var(--ink-primary);
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.02em;
    }
    .metro-cal-grid {
      padding: 8px 10px 10px;
    }
    .metro-cal-weekdays,
    .metro-cal-days {
      display: grid;
      grid-template-columns: repeat(7, 1fr);
      gap: 2px;
    }
    .metro-cal-weekdays span {
      height: 26px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 700;
      color: var(--ink-muted);
    }
    .metro-cal-day {
      height: 32px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ink-primary);
      font-family: var(--font-mono);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .metro-cal-day:hover {
      background: #edf4fc;
      border-color: #b7d3ee;
      color: var(--accent-blue);
    }
    .metro-cal-day.other-month {
      color: #b4bece;
    }
    .metro-cal-day.is-today {
      border-color: var(--accent-blue);
      color: var(--accent-blue);
      font-weight: 700;
    }
    .metro-cal-day.selected {
      background: var(--accent-blue);
      border-color: var(--accent-blue);
      color: #ffffff;
      font-weight: 700;
    }
    .metro-cal-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 10px;
      border-top: 1px solid var(--border);
      background: var(--bg-subtle);
    }
    .metro-cal-footbtn {
      height: 28px;
      padding: 0 12px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .metro-cal-footbtn:hover {
      background: var(--accent-blue);
      border-color: var(--accent-blue);
      color: #ffffff;
    }
    .metro-dd-btn {
      width: 100%;
      height: 36px;
      padding: 0 36px 0 12px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      text-align: left;
      cursor: pointer;
      display: flex;
      align-items: center;
      position: relative;
      outline: none;
      transition: border-color 0.12s ease, background-color 0.12s ease;
    }
    .metro-dd-btn:hover {
      border-color: #9ba8bd;
      background: #fafcff;
    }
    .metro-dd.open .metro-dd-btn,
    .metro-dd-btn:focus-visible {
      border-color: var(--accent-blue);
      box-shadow: inset 0 0 0 1px var(--accent-blue);
      background: #ffffff;
    }
    .metro-dd-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      display: block;
      width: 100%;
    }
    .metro-dd-caret {
      position: absolute;
      right: 12px;
      top: 50%;
      width: 10px;
      height: 6px;
      margin-top: -3px;
      pointer-events: none;
      transition: transform 0.14s ease;
    }
    .metro-dd.open .metro-dd-caret {
      transform: rotate(180deg);
    }
    .metro-dd-menu {
      position: absolute;
      top: calc(100% - 1px);
      left: 0;
      width: 100%;
      max-height: 340px;
      overflow-y: auto;
      background: #ffffff;
      border: 1px solid var(--accent-blue);
      box-shadow: 0 8px 24px rgba(20, 25, 55, 0.12);
      z-index: 400;
      display: none;
      padding: 4px 0;
    }
    .metro-dd.open .metro-dd-menu {
      display: block;
    }
    .metro-dd-group {
      padding: 7px 12px 4px;
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.04em;
      color: var(--ink-muted);
      border-top: 1px solid var(--border);
      margin-top: 4px;
    }
    .metro-dd-opt {
      width: 100%;
      border: none;
      background: transparent;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      font-variant-numeric: tabular-nums;
      text-align: left;
      padding: 8px 12px;
      cursor: pointer;
      display: block;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background-color 0.1s ease, color 0.1s ease;
    }
    .metro-dd-opt:hover,
    .metro-dd-opt:focus-visible {
      background: #f0f4fa;
      outline: none;
    }
    .metro-dd-opt.selected {
      background: var(--accent-blue-bg);
      color: #005a9e;
      font-weight: 700;
      box-shadow: inset 3px 0 0 var(--accent-blue);
    }
    .ctrl-search {
      flex: 1 1 260px;
      min-width: 220px;
    }
    .date-pills {
      display: inline-flex;
      align-items: stretch;
      gap: 2px;
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      background: linear-gradient(to top, var(--border) 1px, transparent 1px);
    }
    .date-pills::-webkit-scrollbar { display: none; }
    .date-pill-btn {
      flex: 0 0 auto;
      height: 36px;
      padding: 0 11px;
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--ink-secondary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      white-space: nowrap;
      transition: color 0.12s ease, border-color 0.12s ease;
    }
    .date-pill-btn:hover {
      background: transparent;
      color: var(--ink-primary);
      border-bottom-color: var(--border-strong);
    }
    .date-pill-btn:focus-visible {
      outline: 1px solid var(--accent-blue);
      outline-offset: -2px;
    }
    .date-pill-btn.active {
      background: transparent;
      color: var(--accent-blue);
      font-weight: 700;
      border-bottom-color: var(--accent-blue);
    }
    .ctrl-pickers {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      flex-wrap: nowrap;
    }
    .ctrl-actions {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 10px;
    }
    .ctrl-count {
      font-family: var(--font-mono);
      font-size: 13px;
      color: var(--ink-secondary);
      font-variant-numeric: tabular-nums;
      padding: 0 8px;
      white-space: nowrap;
    }
    .ctrl-count strong {
      color: var(--ink-primary);
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
    .btn-metro {
      height: 36px;
      padding: 0 16px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      text-decoration: none;
      white-space: nowrap;
      transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .btn-metro:hover { background: #edf2f8; border-color: #9ba8bd; }
    .btn-metro.primary {
      background: var(--accent-blue);
      border-color: var(--accent-blue);
      color: #ffffff;
    }
    .btn-metro.primary:hover { background: #0064b4; border-color: #0064b4; }

    /* Row 3: 5-Column Metro Task Table */
    .table-panel {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      overflow-x: auto;
    }
    .table-panel > table {
      width: 100%;
      border-collapse: collapse;
      min-width: 1180px;
    }
    .table-panel > table > thead th {
      background: var(--bg-subtle);
      color: var(--ink-secondary);
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      text-align: left;
      padding: 13px 16px;
      border-bottom: 2px solid var(--ink-primary);
      white-space: nowrap;
    }
    .table-panel > table > tbody > tr > td {
      padding: 15px 16px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }
    .table-panel > table > tbody > tr:last-child > td { border-bottom: none; }
    .table-panel > table > tbody > tr.task-row:hover > td { background: #fafcff; }

    /* Col 1: Project & Artifacts (2 rows) */
    .proj-top {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      flex-wrap: nowrap;
      min-width: 0;
    }
    .run-id-group {
      display: inline-flex;
      align-items: stretch;
      flex-shrink: 0;
      border: 1px solid var(--border-strong);
      background: var(--bg-subtle);
    }
    .run-id-text {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--ink-primary);
      padding: 2px 8px;
      line-height: 20px;
      white-space: nowrap;
    }
    .btn-copy {
      border: none;
      border-left: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-secondary);
      padding: 0 7px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background-color 0.12s ease, color 0.12s ease;
    }
    .btn-copy svg {
      width: 13px;
      height: 13px;
      display: block;
    }
    .btn-copy:hover { background: var(--accent-blue); color: #ffffff; }
    .btn-copy.copied { background: var(--accent-green); color: #ffffff; }
    .proj-name {
      font-size: 15px;
      font-weight: 700;
      color: var(--ink-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 360px;
    }
    .artifact-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .req-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 8px 0 4px;
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-secondary);
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      white-space: nowrap;
    }
    .req-avatar {
      width: 18px;
      height: 18px;
      object-fit: cover;
      display: block;
      flex-shrink: 0;
    }
    .req-avatar-fallback {
      width: 18px;
      height: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      font-weight: 700;
      color: #ffffff;
      background: var(--accent-blue);
      flex-shrink: 0;
    }
    .req-avatar-fallback.ext {
      background: #0f766e;
    }
    .req-role-tag {
      font-size: 10px;
      font-weight: 600;
      color: var(--ink-muted);
      padding-left: 2px;
    }
    .metro-dd-requester {
      min-width: 124px;
    }
    .art-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 10px;
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      cursor: pointer;
      font-family: inherit;
      transition: background-color 0.12s ease, border-color 0.12s ease;
    }
    .art-btn:hover { background: var(--accent-blue-bg); border-color: var(--accent-blue); color: var(--accent-blue); }
    .art-btn.preview {
      border-color: var(--accent-green);
      color: var(--accent-green);
      background: var(--accent-green-bg);
    }
    .art-btn.preview:hover { background: var(--accent-green); color: #ffffff; }
    .art-btn.feishu {
      border-color: #b7d3ee;
      background: var(--accent-blue-bg);
      color: #005a9e;
    }
    .art-btn.feishu:hover { background: var(--accent-blue); border-color: var(--accent-blue); color: #ffffff; }
    .art-btn:disabled { opacity: 0.55; cursor: wait; }

    /* Col 2: Start Time */
    .time-date {
      font-family: var(--font-mono);
      font-weight: 600;
      font-size: 13px;
      font-variant-numeric: tabular-nums;
      color: var(--ink-primary);
      white-space: nowrap;
    }
    .time-clock {
      font-family: var(--font-mono);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: var(--ink-muted);
      margin-top: 2px;
      white-space: nowrap;
    }

    /* Col 3: Current Status Badge (Metro Left-Stripe Tag) */
    .status-tag {
      display: inline-block;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
      border-left: 3px solid var(--accent-neutral);
      background: var(--accent-neutral-bg);
      color: var(--ink-primary);
    }
    .st-等待澄清, .st-调研待验收, .st-研发待验收 {
      border-left-color: var(--accent-amber);
      background: var(--accent-amber-bg);
      color: #8a4700;
    }
    .st-调研中, .st-研发中 {
      border-left-color: var(--accent-blue);
      background: var(--accent-blue-bg);
      color: #005a9e;
    }
    .st-调研成功, .st-研发成功 {
      border-left-color: var(--accent-green);
      background: var(--accent-green-bg);
      color: #0b5c0b;
    }
    .st-调研失败, .st-研发失败 {
      border-left-color: var(--accent-red);
      background: var(--accent-red-bg);
      color: #9e0b18;
    }

    /* Col 4: 4-Step Connected Checkbox Pipeline (Zero-Gap Metro Chain) */
    .pipeline {
      display: grid;
      grid-template-columns: repeat(4, minmax(64px, 1fr));
      gap: 0;
      align-items: start;
      width: 100%;
      min-width: 264px;
    }
    .pipe-step {
      display: flex;
      flex-direction: column;
      align-items: center;
      min-width: 0;
    }
    .pipe-track {
      display: flex;
      align-items: center;
      width: 100%;
      height: 18px;
      gap: 0;
    }
    .pipe-seg {
      flex: 1 1 0;
      height: 2px;
      margin: 0;
      padding: 0;
      background: #cfd7e3;
    }
    .pipe-seg.empty { background: transparent; }
    .pipe-seg.done { background: var(--accent-green); }
    .pipe-seg.failed { background: var(--accent-red); }
    .pipe-box {
      width: 18px;
      height: 18px;
      flex: 0 0 18px;
      margin: 0;
      border: 2px solid #c2cbd9;
      background: #ffffff;
      color: var(--ink-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .pipe-box svg {
      width: 10px;
      height: 10px;
      display: block;
    }
    .pipe-step.done .pipe-box {
      border-color: var(--accent-green);
      background: var(--accent-green);
      color: #ffffff;
    }
    .pipe-step.active .pipe-box {
      border-color: var(--accent-blue);
      background: var(--accent-blue-bg);
      color: var(--accent-blue);
    }
    .pipe-step.waiting .pipe-box {
      border-color: var(--accent-amber);
      background: var(--accent-amber-bg);
      color: var(--accent-amber);
    }
    .pipe-step.failed .pipe-box {
      border-color: var(--accent-red);
      background: var(--accent-red);
      color: #ffffff;
    }
    .pipe-label {
      margin-top: 5px;
      padding: 0 2px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.2;
      text-align: center;
      white-space: nowrap;
      color: var(--ink-muted);
    }
    .pipe-step.done .pipe-label { color: #0b5c0b; }
    .pipe-step.active .pipe-label { color: #005a9e; font-weight: 700; }
    .pipe-step.waiting .pipe-label { color: #8a4700; font-weight: 700; }
    .pipe-step.failed .pipe-label { color: #9e0b18; font-weight: 700; }

    /* Col 5: Contextual Acceptance Actions */
    .action-group {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .act-btn {
      height: 28px;
      padding: 0 11px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink-primary);
      white-space: nowrap;
      transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
    }
    .act-btn.primary {
      background: var(--accent-green);
      border-color: var(--accent-green);
      color: #ffffff;
    }
    .act-btn.primary:hover { background: #0d660d; border-color: #0d660d; }
    .act-btn.warn {
      background: #ffffff;
      border-color: var(--accent-amber);
      color: var(--accent-amber);
    }
    .act-btn.warn:hover { background: var(--accent-amber); color: #ffffff; }
    .act-btn.danger {
      background: #ffffff;
      border-color: #e3a3a8;
      color: var(--accent-red);
    }
    .act-btn.danger:hover { background: var(--accent-red); border-color: var(--accent-red); color: #ffffff; }
    .act-btn.neutral:hover { background: var(--ink-primary); border-color: var(--ink-primary); color: #ffffff; }

    .empty-row {
      padding: 56px 20px;
      text-align: center;
      color: var(--ink-muted);
      font-size: 14px;
    }

    /* Metro Modal & Toast (zero rounded corners) */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(20, 25, 55, 0.42);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal-box {
      width: 100%;
      max-width: 480px;
      background: #ffffff;
      border: 1px solid var(--ink-primary);
      border-top: 4px solid var(--accent-blue);
      padding: 22px 24px;
    }
    .modal-title {
      font-size: 16px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--ink-primary);
      margin: 0 0 6px;
    }
    .modal-desc {
      font-size: 13px;
      color: var(--ink-secondary);
      margin: 0 0 14px;
    }
    .modal-textarea {
      width: 100%;
      min-height: 92px;
      padding: 10px 12px;
      border: 1px solid var(--border-strong);
      font-family: inherit;
      font-size: 13px;
      resize: vertical;
      outline: none;
    }
    .modal-textarea:focus { border-color: var(--accent-blue); }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 16px;
    }

    .toast {
      position: fixed;
      right: 24px;
      bottom: 24px;
      background: var(--ink-primary);
      color: #ffffff;
      padding: 11px 18px;
      font-size: 13px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      border-left: 4px solid var(--accent-blue);
      opacity: 0;
      pointer-events: none;
      transform: translateY(8px);
      transition: opacity 0.18s ease, transform 0.18s ease;
      z-index: 1200;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .toast.err { border-left-color: var(--accent-red); }
    .toast.ok { border-left-color: var(--accent-green); }

    @media (max-width: 1120px) {
      .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .hero-telemetry { display: none; }
    }
    @media (max-width: 680px) {
      :root { --gutter-x: 12px; }
      .workspace { padding: 14px var(--gutter-x) 36px; }
      .hero-inner { padding: 12px var(--gutter-x); }
      .brand-mark img { height: 48px; max-width: 100%; }

      /* Compress 4 KPI cards into 2 rows: Row 1 = total (full width), Row 2 = 3 cards */
      .summary-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 8px;
        margin-bottom: 12px;
      }
      .tile-total {
        grid-column: 1 / -1;
      }
      .metro-tile {
        min-width: 0;
        min-height: 0;
        padding: 10px 9px 9px;
      }
      .tile-total.metro-tile {
        padding: 11px 12px 10px;
      }
      .tile-head { gap: 4px; }
      .tile-title {
        font-size: 11px;
        letter-spacing: 0.02em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tile-hint { display: none; }
      .tile-total .tile-hint { display: inline; font-size: 10px; white-space: nowrap; }
      .tile-kpi {
        font-size: 24px;
        margin: 4px 0 6px;
      }
      .tile-total .tile-kpi {
        font-size: 26px;
      }
      .dist-bar {
        height: 4px;
        margin-bottom: 6px;
      }
      .dist-legend {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 4px 10px;
      }
      .dist-item {
        gap: 4px;
        font-size: 11px;
        white-space: nowrap;
        padding: 1px 3px;
        margin: -1px -3px;
      }
      .swatch { width: 6px; height: 6px; }
      .tile-foot {
        font-size: 10px;
        gap: 2px 6px;
        line-height: 1.35;
      }
      .tile-foot > span { white-space: nowrap; }

      /* Controls bar: 4 clean mobile rows */
      .controls-bar {
        padding: 10px 12px;
        gap: 10px;
        flex-direction: column;
        align-items: stretch;
      }
      .ctrl-search {
        flex: 0 0 auto;
        width: 100%;
        min-width: 0;
      }
      .date-pills {
        display: flex;
        width: 100%;
        max-width: 100%;
        gap: 0;
      }
      .date-pill-btn {
        height: 34px;
        padding: 0 9px;
      }
      .ctrl-pickers {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 8px;
        width: 100%;
      }
      .ctrl-pickers .metro-cal,
      .ctrl-pickers .metro-dd-status {
        flex: 1 1 0;
        width: auto;
        min-width: 0;
        max-width: 180px;
      }
      .metro-cal-btn,
      .metro-dd-btn {
        padding: 0 28px 0 10px;
        font-size: 12px;
      }
      .metro-cal-icon { right: 9px; }
      .metro-dd-caret { right: 9px; }
      .metro-cal-pop { max-width: calc(100vw - 48px); }
      .ctrl-actions {
        margin-left: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
      }
      .ctrl-count {
        padding: 0;
        font-size: 12px;
      }
    }

    /* =========================================================================
       Task Timing Telemetry — Cross-Task Strip & Click-to-Expand Task Drawer
       ========================================================================= */
    .metrics-strip {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-top: 3px solid #0078d4;
      margin-bottom: 14px;
    }
    .metrics-strip-head {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px 18px;
      padding: 10px 16px;
      cursor: pointer;
      user-select: none;
    }
    .metrics-strip-head:hover { background: var(--bg-subtle); }
    .ms-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .ms-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--ink-primary);
    }
    .ms-note-tag {
      font-size: 11px;
      padding: 1px 6px;
      background: #eef4fb;
      color: #005a9e;
      border: 1px solid #c9dff5;
      font-weight: 500;
    }
    .ms-kpis {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 14px 20px;
      flex: 1 1 auto;
      font-size: 12px;
      color: var(--ink-secondary);
    }
    .ms-kpi {
      display: inline-flex;
      align-items: baseline;
      gap: 5px;
      white-space: nowrap;
    }
    .ms-kpi strong {
      font-family: var(--font-mono);
      font-size: 13px;
      color: var(--ink-primary);
      font-weight: 700;
    }
    .ms-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      flex-shrink: 0;
      vertical-align: middle;
    }
    .ms-dot-llm { background: #0078d4; }
    .ms-dot-tool { background: #008a7e; }
    .ms-dot-other { background: #5c6bc0; }
    .ms-toggle-btn {
      margin-left: auto;
      border: 1px solid var(--border);
      background: var(--bg-surface);
      color: var(--ink-secondary);
      font-size: 12px;
      padding: 4px 10px;
      cursor: pointer;
      white-space: nowrap;
    }
    .ms-toggle-btn:hover {
      border-color: #0078d4;
      color: #0078d4;
    }
    .ms-bar-wrap {
      height: 4px;
      width: 100%;
      background: #e6ebf2;
      display: flex;
      overflow: hidden;
    }
    .ms-seg-llm { background: #0078d4; transition: width .2s ease; }
    .ms-seg-tool { background: #008a7e; transition: width .2s ease; }
    .ms-seg-other { background: #5c6bc0; transition: width .2s ease; }
    .metrics-strip-body {
      display: none;
      border-top: 1px solid var(--border);
      padding: 14px 16px;
      background: var(--bg-subtle);
    }
    .metrics-strip.open .metrics-strip-body { display: block; }

    /* Expandable task table rows */
    tr.task-row {
      cursor: pointer;
      transition: background-color .12s ease;
    }
    tr.task-row:hover { background: #f6f9fd; }
    tr.task-row.expanded { background: #eef5fc; }
    tr.task-row.expanded > td { border-bottom-color: #c5dcf3; }
    .dur-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      font-size: 11px;
      font-family: var(--font-mono);
      background: #edf5fc;
      color: #005a9e;
      border: 1px solid #c6dff5;
      white-space: nowrap;
    }

    tr.detail-row > td {
      padding: 0 !important;
      background: #f5f8fc;
      border-bottom: 2px solid #0078d4;
    }
    .detail-drawer {
      padding: 16px 20px;
      background: #f7f9fc;
      border-left: 3px solid #0078d4;
    }
    .detail-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 12px;
    }
    .detail-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--ink-primary);
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .detail-badges {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .m-badge {
      font-size: 11px;
      padding: 2px 7px;
      border: 1px solid var(--border);
      background: #ffffff;
      color: var(--ink-secondary);
      white-space: nowrap;
    }
    .m-badge.live { border-color: #9ed7c9; background: #eaf7f4; color: #006b5f; }
    .m-badge.backfill { border-color: #d6c5a3; background: #fdf8ee; color: #7c5600; }
    .m-badge.total { border-color: #0078d4; background: #0078d4; color: #ffffff; font-family: var(--font-mono); font-weight: 700; }

    .m-cat-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 12px;
    }
    .m-cat-card {
      background: #ffffff;
      border: 1px solid var(--border);
      border-top: 3px solid #0078d4;
      padding: 10px 12px;
    }
    .m-cat-card.cat-tool { border-top-color: #008a7e; }
    .m-cat-card.cat-other { border-top-color: #5c6bc0; }
    .m-cat-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 6px;
    }
    .m-cat-name {
      font-size: 12px;
      font-weight: 700;
      color: var(--ink-primary);
    }
    .m-cat-share {
      font-size: 11px;
      font-family: var(--font-mono);
      color: var(--ink-muted);
    }
    .m-cat-dur {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--font-mono);
      color: var(--ink-primary);
      line-height: 1.2;
      margin-bottom: 6px;
    }
    .m-cat-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
      font-size: 11.5px;
      color: var(--ink-secondary);
    }
    .m-cat-meta strong {
      font-family: var(--font-mono);
      color: var(--ink-primary);
    }
    .rate-ok { color: #0b7a4b !important; }
    .rate-warn { color: #b56800 !important; }
    .rate-bad { color: #c42b1c !important; }

    .m-dist-wrap {
      background: #ffffff;
      border: 1px solid var(--border);
      padding: 8px 12px;
      margin-bottom: 12px;
    }
    .m-dist-bar {
      height: 10px;
      width: 100%;
      background: #e6ebf2;
      display: flex;
      overflow: hidden;
      margin-bottom: 6px;
    }
    .m-dist-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 18px;
      font-size: 11.5px;
      color: var(--ink-secondary);
    }
    .m-sub-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 12px;
    }
    .m-sub-panel {
      background: #ffffff;
      border: 1px solid var(--border);
      padding: 10px 12px;
      min-width: 0;
      overflow: hidden;
    }
    .m-table-wrap {
      overflow: hidden;
    }
    .m-sub-meta {
      font-size: 11px;
      color: #6b778c;
      margin-top: 2px;
      font-family: var(--font-mono);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .m-sub-title {
      font-size: 12px;
      font-weight: 700;
      color: var(--ink-primary);
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 4px 10px;
    }
    .m-sub-hint {
      font-size: 11px;
      font-weight: 400;
      color: var(--ink-muted);
      white-space: nowrap;
    }
    .m-table {
      width: 100%;
      min-width: 0 !important;
      table-layout: fixed;
      border-collapse: collapse;
      font-size: 12px;
    }
    .m-table col.col-name { width: auto; }
    .m-table col.col-cnt { width: 72px; }
    .m-table col.col-dur { width: 164px; }
    .m-table th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      color: var(--ink-muted);
      padding: 6px 8px;
      border-bottom: 1px solid var(--border);
      background: var(--bg-subtle);
      white-space: nowrap;
    }
    .m-table td {
      padding: 6px 8px;
      border-bottom: 1px solid #eef1f6;
      color: var(--ink-primary);
      vertical-align: middle;
      min-width: 0;
    }
    .m-table td.name-cell {
      overflow: hidden;
    }
    .m-table tr:last-child td { border-bottom: none; }
    .m-table td.num, .m-table th.num {
      text-align: right;
      font-family: var(--font-mono);
      white-space: nowrap;
    }
    .m-tool-name {
      display: block;
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 600;
      color: #141937;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .m-llm-name {
      display: block;
      font-weight: 600;
      color: #141937;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .m-dur-inline {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      width: 100%;
      white-space: nowrap;
    }
    .m-dur-val {
      line-height: 1.25;
      flex-shrink: 0;
    }
    .m-mini-bar {
      width: 64px;
      height: 6px;
      background: #e9eef5;
      display: inline-block;
      flex-shrink: 0;
      vertical-align: middle;
    }
    .m-mini-fill {
      height: 100%;
      background: #008a7e;
      display: block;
    }
    .m-mini-fill.llm { background: #0078d4; }
    .m-mini-fill.other { background: #5c6bc0; }
    .m-tool-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 4px;
    }
    .m-tool-tag {
      font-family: var(--font-mono);
      font-size: 10.5px;
      padding: 1px 5px;
      background: #f0f4f8;
      border: 1px solid #d5dfe9;
      color: #36455d;
    }
    .m-empty {
      font-size: 12px;
      color: var(--ink-muted);
      padding: 10px 4px;
    }
    .m-sub-stack {
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }

    @media (max-width: 1080px) {
      .m-sub-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 900px) {
      .m-cat-grid { grid-template-columns: 1fr; }
      .detail-drawer { padding: 12px; }
    }
    @media (max-width: 520px) {
      .m-table col.col-cnt { width: 58px; }
      .m-table col.col-dur { width: 124px; }
      .m-mini-bar { width: 42px; }
      .m-dur-inline { gap: 6px; }
    }
  </style>
</head>
<body>
  <header class="hero-banner">
    <div class="hero-inner">
      <div class="hero-left">
        <a class="brand-mark" href="${bp}/" title="Super Agent 项目看板">
          <img src="${bp}/assets/banner.png${vq}" alt="Super Agent — Multi-Agent Workflow" width="188" height="52" decoding="async" fetchpriority="high" />
        </a>
        <span class="hero-sep" aria-hidden="true"></span>
        <div class="hero-meta">
          <div class="hero-console-title">项目运行控制台</div>
          <div class="hero-clock" id="hero-clock">--</div>
        </div>
      </div>
      <div class="hero-telemetry">
        <div class="telemetry-cell">
          <div class="telemetry-label">Feishu Bots</div>
          <div class="telemetry-val online" id="tel-bots">-- / 6</div>
        </div>
        <div class="telemetry-cell">
          <div class="telemetry-label">Process RSS</div>
          <div class="telemetry-val" id="tel-rss">-- MB</div>
        </div>
      </div>
    </div>
  </header>

  <main class="workspace">
    <!-- Row 1: 4 Metro Summary Cards -->
    <section class="summary-grid" aria-label="全局项目摘要">
      <div class="metro-tile tile-total">
        <div class="tile-head">
          <span class="tile-title">项目总数与全局分布</span>
          <span class="tile-hint">点击分类快速筛选</span>
        </div>
        <div class="tile-kpi" id="kpi-total">0</div>
        <div class="dist-bar">
          <div class="dist-seg seg-delivered" id="seg-delivered" style="width:0%"></div>
          <div class="dist-seg seg-pending" id="seg-pending" style="width:0%"></div>
          <div class="dist-seg seg-active" id="seg-active" style="width:0%"></div>
          <div class="dist-seg seg-failed" id="seg-failed" style="width:0%"></div>
        </div>
        <div class="dist-legend">
          <div class="dist-item" data-quick-status="已交付" title="筛选已交付任务">
            <span class="swatch seg-delivered"></span><span>已交付</span><span class="dist-num" id="dist-delivered">0</span>
          </div>
          <div class="dist-item" data-quick-status="待验收" title="筛选待验收任务">
            <span class="swatch seg-pending"></span><span>待验收</span><span class="dist-num" id="dist-pending">0</span>
          </div>
          <div class="dist-item" data-quick-status="进行中" title="筛选进行中任务">
            <span class="swatch seg-active"></span><span>进行中</span><span class="dist-num" id="dist-active">0</span>
          </div>
          <div class="dist-item" data-quick-status="异常" title="筛选异常任务">
            <span class="swatch seg-failed"></span><span>异常</span><span class="dist-num" id="dist-failed">0</span>
          </div>
        </div>
      </div>

      <div class="metro-tile tile-pending clickable" data-quick-status="待验收">
        <div class="tile-head">
          <span class="tile-title">待人工验收</span>
          <span class="tile-hint tile-hint-en">Gate</span>
        </div>
        <div class="tile-kpi" id="kpi-pending">0</div>
        <div class="tile-foot">
          <span>调研待验收 <strong id="bd-res-pending">0</strong></span>
          <span>研发待验收 <strong id="bd-dev-pending">0</strong></span>
        </div>
      </div>

      <div class="metro-tile tile-active clickable" data-quick-status="进行中">
        <div class="tile-head">
          <span class="tile-title">活跃执行中</span>
          <span class="tile-hint tile-hint-en">Running</span>
        </div>
        <div class="tile-kpi" id="kpi-active">0</div>
        <div class="tile-foot">
          <span>澄清 <strong id="bd-clarify">0</strong></span>
          <span>调研 <strong id="bd-researching">0</strong></span>
          <span>研发 <strong id="bd-developing">0</strong></span>
        </div>
      </div>

      <div class="metro-tile tile-archived clickable" data-quick-status="已归档">
        <div class="tile-head">
          <span class="tile-title">已归档结论</span>
          <span class="tile-hint tile-hint-en">Closed</span>
        </div>
        <div class="tile-kpi" id="kpi-archived">0</div>
        <div class="tile-foot">
          <span>已交付 <strong id="bd-delivered">0</strong></span>
          <span>异常终止 <strong id="bd-failed">0</strong></span>
        </div>
      </div>
    </section>

    <!-- Row 1.5: Cross-Task Execution Timing Monitor (Excludes Human Wait) -->
    <section class="metrics-strip" id="metrics-strip" aria-label="跨任务耗时监控汇总">
      <div class="metrics-strip-head" id="metrics-strip-head">
        <div class="ms-title-wrap">
          <span class="ms-title">⏱ 跨任务执行耗时监控</span>
          <span class="ms-note-tag">剔除人工等待</span>
        </div>
        <div class="ms-kpis" id="ms-kpis">
          <span class="ms-kpi">有效总耗时 <strong id="ms-total-dur">--</strong></span>
          <span class="ms-kpi"><span class="ms-dot ms-dot-llm"></span>LLM <strong id="ms-llm-stat">--</strong></span>
          <span class="ms-kpi"><span class="ms-dot ms-dot-tool"></span>工具 <strong id="ms-tool-stat">--</strong></span>
          <span class="ms-kpi"><span class="ms-dot ms-dot-other"></span>其它 <strong id="ms-other-stat">--</strong></span>
        </div>
        <button type="button" class="ms-toggle-btn" id="ms-toggle-btn" aria-expanded="false">展开跨任务分类汇总 ▾</button>
      </div>
      <div class="ms-bar-wrap" aria-hidden="true">
        <div class="ms-seg-llm" id="ms-seg-llm" style="width:0%"></div>
        <div class="ms-seg-tool" id="ms-seg-tool" style="width:0%"></div>
        <div class="ms-seg-other" id="ms-seg-other" style="width:0%"></div>
      </div>
      <div class="metrics-strip-body" id="metrics-strip-body"></div>
    </section>

    <!-- Row 2: Metro Controls Bar (URL-synced) -->
    <section class="controls-bar" aria-label="筛选控件">
      <input id="f-q" class="ctrl-input ctrl-search" type="search" placeholder="搜索项目编号（SA-YYYYMMDD-NNN）或项目名称..." />
      <div class="date-pills" id="date-pills" role="group" aria-label="快捷日期筛选"></div>

      <div class="ctrl-pickers">
        <div class="metro-cal" id="metro-cal">
          <button type="button" class="metro-cal-btn" id="metro-cal-btn" aria-haspopup="dialog" aria-expanded="false">
            <span class="metro-dd-label" id="metro-cal-label">日期：全部</span>
            <svg class="metro-cal-icon" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="12" fill="none" stroke="#4a5568" stroke-width="1.4"/>
              <line x1="1.5" y1="6.2" x2="14.5" y2="6.2" stroke="#4a5568" stroke-width="1.3"/>
              <line x1="5" y1="1" x2="5" y2="4" stroke="#4a5568" stroke-width="1.4"/>
              <line x1="11" y1="1" x2="11" y2="4" stroke="#4a5568" stroke-width="1.4"/>
            </svg>
          </button>
          <div class="metro-cal-pop" id="metro-cal-pop" role="dialog" aria-label="日期选择">
            <div class="metro-cal-head">
              <div class="metro-cal-nav">
                <button type="button" class="metro-cal-navbtn" id="cal-prev-year" title="前一年" aria-label="前一年">
                  <svg width="14" height="14" viewBox="0 0 14 14"><path d="M7.5 3L3.5 7l4 4M11 3L7 7l4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>
                </button>
                <button type="button" class="metro-cal-navbtn" id="cal-prev-month" title="前一月" aria-label="前一月">
                  <svg width="14" height="14" viewBox="0 0 14 14"><path d="M9 3L5 7l4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>
                </button>
              </div>
              <span class="metro-cal-ym" id="cal-ym"></span>
              <div class="metro-cal-nav">
                <button type="button" class="metro-cal-navbtn" id="cal-next-month" title="后一月" aria-label="后一月">
                  <svg width="14" height="14" viewBox="0 0 14 14"><path d="M5 3l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>
                </button>
                <button type="button" class="metro-cal-navbtn" id="cal-next-year" title="后一年" aria-label="后一年">
                  <svg width="14" height="14" viewBox="0 0 14 14"><path d="M3 3l4 4-4 4M6.5 3l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>
                </button>
              </div>
            </div>
            <div class="metro-cal-grid">
              <div class="metro-cal-weekdays">
                <span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span>
              </div>
              <div class="metro-cal-days" id="cal-days"></div>
            </div>
            <div class="metro-cal-foot">
              <button type="button" class="metro-cal-footbtn" id="cal-today">今天</button>
              <button type="button" class="metro-cal-footbtn" id="cal-all">全部日期</button>
            </div>
          </div>
        </div>

        <div class="metro-dd metro-dd-status" id="dd-status" data-value="">
          <button type="button" class="metro-dd-btn" aria-haspopup="listbox" aria-expanded="false">
            <span class="metro-dd-label">全部状态</span>
            <svg class="metro-dd-caret" viewBox="0 0 10 6" aria-hidden="true">
              <path d="M1 1l4 4 4-4" fill="none" stroke="#4a5568" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter"/>
            </svg>
          </button>
          <div class="metro-dd-menu" role="listbox">
            <button type="button" class="metro-dd-opt selected" role="option" data-val="">全部状态</button>
            <div class="metro-dd-group">按状态分组</div>
            <button type="button" class="metro-dd-opt" role="option" data-val="待验收">待验收（全部）</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="进行中">进行中（全部）</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="已交付">已交付（全部）</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="异常">异常（全部）</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="已归档">已归档（全部）</button>
            <div class="metro-dd-group">精确状态（9 态）</div>
            <button type="button" class="metro-dd-opt" role="option" data-val="等待澄清">等待澄清</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="调研中">调研中</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="调研待验收">调研待验收</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="调研成功">调研成功</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="调研失败">调研失败</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="研发中">研发中</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="研发待验收">研发待验收</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="研发成功">研发成功</button>
            <button type="button" class="metro-dd-opt" role="option" data-val="研发失败">研发失败</button>
          </div>
        </div>

        <div class="metro-dd metro-dd-requester" id="dd-requester" data-value="">
          <button type="button" class="metro-dd-btn" aria-haspopup="listbox" aria-expanded="false">
            <span class="metro-dd-label">需求方：全部</span>
            <svg class="metro-dd-caret" viewBox="0 0 10 6" aria-hidden="true">
              <path d="M1 1l4 4 4-4" fill="none" stroke="#4a5568" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter"/>
            </svg>
          </button>
          <div class="metro-dd-menu" id="dd-requester-menu" role="listbox">
            <button type="button" class="metro-dd-opt selected" role="option" data-val="">需求方：全部</button>
          </div>
        </div>
      </div>

      <div class="ctrl-actions">
        <div class="ctrl-count" id="filtered-count">显示 <strong>0</strong> / 0 项</div>
        <button id="btn-reset" class="btn-metro" type="button">重置</button>
      </div>
    </section>

    <!-- Row 3: 5-Column Metro Task Table -->
    <section class="table-panel" aria-label="任务列表">
      <table>
        <thead>
          <tr>
            <th style="width:34%">项目与关联产物</th>
            <th style="width:11%">启动时间</th>
            <th style="width:10%">当前状态</th>
            <th style="width:27%">执行流水线</th>
            <th style="width:18%">验收操作</th>
          </tr>
        </thead>
        <tbody id="tbody">
          <tr><td colspan="5" class="empty-row">正在加载项目数据...</td></tr>
        </tbody>
      </table>
    </section>
  </main>

  <!-- Metro Action Modal -->
  <div class="modal-backdrop" id="modal">
    <div class="modal-box">
      <h3 class="modal-title" id="modal-title">确认操作</h3>
      <p class="modal-desc" id="modal-desc"></p>
      <textarea id="modal-input" class="modal-textarea" placeholder=""></textarea>
      <div class="modal-actions">
        <button type="button" class="btn-metro" id="modal-cancel">取消</button>
        <button type="button" class="btn-metro primary" id="modal-submit">确认执行</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  ${initScript}
  <script>
    const BASE = ${JSON.stringify(bp)};
    const elQ = document.getElementById('f-q');
    const elBody = document.getElementById('tbody');
    const elCount = document.getElementById('filtered-count');
    const elToast = document.getElementById('toast');

    function closeAllPopovers(exceptEl) {
      document.querySelectorAll('.metro-dd.open').forEach(el => {
        if (el !== exceptEl) {
          el.classList.remove('open');
          el.querySelector('.metro-dd-btn')?.setAttribute('aria-expanded', 'false');
        }
      });
      const calRoot = document.getElementById('metro-cal');
      if (calRoot && calRoot !== exceptEl) {
        calRoot.classList.remove('open');
        document.getElementById('metro-cal-btn')?.setAttribute('aria-expanded', 'false');
      }
    }

    function formatLocalDateOffset(daysAgo) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - daysAgo);
      const pad = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    }

    // Flat Metro quick-date buttons: 全部、今天、昨天（MM-DD）、MM-DD、MM-DD、MM-DD
    const elDatePills = document.getElementById('date-pills');
    let lastRenderedToday = '';

    function renderDatePills(activeDateVal) {
      const todayKey = formatLocalDateOffset(0);
      lastRenderedToday = todayKey;
      const items = [
        { val: 'all', label: '全部' },
        { val: todayKey, label: '今天' },
        { val: formatLocalDateOffset(1), label: '昨天（' + formatLocalDateOffset(1).slice(5) + '）' },
        { val: formatLocalDateOffset(2), label: formatLocalDateOffset(2).slice(5) },
        { val: formatLocalDateOffset(3), label: formatLocalDateOffset(3).slice(5) },
        { val: formatLocalDateOffset(4), label: formatLocalDateOffset(4).slice(5) },
      ];
      const targetVal = activeDateVal || 'all';
      elDatePills.innerHTML = items.map((it) =>
        '<button type="button" class="date-pill-btn' + (it.val === targetVal ? ' active' : '') +
        '" data-val="' + it.val + '">' + it.label + '</button>'
      ).join('');
    }

    function syncDatePills(dateVal) {
      const targetVal = dateVal || 'all';
      elDatePills.querySelectorAll('.date-pill-btn').forEach(b =>
        b.classList.toggle('active', b.dataset.val === targetVal)
      );
    }

    renderDatePills('');

    function createMetroDropdown(rootId, onChange) {
      const root = document.getElementById(rootId);
      const btn = root.querySelector('.metro-dd-btn');
      const labelEl = root.querySelector('.metro-dd-label');
      const opts = Array.from(root.querySelectorAll('.metro-dd-opt'));
      let value = root.dataset.value || '';

      function close() {
        root.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      }
      function open() {
        closeAllPopovers(root);
        root.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
      }
      function setValue(nextVal, emit, customLabel) {
        const match = opts.find(o => o.dataset.val === nextVal);
        if (match) {
          value = match.dataset.val;
          root.dataset.value = value;
          opts.forEach(o => o.classList.toggle('selected', o === match));
          labelEl.textContent = match.textContent;
        } else if (customLabel) {
          value = nextVal;
          root.dataset.value = value;
          opts.forEach(o => o.classList.remove('selected'));
          labelEl.textContent = customLabel;
        } else {
          value = opts[0] ? opts[0].dataset.val : '';
          root.dataset.value = value;
          opts.forEach((o, i) => o.classList.toggle('selected', i === 0));
          if (opts[0]) labelEl.textContent = opts[0].textContent;
        }
        if (emit && onChange) onChange(value);
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (root.classList.contains('open')) close(); else open();
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
          const sel = root.querySelector('.metro-dd-opt.selected') || opts[0];
          sel?.focus();
        } else if (e.key === 'Escape') {
          close();
        }
      });
      opts.forEach((opt, idx) => {
        opt.addEventListener('click', (e) => {
          e.stopPropagation();
          setValue(opt.dataset.val, true);
          close();
          btn.focus();
        });
        opt.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            opts[(idx + 1) % opts.length]?.focus();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            opts[(idx - 1 + opts.length) % opts.length]?.focus();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
            btn.focus();
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setValue(opt.dataset.val, true);
            close();
            btn.focus();
          }
        });
      });

      return {
        get value() { return value; },
        set value(v) { setValue(v, false); },
        setCustom(v, label) { setValue(v, false, label); },
        close,
      };
    }

    document.addEventListener('click', () => closeAllPopovers(null));

    function createMetroCalendar(onChange) {
      const root = document.getElementById('metro-cal');
      const btn = document.getElementById('metro-cal-btn');
      const labelEl = document.getElementById('metro-cal-label');
      const pop = document.getElementById('metro-cal-pop');
      const ymEl = document.getElementById('cal-ym');
      const daysEl = document.getElementById('cal-days');

      const now = new Date();
      let viewYear = now.getFullYear();
      let viewMonth = now.getMonth(); // 0..11
      let selectedDate = ''; // YYYY-MM-DD or ''

      function pad(n) { return String(n).padStart(2, '0'); }
      function fmtDate(y, m, d) { return y + '-' + pad(m + 1) + '-' + pad(d); }

      function updateLabel() {
        labelEl.textContent = selectedDate ? ('日期：' + selectedDate) : '日期：全部';
      }

      function renderMonth() {
        ymEl.textContent = viewYear + '年 ' + pad(viewMonth + 1) + '月';
        const todayStr = formatLocalDateOffset(0);
        const firstDay = new Date(viewYear, viewMonth, 1).getDay(); // 0=Sun
        const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
        const prevMonthLast = new Date(viewYear, viewMonth, 0).getDate();

        const cells = [];
        for (let i = firstDay - 1; i >= 0; i--) {
          const d = prevMonthLast - i;
          const dt = new Date(viewYear, viewMonth - 1, d);
          cells.push({ y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate(), other: true });
        }
        for (let d = 1; d <= daysInMonth; d++) {
          cells.push({ y: viewYear, m: viewMonth, d, other: false });
        }
        while (cells.length < 42) {
          const nextIdx = cells.length - (firstDay + daysInMonth) + 1;
          const dt = new Date(viewYear, viewMonth + 1, nextIdx);
          cells.push({ y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate(), other: true });
        }

        daysEl.innerHTML = cells.map(c => {
          const val = fmtDate(c.y, c.m, c.d);
          const cls = ['metro-cal-day'];
          if (c.other) cls.push('other-month');
          if (val === todayStr) cls.push('is-today');
          if (val === selectedDate) cls.push('selected');
          return '<button type="button" class="' + cls.join(' ') + '" data-date="' + val + '">' + c.d + '</button>';
        }).join('');

        daysEl.querySelectorAll('.metro-cal-day').forEach(el => {
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            setDate(el.dataset.date, true);
            close();
          });
        });
      }

      function open() {
        closeAllPopovers(root);
        if (selectedDate) {
          const parts = selectedDate.split('-').map(Number);
          if (parts.length === 3 && !Number.isNaN(parts[0])) {
            viewYear = parts[0];
            viewMonth = parts[1] - 1;
          }
        } else {
          const t = new Date();
          viewYear = t.getFullYear();
          viewMonth = t.getMonth();
        }
        renderMonth();
        root.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
      }

      function close() {
        root.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      }

      function setDate(val, emit) {
        selectedDate = val || '';
        updateLabel();
        if (emit && onChange) onChange(selectedDate);
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (root.classList.contains('open')) close(); else open();
      });
      pop.addEventListener('click', (e) => e.stopPropagation());

      document.getElementById('cal-prev-year').addEventListener('click', () => { viewYear -= 1; renderMonth(); });
      document.getElementById('cal-next-year').addEventListener('click', () => { viewYear += 1; renderMonth(); });
      document.getElementById('cal-prev-month').addEventListener('click', () => {
        viewMonth -= 1;
        if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
        renderMonth();
      });
      document.getElementById('cal-next-month').addEventListener('click', () => {
        viewMonth += 1;
        if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
        renderMonth();
      });
      document.getElementById('cal-today').addEventListener('click', () => {
        setDate(formatLocalDateOffset(0), true);
        close();
      });
      document.getElementById('cal-all').addEventListener('click', () => {
        setDate('', true);
        close();
      });

      updateLabel();
      return {
        get value() { return selectedDate; },
        set value(v) { setDate(v, false); },
        close,
      };
    }

    const elDate = createMetroCalendar((dateVal) => {
      syncDatePills(dateVal);
      loadProjects();
    });
    elDatePills.addEventListener('click', (e) => {
      const btn = e.target.closest('.date-pill-btn');
      if (!btn) return;
      const v = btn.dataset.val;
      elDate.value = v === 'all' ? '' : v;
      syncDatePills(elDate.value);
      loadProjects();
    });
    const elStatus = createMetroDropdown('dd-status', () => {
      loadProjects();
    });
    const elRequesterRoot = document.getElementById('dd-requester');
    const elRequesterMenu = document.getElementById('dd-requester-menu');
    const elRequesterBtn = elRequesterRoot.querySelector('.metro-dd-btn');
    const elRequesterLabel = elRequesterRoot.querySelector('.metro-dd-label');
    let selectedRequester = '';
    let requesterOptionsSig = '';

    function setRequesterValue(nextVal, emit) {
      selectedRequester = nextVal || '';
      elRequesterRoot.dataset.value = selectedRequester;
      const opts = Array.from(elRequesterMenu.querySelectorAll('.metro-dd-opt'));
      const matched = opts.find(o => o.dataset.val === selectedRequester) || opts[0];
      opts.forEach(o => o.classList.toggle('selected', o === matched));
      if (matched) elRequesterLabel.textContent = matched.textContent;
      if (emit) loadProjects();
    }
    elRequesterBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !elRequesterRoot.classList.contains('open');
      closeAllPopovers(elRequesterRoot);
      elRequesterRoot.classList.toggle('open', willOpen);
      elRequesterBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
    elRequesterMenu.addEventListener('click', (e) => {
      const opt = e.target.closest('.metro-dd-opt');
      if (!opt) return;
      e.stopPropagation();
      elRequesterRoot.classList.remove('open');
      elRequesterBtn.setAttribute('aria-expanded', 'false');
      setRequesterValue(opt.dataset.val || '', true);
    });
    function syncRequesterOptions(requesters) {
      if (!Array.isArray(requesters) || requesters.length === 0) return;
      const sig = requesters.map(r => r.id + ':' + r.displayName).join('|');
      if (sig === requesterOptionsSig) return;
      requesterOptionsSig = sig;
      elRequesterMenu.innerHTML =
        '<button type="button" class="metro-dd-opt' + (selectedRequester === '' ? ' selected' : '') + '" role="option" data-val="">需求方：全部</button>' +
        requesters.map(r =>
          '<button type="button" class="metro-dd-opt' + (selectedRequester === r.id ? ' selected' : '') +
          '" role="option" data-val="' + esc(r.id) + '">' + esc(r.displayName) + (r.role === 'owner' ? '' : ' (' + esc(r.role) + ')') + '</button>'
        ).join('');
      setRequesterValue(selectedRequester, false);
    }

    let toastTimer = null;
    function showToast(msg, kind) {
      elToast.textContent = msg;
      elToast.className = 'toast show ' + (kind || '');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { elToast.className = 'toast'; }, 2800);
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function initFromUrl() {
      const p = new URLSearchParams(location.search);
      elQ.value = p.get('q') || '';
      elStatus.value = p.get('status') || '';
      selectedRequester = p.get('requester') || '';
      const dateParam = p.get('date') || '';
      elDate.value = dateParam;
      syncDatePills(dateParam);
    }

    function syncUrl() {
      const p = new URLSearchParams();
      if (elQ.value.trim()) p.set('q', elQ.value.trim());
      if (elDate.value) p.set('date', elDate.value);
      if (elStatus.value) p.set('status', elStatus.value);
      if (selectedRequester) p.set('requester', selectedRequester);
      const qs = p.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
    }

    function safeHref(raw) {
      if (!raw || typeof raw !== 'string') return '';
      try {
        const u = new URL(raw, location.origin);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          return u.href;
        }
      } catch {}
      return '';
    }

    function safeDeepLink(raw) {
      if (!raw || typeof raw !== 'string') return '';
      try {
        const u = new URL(raw, location.origin);
        if (
          u.protocol === 'http:' ||
          u.protocol === 'https:' ||
          u.protocol === 'feishu:' ||
          u.protocol === 'lark:'
        ) {
          return u.href;
        }
      } catch {}
      return '';
    }

    function getAuthHeaders() {
      const h = { 'content-type': 'application/json' };
      try {
        const tok = localStorage.getItem('sa_api_token');
        if (tok) h['authorization'] = 'Bearer ' + tok;
      } catch {}
      return h;
    }

    function quickFilterStatus(statusVal) {
      elStatus.value = elStatus.value === statusVal ? '' : statusVal;
      loadProjects();
    }

    document.querySelector('.summary-grid')?.addEventListener('click', (e) => {
      const target = e.target.closest('[data-quick-status]');
      if (!target) return;
      const st = target.dataset.quickStatus;
      if (st) quickFilterStatus(st);
    });

    const COPY_ICON_SVG =
      '<svg viewBox="0 0 14 14" aria-hidden="true">' +
        '<path d="M5 4.5V1.5h7.5V9h-3" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="square" stroke-linejoin="miter"/>' +
        '<rect x="1.5" y="4.5" width="7.5" height="7.5" fill="none" stroke="currentColor" stroke-width="1.35"/>' +
      '</svg>';
    const COPIED_ICON_SVG =
      '<svg viewBox="0 0 14 14" aria-hidden="true">' +
        '<path d="M2.5 7.2L5.5 10.2L11.5 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" stroke-linejoin="miter"/>' +
      '</svg>';

    async function copyRunId(runId, btn) {
      try {
        await navigator.clipboard.writeText(runId);
        btn.innerHTML = COPIED_ICON_SVG;
        btn.classList.add('copied');
        showToast('已复制编号 ' + runId, 'ok');
        setTimeout(() => { btn.innerHTML = COPY_ICON_SVG; btn.classList.remove('copied'); }, 1500);
      } catch {
        showToast('复制失败，请手动选中复制', 'err');
      }
    }

    async function openFeishu(runId, target, btn) {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = '定位中...';
      try {
        const res = await fetch(BASE + '/api/dashboard/projects/' + encodeURIComponent(runId) + '/open-feishu', {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({ target })
        });
        const data = await res.json();
        const safeUrl = safeDeepLink(data.url);
        if (!res.ok || !safeUrl) {
          showToast(data.error || data.diagnostic || '无法定位飞书会话', 'err');
          return;
        }
        window.open(safeUrl, '_blank', 'noopener,noreferrer');
        showToast(data.source === 'lark_cli' ? '已通过 lark-cli 定位并打开飞书' : '已打开飞书会话', 'ok');
      } catch (e) {
        showToast('调用 lark-cli 定位失败', 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }

    // Metro modal workflow
    const modal = document.getElementById('modal');
    const modalTitle = document.getElementById('modal-title');
    const modalDesc = document.getElementById('modal-desc');
    const modalInput = document.getElementById('modal-input');
    const modalSubmit = document.getElementById('modal-submit');
    let pendingAction = null;

    function openModal(opts) {
      pendingAction = opts;
      modalTitle.textContent = opts.title;
      modalDesc.textContent = opts.desc;
      modalInput.value = '';
      modalInput.placeholder = opts.placeholder || '';
      modalInput.style.display = opts.showInput ? 'block' : 'none';
      modal.classList.add('open');
      if (opts.showInput) modalInput.focus();
    }

    document.getElementById('modal-cancel').addEventListener('click', () => {
      modal.classList.remove('open');
      pendingAction = null;
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) { modal.classList.remove('open'); pendingAction = null; }
    });
    modalSubmit.addEventListener('click', async () => {
      if (!pendingAction) return;
      const act = pendingAction;
      const val = modalInput.value.trim();
      if (act.requireInput && !val) {
        showToast('请先填写说明信息', 'err');
        return;
      }
      modal.classList.remove('open');
      pendingAction = null;
      if (act.inputMode === 'api_token') {
        try { localStorage.setItem('sa_api_token', val); } catch {}
        if (act.retryDecision) {
          await submitDecision(act.retryDecision.runId, act.retryDecision.decision, act.retryDecision.extra);
        }
        return;
      }
      await submitDecision(act.runId, act.decision, act.inputMode === 'repo' ? { repoUrl: val, feedback: val } : { feedback: val });
    });

    function triggerAction(runId, decision, label, needsInput, confirmText) {
      if (needsInput === 'feedback') {
        openModal({
          runId,
          decision,
          title: label + ' · ' + runId,
          desc: '请填写具体修改意见或重开原因，系统将立即驱动对应角色继续执行：',
          placeholder: '例如：请补充高并发压测指标与回滚方案...',
          showInput: true,
          requireInput: decision === 'rework',
          inputMode: 'feedback',
        });
        return;
      }
      if (needsInput === 'repo') {
        openModal({
          runId,
          decision,
          title: '启动研发 · ' + runId,
          desc: '可选填目标代码仓库（如 owner/repo 或 Git URL；若任务已有仓库可留空直接启动）：',
          placeholder: '例如：windless0530/super-agent',
          showInput: true,
          requireInput: false,
          inputMode: 'repo',
        });
        return;
      }
      if (confirmText) {
        openModal({
          runId,
          decision,
          title: label + ' · ' + runId,
          desc: confirmText,
          showInput: false,
          requireInput: false,
        });
        return;
      }
      void submitDecision(runId, decision, {});
    }

    async function submitDecision(runId, decision, extra) {
      try {
        const res = await fetch(BASE + '/api/dashboard/projects/' + encodeURIComponent(runId) + '/decision', {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({ decision, ...extra })
        });
        if (res.status === 401) {
          openModal({
            title: '需要访问令牌（API Token）',
            desc: '当前服务端启用了控制面鉴权，请输入 ~/.config/super-agent/api-token 中的令牌（将保存在本浏览器本地）：',
            placeholder: '粘贴 Bearer Token...',
            showInput: true,
            requireInput: true,
            inputMode: 'api_token',
            retryDecision: { runId, decision, extra },
          });
          return;
        }
        const data = await res.json();
        if (!res.ok) {
          showToast(data.error || ('操作失败 HTTP ' + res.status), 'err');
          return;
        }
        if ((decision === 'rework' || decision === 'reopen') && !(extra && extra.feedback)) {
          showToast('已通知 SA-先知：请在飞书原话题回复原因或修复建议（支持图片/PDF）', 'ok');
        } else {
          showToast('操作已生效：' + runId + ' → ' + (data.project?.status || ''), 'ok');
        }
        await loadProjects();
      } catch {
        showToast('网络请求失败', 'err');
      }
    }

    const expandedRunIds = new Set();
    const runMetricsCache = new Map();

    function fmtDur(ms) {
      const n = Math.max(0, Math.round(Number(ms) || 0));
      if (n === 0) return '0s';
      if (n < 1000) return n + 'ms';
      const sec = n / 1000;
      if (sec < 60) return sec.toFixed(sec < 10 ? 1 : 0) + 's';
      const totalSec = Math.round(sec);
      const mins = Math.floor(totalSec / 60);
      const remSec = totalSec % 60;
      if (mins < 60) return mins + 'm ' + String(remSec).padStart(2, '0') + 's';
      const hrs = Math.floor(mins / 60);
      const remMin = mins % 60;
      return hrs + 'h ' + String(remMin).padStart(2, '0') + 'm';
    }

    function fmtRate(rate) {
      if (rate === null || rate === undefined) return '--';
      return Number(rate).toFixed(1).replace(/\\.0$/, '') + '%';
    }

    function rateClass(rate) {
      if (rate === null || rate === undefined) return '';
      if (rate >= 95) return 'rate-ok';
      if (rate >= 80) return 'rate-warn';
      return 'rate-bad';
    }

    function fmtTokens(n) {
      const v = Number(n) || 0;
      if (v <= 0) return '0';
      if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
      if (v >= 1_000) return (v / 1_000).toFixed(1) + 'k';
      return String(v);
    }

    function renderToolTableHtml(tools, emptyText) {
      if (!tools || tools.length === 0) {
        return '<div class="m-empty">' + esc(emptyText || '暂无工具调用记录') + '</div>';
      }
      const rows = tools.map(t => {
        const isUnavail = t.durationUnavailable && t.durationMs === 0;
        const durCell = isUnavail
          ? '<span style="color:#6b778c" title="历史日志未记录单次工具耗时">未拆分</span>'
          : '<span class="m-dur-inline"><span class="m-dur-val">' + esc(fmtDur(t.durationMs)) + '</span><span class="m-mini-bar"><span class="m-mini-fill" style="width:' + Math.min(100, t.sharePct || 0) + '%"></span></span></span>';
        const tagsHtml = (t.toolsUsed && t.toolsUsed.length > 0)
          ? '<div class="m-tool-tags">' + t.toolsUsed.map(u => '<span class="m-tool-tag">' + esc(u) + '</span>').join('') + '</div>'
          : '';
        return '<tr>' +
          '<td class="name-cell" title="' + esc(t.label || t.name) + '"><span class="m-tool-name">' + esc(t.label || t.name) + '</span>' + tagsHtml + '</td>' +
          '<td class="num">' + esc(t.count) + '</td>' +
          '<td class="num">' + durCell + '</td>' +
        '</tr>';
      }).join('');
      return '<div class="m-table-wrap"><table class="m-table"><colgroup><col class="col-name"/><col class="col-cnt"/><col class="col-dur"/></colgroup><thead><tr>' +
        '<th>工具子调用</th><th class="num">调用次数</th><th class="num">总用时</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
    }

    function renderLlmTableHtml(items) {
      if (!items || items.length === 0) {
        return '<div class="m-empty">暂无 LLM 调用记录</div>';
      }
      const rows = items.map(it => {
        const title = it.label || it.name || it.roleLabel || it.role;
        return '<tr>' +
          '<td class="name-cell" title="' + esc(title) + '"><span class="m-llm-name">' + esc(title) + '</span></td>' +
          '<td class="num">' + esc(it.count) + '</td>' +
          '<td class="num"><span class="m-dur-inline"><span class="m-dur-val">' + esc(fmtDur(it.durationMs)) + '</span><span class="m-mini-bar"><span class="m-mini-fill llm" style="width:' + Math.min(100, it.sharePct || 0) + '%"></span></span></span></td>' +
        '</tr>';
      }).join('');
      return '<div class="m-table-wrap"><table class="m-table"><colgroup><col class="col-name"/><col class="col-cnt"/><col class="col-dur"/></colgroup><thead><tr>' +
        '<th>LLM 子调用</th><th class="num">调用次数</th><th class="num">总用时</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
    }

    function renderOtherTableHtml(items) {
      if (!items || items.length === 0) {
        return '<div class="m-empty">暂无其它操作记录</div>';
      }
      const rows = items.map(it => {
        const title = it.label || it.name;
        return '<tr>' +
          '<td class="name-cell" title="' + esc(title) + '"><span class="m-llm-name">' + esc(title) + '</span></td>' +
          '<td class="num">' + esc(it.count) + '</td>' +
          '<td class="num"><span class="m-dur-inline"><span class="m-dur-val">' + esc(fmtDur(it.durationMs)) + '</span><span class="m-mini-bar"><span class="m-mini-fill other" style="width:' + Math.min(100, it.sharePct || 0) + '%"></span></span></span></td>' +
        '</tr>';
      }).join('');
      return '<div class="m-table-wrap"><table class="m-table"><colgroup><col class="col-name"/><col class="col-cnt"/><col class="col-dur"/></colgroup><thead><tr>' +
        '<th>其它子操作</th><th class="num">调用次数</th><th class="num">总用时</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
    }

    function renderCategoryCardsHtml(cats, totalDurMs) {
      const llm = cats.llm;
      const tool = cats.tool;
      const other = cats.other;
      const toolDurLabel = tool.count > 0 && tool.durationMs === 0 ? '历史汇总' : fmtDur(tool.durationMs);
      return '<div class="m-cat-grid">' +
        '<div class="m-cat-card cat-llm">' +
          '<div class="m-cat-top"><span class="m-cat-name">LLM 调用</span><span class="m-cat-share">占比 ' + esc(llm.sharePct) + '%</span></div>' +
          '<div class="m-cat-dur">' + esc(fmtDur(llm.durationMs)) + '</div>' +
          '<div class="m-cat-meta">' +
            '<span>次数 <strong>' + esc(llm.count) + '</strong></span>' +
            '<span>均耗时 <strong>' + esc(fmtDur(llm.avgDurationMs)) + '</strong></span>' +
            '<span>成功率 <strong class="' + rateClass(llm.successRate) + '">' + esc(fmtRate(llm.successRate)) + '</strong></span>' +
            (llm.totalTokens > 0 ? '<span>Tokens <strong>' + esc(fmtTokens(llm.totalTokens)) + '</strong></span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="m-cat-card cat-tool">' +
          '<div class="m-cat-top"><span class="m-cat-name">工具调用</span><span class="m-cat-share">占比 ' + esc(tool.sharePct) + '%</span></div>' +
          '<div class="m-cat-dur">' + esc(toolDurLabel) + '</div>' +
          '<div class="m-cat-meta">' +
            '<span>总次数 <strong>' + esc(tool.count) + '</strong></span>' +
            '<span>均耗时 <strong>' + esc(tool.count > 0 && tool.durationMs === 0 ? '--' : fmtDur(tool.avgDurationMs)) + '</strong></span>' +
            '<span>成功率 <strong class="' + rateClass(tool.successRate) + '">' + esc(fmtRate(tool.successRate)) + '</strong></span>' +
          '</div>' +
        '</div>' +
        '<div class="m-cat-card cat-other">' +
          '<div class="m-cat-top"><span class="m-cat-name">其它操作</span><span class="m-cat-share">占比 ' + esc(other.sharePct) + '%</span></div>' +
          '<div class="m-cat-dur">' + esc(fmtDur(other.durationMs)) + '</div>' +
          '<div class="m-cat-meta">' +
            '<span>总次数 <strong>' + esc(other.count) + '</strong></span>' +
            '<span>均耗时 <strong>' + esc(fmtDur(other.avgDurationMs)) + '</strong></span>' +
            '<span>成功率 <strong class="' + rateClass(other.successRate) + '">' + esc(fmtRate(other.successRate)) + '</strong></span>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="m-dist-wrap">' +
        '<div class="m-dist-bar">' +
          '<div class="ms-seg-llm" style="width:' + esc(llm.sharePct) + '%"></div>' +
          '<div class="ms-seg-tool" style="width:' + esc(tool.sharePct) + '%"></div>' +
          '<div class="ms-seg-other" style="width:' + esc(other.sharePct) + '%"></div>' +
        '</div>' +
        '<div class="m-dist-legend">' +
          '<span><span class="ms-dot ms-dot-llm"></span> LLM ' + esc(fmtDur(llm.durationMs)) + ' (' + esc(llm.sharePct) + '%)</span>' +
          '<span><span class="ms-dot ms-dot-tool"></span> 工具 ' + esc(toolDurLabel) + ' (' + esc(tool.sharePct) + '%)</span>' +
          '<span><span class="ms-dot ms-dot-other"></span> 其它 ' + esc(fmtDur(other.durationMs)) + ' (' + esc(other.sharePct) + '%)</span>' +
          '<span style="margin-left:auto;color:#6b778c">有效总计 ' + esc(fmtDur(totalDurMs)) + ' · 不含等待人工时间</span>' +
        '</div>' +
      '</div>';
    }

    function renderGlobalMetricsStrip(ms) {
      const strip = document.getElementById('metrics-strip');
      if (!strip || !ms) return;
      document.getElementById('ms-total-dur').textContent = fmtDur(ms.totalActiveDurationMs) + ' (' + ms.totalRunsWithMetrics + ' 项)';
      document.getElementById('ms-llm-stat').textContent =
        ms.categories.llm.count + '次 · ' + fmtDur(ms.categories.llm.durationMs) + ' · ' + fmtRate(ms.categories.llm.successRate);
      document.getElementById('ms-tool-stat').textContent =
        ms.categories.tool.count + '次' +
        (ms.categories.tool.durationMs > 0 ? ' · ' + fmtDur(ms.categories.tool.durationMs) : '') +
        ' · ' + fmtRate(ms.categories.tool.successRate);
      document.getElementById('ms-other-stat').textContent =
        ms.categories.other.count + '次 · ' + fmtDur(ms.categories.other.durationMs) + ' · ' + fmtRate(ms.categories.other.successRate);

      document.getElementById('ms-seg-llm').style.width = (ms.categories.llm.sharePct || 0) + '%';
      document.getElementById('ms-seg-tool').style.width = (ms.categories.tool.sharePct || 0) + '%';
      document.getElementById('ms-seg-other').style.width = (ms.categories.other.sharePct || 0) + '%';

      const body = document.getElementById('metrics-strip-body');
      if (body) {
        body.innerHTML =
          renderCategoryCardsHtml(ms.categories, ms.totalActiveDurationMs) +
          '<div class="m-sub-grid">' +
            '<div class="m-sub-panel">' +
              '<div class="m-sub-title"><span>工具调用细分（各工具次数与总用时）</span><span class="m-sub-hint">共 ' + esc(ms.categories.tool.count) + ' 次 · ' + esc(fmtDur(ms.categories.tool.durationMs)) + '</span></div>' +
              renderToolTableHtml(ms.topTools, '当前筛选范围内暂无工具调用数据') +
            '</div>' +
            '<div class="m-sub-stack">' +
              '<div class="m-sub-panel">' +
                '<div class="m-sub-title"><span>LLM 调用细分（各子调用次数与总用时）</span><span class="m-sub-hint">共 ' + esc(ms.categories.llm.count) + ' 次 · Tokens ' + esc(fmtTokens(ms.totalTokens)) + '</span></div>' +
                renderLlmTableHtml(ms.llmByRole) +
              '</div>' +
              '<div class="m-sub-panel">' +
                '<div class="m-sub-title"><span>其它操作细分（各项操作次数与总用时）</span><span class="m-sub-hint">共 ' + esc(ms.categories.other.count) + ' 次 · ' + esc(fmtDur(ms.categories.other.durationMs)) + '</span></div>' +
                renderOtherTableHtml(ms.otherBreakdown) +
              '</div>' +
            '</div>' +
          '</div>';
      }
    }

    document.getElementById('metrics-strip-head')?.addEventListener('click', () => {
      const strip = document.getElementById('metrics-strip');
      const btn = document.getElementById('ms-toggle-btn');
      if (!strip || !btn) return;
      const isOpen = strip.classList.toggle('open');
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      btn.textContent = isOpen ? '收起跨任务分类汇总 ▴' : '展开跨任务分类汇总 ▾';
    });

    function renderRunDetailInner(m) {
      if (!m || m.totalCalls === 0) {
        return '<div class="detail-drawer"><div class="m-empty">该任务暂无耗时打点记录（新执行任务将自动实时采集）。</div></div>';
      }
      const sourceBadges = [];
      if (m.hasLiveData) sourceBadges.push('<span class="m-badge live">实时打点</span>');
      if (m.hasBackfillData) sourceBadges.push('<span class="m-badge backfill">历史日志回补</span>');
      sourceBadges.push('<span class="m-badge">不含人工等待</span>');
      sourceBadges.push('<span class="m-badge total">有效总耗时 ' + esc(fmtDur(m.totalActiveDurationMs)) + '</span>');

      return '<div class="detail-drawer">' +
        '<div class="detail-head">' +
          '<div class="detail-title">' +
            '<span>任务耗时详情 · ' + esc(m.runId) + '</span>' +
            '<span style="font-weight:400;font-size:12px;color:#52607a">共 ' + esc(m.totalCalls) + ' 次操作 · 综合成功率 <strong class="' + rateClass(m.overallSuccessRate) + '">' + esc(fmtRate(m.overallSuccessRate)) + '</strong>' + (m.totalTokens > 0 ? ' · Tokens ' + esc(fmtTokens(m.totalTokens)) : '') + '</span>' +
          '</div>' +
          '<div class="detail-badges">' + sourceBadges.join('') + '</div>' +
        '</div>' +
        renderCategoryCardsHtml(m.categories, m.totalActiveDurationMs) +
        '<div class="m-sub-grid">' +
          '<div class="m-sub-panel">' +
            '<div class="m-sub-title"><span>工具调用细分（各工具次数与总用时）</span><span class="m-sub-hint">共 ' + esc(m.categories.tool.count) + ' 次 · ' + esc(fmtDur(m.categories.tool.durationMs)) + '</span></div>' +
            renderToolTableHtml(m.toolBreakdown, '本任务暂无工具调用明细') +
          '</div>' +
          '<div class="m-sub-stack">' +
            '<div class="m-sub-panel">' +
              '<div class="m-sub-title"><span>LLM 调用细分（各子调用次数与总用时）</span><span class="m-sub-hint">共 ' + esc(m.categories.llm.count) + ' 次 · ' + esc(fmtDur(m.categories.llm.durationMs)) + '</span></div>' +
              renderLlmTableHtml(m.llmBreakdown) +
            '</div>' +
            '<div class="m-sub-panel">' +
              '<div class="m-sub-title"><span>其它操作细分（各项操作次数与总用时）</span><span class="m-sub-hint">共 ' + esc(m.categories.other.count) + ' 次 · ' + esc(fmtDur(m.categories.other.durationMs)) + '</span></div>' +
              renderOtherTableHtml(m.otherBreakdown) +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    }

    async function fetchAndRenderRunDetail(runId, forceRefresh) {
      const cell = elBody.querySelector('tr.detail-row[data-detail-for="' + CSS.escape(runId) + '"] > td');
      if (!cell) return;
      if (!forceRefresh && runMetricsCache.has(runId)) {
        cell.innerHTML = renderRunDetailInner(runMetricsCache.get(runId));
        return;
      }
      cell.innerHTML = '<div class="detail-drawer"><div class="m-empty">正在加载任务耗时明细...</div></div>';
      try {
        const res = await fetch(BASE + '/api/dashboard/projects/' + encodeURIComponent(runId) + '/metrics');
        if (!res.ok) {
          cell.innerHTML = '<div class="detail-drawer"><div class="m-empty">耗时明细加载失败（HTTP ' + res.status + '）</div></div>';
          return;
        }
        const data = await res.json();
        runMetricsCache.set(runId, data.metrics);
        const latestCell = elBody.querySelector('tr.detail-row[data-detail-for="' + CSS.escape(runId) + '"] > td');
        if (latestCell) latestCell.innerHTML = renderRunDetailInner(data.metrics);
      } catch {
        cell.innerHTML = '<div class="detail-drawer"><div class="m-empty">耗时明细加载异常</div></div>';
      }
    }

    function toggleRunDetail(runId) {
      const row = elBody.querySelector('tr.task-row[data-run-id="' + CSS.escape(runId) + '"]');
      if (!row) return;
      const existingDetail = elBody.querySelector('tr.detail-row[data-detail-for="' + CSS.escape(runId) + '"]');
      if (expandedRunIds.has(runId)) {
        expandedRunIds.delete(runId);
        row.classList.remove('expanded');
        if (existingDetail) existingDetail.remove();
        return;
      }
      expandedRunIds.add(runId);
      row.classList.add('expanded');
      if (!existingDetail) {
        const detailTr = document.createElement('tr');
        detailTr.className = 'detail-row';
        detailTr.dataset.detailFor = runId;
        detailTr.innerHTML = '<td colspan="5"></td>';
        row.insertAdjacentElement('afterend', detailTr);
      }
      // Instant 0ms render when pre-hydrated in cache; fallback fetch only on cache miss
      void fetchAndRenderRunDetail(runId, false);
    }

    elBody.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (btn) {
        const act = btn.dataset.act;
        const runId = btn.dataset.runId || '';
        if (act === 'copy') {
          void copyRunId(runId, btn);
        } else if (act === 'feishu') {
          void openFeishu(runId, btn.dataset.target || 'thread', btn);
        } else if (act === 'decision') {
          triggerAction(
            runId,
            btn.dataset.decision || '',
            btn.dataset.label || '',
            btn.dataset.needsInput || '',
            btn.dataset.confirmText || '',
          );
        }
        return;
      }
      if (e.target.closest('a, button, input, textarea, select')) return;
      const taskRow = e.target.closest('tr.task-row[data-run-id]');
      if (taskRow && taskRow.dataset.runId) {
        toggleRunDetail(taskRow.dataset.runId);
      }
    });

    function renderSummary(s) {
      const total = s.total || 0;
      document.getElementById('kpi-total').textContent = total;
      document.getElementById('dist-delivered').textContent = s.delivered;
      document.getElementById('dist-pending').textContent = s.pendingAcceptance;
      document.getElementById('dist-active').textContent = s.active;
      document.getElementById('dist-failed').textContent = s.failed;

      const pct = (v) => total > 0 ? ((v / total) * 100).toFixed(2) + '%' : '0%';
      document.getElementById('seg-delivered').style.width = pct(s.delivered);
      document.getElementById('seg-pending').style.width = pct(s.pendingAcceptance);
      document.getElementById('seg-active').style.width = pct(s.active);
      document.getElementById('seg-failed').style.width = pct(s.failed);

      document.getElementById('kpi-pending').textContent = s.pendingAcceptance;
      document.getElementById('bd-res-pending').textContent = s.breakdown.researchPending;
      document.getElementById('bd-dev-pending').textContent = s.breakdown.devPending;

      document.getElementById('kpi-active').textContent = s.active;
      document.getElementById('bd-clarify').textContent = s.breakdown.waitingClarify;
      document.getElementById('bd-researching').textContent = s.breakdown.researching;
      document.getElementById('bd-developing').textContent = s.breakdown.developing;

      document.getElementById('kpi-archived').textContent = s.archived;
      document.getElementById('bd-delivered').textContent = s.delivered;
      document.getElementById('bd-failed').textContent = s.failed;
    }

    let activeLoadController = null;

    function applyProjectsPayload(data, refreshOpenDetails) {
      if (!data) return;
      if (data.runMetricsById && typeof data.runMetricsById === 'object') {
        for (const [rid, rm] of Object.entries(data.runMetricsById)) {
          if (rm) runMetricsCache.set(rid, rm);
        }
      }
      if (data.summary) renderSummary(data.summary);
      if (data.metricsSummary) renderGlobalMetricsStrip(data.metricsSummary);
      if (data.requesters) syncRequesterOptions(data.requesters);
      document.getElementById('tel-rss').textContent = (data.memoryRssMb ?? '--') + ' MB';
      document.getElementById('tel-bots').textContent = (data.botsOnline ?? '--') + ' / ' + (data.botsTotal ?? 6);

      const items = data.projects || [];
      elCount.innerHTML = '显示 <strong>' + items.length + '</strong> / ' + (data.totalCount ?? items.length) + ' 项';

      if (items.length === 0) {
        elBody.innerHTML = '<tr><td colspan="5" class="empty-row">当前筛选条件下暂无匹配项目</td></tr>';
        return;
      }

      elBody.innerHTML = items.map(item => {
        const artifacts = [];
        if (item.requester && item.requester.displayName) {
          const r = item.requester;
          const initial = esc((r.displayName || '?').slice(0, 1).toUpperCase());
          const avatarSrc = r.avatarUrl
            ? (r.avatarUrl.startsWith('/') ? BASE + r.avatarUrl : safeHref(r.avatarUrl))
            : '';
          const avatarHtml = avatarSrc
            ? '<img class="req-avatar" src="' + esc(avatarSrc) + '" alt="' + esc(r.displayName) + '" width="18" height="18" loading="lazy" decoding="async" />'
            : '<span class="req-avatar-fallback' + (r.isExternal ? ' ext' : '') + '">' + initial + '</span>';
          const roleSuffix = r.role && r.role !== 'owner'
            ? '<span class="req-role-tag">' + esc(r.role) + '</span>'
            : '';
          artifacts.push(
            '<span class="req-chip" title="需求方：' + esc(r.displayName) + '">' +
              avatarHtml + '<span>' + esc(r.displayName) + '</span>' + roleSuffix +
            '</span>',
          );
        }
        const previewHref = safeHref(item.previewUrl);
        if (previewHref) {
          artifacts.push('<a class="art-btn preview" target="_blank" rel="noopener noreferrer" href="' + esc(previewHref) + '">体验环境</a>');
        }
        const specHref = safeHref(item.specDocUrl);
        if (specHref) {
          artifacts.push('<a class="art-btn" target="_blank" rel="noopener noreferrer" href="' + esc(specHref) + '">Spec</a>');
        }
        const researchHref = safeHref(item.researchDocUrl);
        if (researchHref) {
          artifacts.push('<a class="art-btn" target="_blank" rel="noopener noreferrer" href="' + esc(researchHref) + '">方案</a>');
        }
        const acceptanceHref = safeHref(item.acceptanceDocUrl);
        if (acceptanceHref) {
          artifacts.push('<a class="art-btn" target="_blank" rel="noopener noreferrer" href="' + esc(acceptanceHref) + '">验收报告</a>');
        }
        if (item.hasThreadA) {
          artifacts.push('<button type="button" class="art-btn feishu" data-act="feishu" data-run-id="' + esc(item.runId) + '" data-target="thread">追问先知</button>');
        }
        if (item.metricsPreview && item.metricsPreview.hasData) {
          artifacts.push(
            '<span class="dur-chip" title="有效执行总耗时（不含人工等待）｜LLM ' + esc(item.metricsPreview.llmCount) + '次 / 工具 ' + esc(item.metricsPreview.toolCount) + '次 / 其它 ' + esc(item.metricsPreview.otherCount) + '次">⏱ ' + esc(fmtDur(item.metricsPreview.totalActiveDurationMs)) + '</span>',
          );
        }
        if (item.hasWorkerGroup) {
          artifacts.push('<button type="button" class="art-btn feishu" data-act="feishu" data-run-id="' + esc(item.runId) + '" data-target="group">跟进群</button>');
        }

        const pipeNodes = item.progressNodes || [];
        const pipeIcon = (state) => {
          if (state === 'done') {
            return '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.2L4.8 9L10 3.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter"/></svg>';
          }
          if (state === 'failed') {
            return '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 2.6L9.4 9.4M9.4 2.6L2.6 9.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square"/></svg>';
          }
          if (state === 'active' || state === 'waiting') {
            return '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="3" y="3" width="6" height="6" fill="currentColor"/></svg>';
          }
          return '';
        };
        const segState = (leftNode, rightNode) => {
          if (!leftNode || !rightNode) return 'empty';
          if (leftNode.state === 'failed' && rightNode.state === 'failed') return 'failed';
          if (leftNode.state === 'done' && rightNode.state !== 'pending') return 'done';
          return '';
        };
        const pipeHtml = pipeNodes.map((n, idx) => {
          const leftCls = idx === 0 ? 'empty' : segState(pipeNodes[idx - 1], n);
          const rightCls = idx === pipeNodes.length - 1 ? 'empty' : segState(n, pipeNodes[idx + 1]);
          return '<div class="pipe-step ' + esc(n.state) + '">' +
            '<div class="pipe-track">' +
              '<span class="pipe-seg ' + leftCls + '"></span>' +
              '<span class="pipe-box">' + pipeIcon(n.state) + '</span>' +
              '<span class="pipe-seg ' + rightCls + '"></span>' +
            '</div>' +
            '<span class="pipe-label">' + esc(n.label) + '</span>' +
          '</div>';
        }).join('');

        const actionsHtml = (item.actions || []).map(a =>
          '<button type="button" class="act-btn ' + esc(a.tone) +
          '" data-act="decision" data-run-id="' + esc(item.runId) +
          '" data-decision="' + esc(a.decision) +
          '" data-label="' + esc(a.label) +
          '" data-needs-input="' + esc(a.needsInput || '') +
          '" data-confirm-text="' + esc(a.confirmText || '') +
          '">' + esc(a.label) + '</button>'
        ).join('');

        const isExpanded = expandedRunIds.has(item.runId);
        const mainRow = '<tr class="task-row' + (isExpanded ? ' expanded' : '') + '" data-run-id="' + esc(item.runId) + '">' +
          '<td>' +
            '<div class="proj-top">' +
              '<span class="run-id-group"><span class="run-id-text">' + esc(item.runId) + '</span><button type="button" class="btn-copy" data-act="copy" data-run-id="' + esc(item.runId) + '" title="复制编号" aria-label="复制编号">' + COPY_ICON_SVG + '</button></span>' +
              '<span class="proj-name" title="' + esc(item.projectName) + '">' + esc(item.projectName) + '</span>' +
            '</div>' +
            (artifacts.length > 0 ? '<div class="artifact-row">' + artifacts.join('') + '</div>' : '') +
          '</td>' +
          '<td><div class="time-date">' + esc(item.startDate) + '</div><div class="time-clock">' + esc(item.startTime) + '</div></td>' +
          '<td><span class="status-tag st-' + esc(item.status) + '">' + esc(item.status) + '</span></td>' +
          '<td><div class="pipeline">' + pipeHtml + '</div></td>' +
          '<td><div class="action-group">' + actionsHtml + '</div></td>' +
        '</tr>';
        if (!isExpanded) return mainRow;
        const cached = runMetricsCache.get(item.runId);
        return mainRow +
          '<tr class="detail-row" data-detail-for="' + esc(item.runId) + '"><td colspan="5">' +
            (cached ? renderRunDetailInner(cached) : '<div class="detail-drawer"><div class="m-empty">正在加载任务耗时明细...</div></div>') +
          '</td></tr>';
      }).join('');

      if (refreshOpenDetails) {
        for (const openId of expandedRunIds) {
          if (items.some(it => it.runId === openId)) {
            void fetchAndRenderRunDetail(openId, true);
          }
        }
      }
    }

    async function loadProjects() {
      syncUrl();
      if (activeLoadController) {
        activeLoadController.abort();
      }
      const controller = new AbortController();
      activeLoadController = controller;

      const p = new URLSearchParams();
      if (elQ.value.trim()) p.set('q', elQ.value.trim());
      if (elDate.value) p.set('date', elDate.value);
      if (elStatus.value) p.set('status', elStatus.value);
      if (selectedRequester) p.set('requester', selectedRequester);

      let data;
      try {
        const res = await fetch(
          BASE + '/api/dashboard/projects' + (p.toString() ? '?' + p.toString() : ''),
          { signal: controller.signal },
        );
        if (!res.ok) return;
        data = await res.json();
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        return;
      } finally {
        if (activeLoadController === controller) {
          activeLoadController = null;
        }
      }

      applyProjectsPayload(data, true);
    }

    let searchDebounce = null;
    elQ.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(loadProjects, 220);
    });
    elQ.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadProjects(); });
    document.getElementById('btn-reset').addEventListener('click', () => {
      elQ.value = '';
      elDate.value = '';
      syncDatePills('');
      elStatus.value = '';
      setRequesterValue('', false);
      loadProjects();
    });

    function updateLiveClock() {
      const el = document.getElementById('hero-clock');
      if (!el) return;
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
      const offsetMin = -now.getTimezoneOffset();
      const sign = offsetMin >= 0 ? '+' : '-';
      const absMin = Math.abs(offsetMin);
      const utcOffset = 'UTC' + sign + pad(Math.floor(absMin / 60)) + ':' + pad(absMin % 60);
      const dateTime =
        now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' +
        pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
      el.textContent = tzName + ' (' + utcOffset + ') · ' + dateTime;
    }

    updateLiveClock();
    setInterval(() => {
      updateLiveClock();
      const todayKey = formatLocalDateOffset(0);
      if (todayKey !== lastRenderedToday) {
        renderDatePills(elDate.value);
      }
    }, 1000);
    initFromUrl();
    if (window.__SA_INIT__) {
      const initPayload = window.__SA_INIT__;
      delete window.__SA_INIT__;
      applyProjectsPayload(initPayload, false);
    } else {
      loadProjects();
    }

    // Real-time push via SSE so Feishu card/text actions or other tabs reflect within <0.5s
    let sseSource = null;
    let sseReloadTimer = null;
    function scheduleSseReload() {
      if (document.hidden) return;
      clearTimeout(sseReloadTimer);
      sseReloadTimer = setTimeout(() => {
        runMetricsCache.clear();
        void loadProjects();
      }, 80);
    }
    function connectSse() {
      if (typeof EventSource === 'undefined') return;
      try {
        if (sseSource) { sseSource.close(); sseSource = null; }
        sseSource = new EventSource(BASE + '/api/dashboard/events');
        sseSource.addEventListener('state', scheduleSseReload);
      } catch {
        // Fallback polling below keeps Dashboard functional if EventSource is blocked
      }
    }
    // Defer SSE slightly so it never competes with initial synchronous paint
    setTimeout(connectSse, 120);

    // Safety-net background poll (30s) in case a proxy drops SSE
    setInterval(() => {
      if (!document.hidden) void loadProjects();
    }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        const todayKey = formatLocalDateOffset(0);
        if (todayKey !== lastRenderedToday) renderDatePills(elDate.value);
        void loadProjects();
        if (sseSource && sseSource.readyState === 2) connectSse();
      }
    });
    window.addEventListener('pagehide', () => {
      if (sseSource) { sseSource.close(); sseSource = null; }
    });
  </script>
</body>
</html>`;
}
