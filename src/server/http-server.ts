import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentSnapshot } from "../agents/types.js";
import type { DocCommentEditService } from "../channels/feishu/doc-edit-tools.js";
import type {
  FeishuChannel,
  FeishuInboundEvent,
} from "../channels/feishu/feishu-channel.js";
import type { LarkCliClient } from "../channels/feishu/lark-cli-client.js";
import type { IntentCatalog } from "../config/intents.js";
import { ALL_ROLES, type RoleName, type RuntimeConfig } from "../config/schema.js";
import type { UserDirectory } from "../config/users.js";
import type { Semaphore } from "../runtime/semaphore.js";
import { resolveInsideWorkspace } from "../runtime/tool-registry.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import type { MetricsStore } from "../store/metrics-store.js";
import type {
  ControlCommandType,
  SqliteStore,
  StageDecisionKind,
  WorkflowKind,
} from "../store/sqlite-store.js";
import {
  computeDashboardSummary,
  FALLBACK_BANNER_SVG,
  FALLBACK_FAVICON_SVG,
  mapRunToDashboardDTO,
  minifyDashboardShell,
  renderDashboardHtml,
  serializeSafeInlineJson,
} from "./dashboard.js";

interface CompressedEntry {
  etag: string;
  raw: Buffer;
  gzip: Buffer;
  br: Buffer;
}

interface CachedStaticAsset {
  buf: Buffer;
  contentType: string;
  etag: string;
  mtimeMs: number;
  checkedAt: number;
}

function buildCompressedEntry(body: string | Buffer): CompressedEntry {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const etag = `"${crypto.createHash("sha1").update(raw).digest("hex").slice(0, 16)}"`;
  const br = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  });
  const gzip = zlib.gzipSync(raw, { level: 6 });
  return { etag, raw, gzip, br };
}

export interface WorkerRuntimeTelemetry {
  uptimeSec: number;
  memory: {
    rssMb: number;
    heapUsedMb: number;
    limitMb: number;
  };
  concurrency: {
    activeWorkflows: number;
    maxWorkflows: number;
    activeCliSubprocesses: number;
    maxCliSubprocesses: number;
  };
  bots: Record<
    string,
    {
      appId: string;
      openId: string;
      displayName: string;
      connected: boolean;
      cardCallbackReady: boolean;
    }
  >;
  defaultHarness: string;
  agents: AgentSnapshot[];
}

export interface HttpServerDeps {
  config: RuntimeConfig;
  store: SqliteStore;
  metricsStore?: MetricsStore;
  skillCatalog: HostSkillCatalog;
  intentCatalog?: IntentCatalog;
  userDirectory?: UserDirectory;
  larkCli?: LarkCliClient;
  agentRegistry?: AgentRegistry;
  feishuChannel?: FeishuChannel;
  commentService?: DocCommentEditService;
  workflowSemaphore?: Semaphore;
  cliSemaphore?: Semaphore;
}

const SAFE_PREFIX_RE = /^\/[a-zA-Z0-9/_-]*$/;
const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

function timingSafeTokenEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isProxiedRequest(req: http.IncomingMessage): boolean {
  return Boolean(
    req.headers["x-forwarded-for"] ||
      req.headers["x-real-ip"] ||
      req.headers["x-forwarded-host"] ||
      req.headers["forwarded"],
  );
}

function extractRequestToken(req: http.IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const alt = req.headers["x-api-token"];
  if (typeof alt === "string") {
    return alt.trim();
  }
  return "";
}

export class SuperAgentHttpServer {
  private server: http.Server | null = null;
  private readonly startedAt = Date.now();
  private readonly apiToken: string | null;
  private readonly sseClients = new Set<http.ServerResponse>();
  private sseWatchTimer: ReturnType<typeof setInterval> | null = null;
  private ssePingTimer: ReturnType<typeof setInterval> | null = null;
  private lastDashboardFp = "";
  private readonly htmlShellCache = new Map<string, { prefix: string; suffix: string }>();
  private readonly responseCache = new Map<string, { version: string; entry: CompressedEntry }>();
  private readonly assetCache = new Map<string, CachedStaticAsset>();
  private cachedAssetVersion: { value: string; checkedAt: number } | null = null;
  private cachedDashVer: {
    dbVerKey: string;
    checkedAt: number;
    value: {
      version: string;
      rt: ReturnType<SuperAgentHttpServer["readWorkerTelemetry"]>;
      botsOnline: number;
      botsTotal: number;
    };
  } | null = null;

  constructor(private readonly deps: HttpServerDeps) {
    this.apiToken = this.loadApiToken();
  }

  private ensureSseTimers(): void {
    if (!this.sseWatchTimer) {
      this.lastDashboardFp = this.deps.store.getDashboardStateFingerprint();
      this.sseWatchTimer = setInterval(() => {
        if (this.sseClients.size === 0) return;
        try {
          const nextFp = this.deps.store.getDashboardStateFingerprint();
          if (nextFp !== this.lastDashboardFp) {
            this.lastDashboardFp = nextFp;
            this.broadcastSseEvent("state", { fp: nextFp, ts: Date.now() });
          }
        } catch {
          // ignore transient SQLite read errors during shutdown
        }
      }, 400);
      this.sseWatchTimer.unref?.();
    }
    if (!this.ssePingTimer) {
      this.ssePingTimer = setInterval(() => {
        for (const client of this.sseClients) {
          try {
            client.write(`: ping ${Date.now()}\n\n`);
          } catch {
            this.sseClients.delete(client);
          }
        }
      }, 25_000);
      this.ssePingTimer.unref?.();
    }
  }

  private maybeStopSseTimers(): void {
    if (this.sseClients.size > 0) return;
    if (this.sseWatchTimer) {
      clearInterval(this.sseWatchTimer);
      this.sseWatchTimer = null;
    }
    if (this.ssePingTimer) {
      clearInterval(this.ssePingTimer);
      this.ssePingTimer = null;
    }
  }

  private broadcastSseEvent(eventName: string, data: Record<string, unknown>): void {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
    this.maybeStopSseTimers();
  }

  notifyDashboardChanged(): void {
    this.cachedDashVer = null;
    this.responseCache.clear();
    if (this.sseClients.size === 0) return;
    try {
      const nextFp = this.deps.store.getDashboardStateFingerprint();
      this.lastDashboardFp = nextFp;
      this.broadcastSseEvent("state", { fp: nextFp, ts: Date.now() });
    } catch {
      // ignore
    }
  }

  private loadApiToken(): string | null {
    const envToken = process.env.SUPER_AGENT_API_TOKEN?.trim();
    if (envToken) return envToken;
    const tokenFile = this.deps.config.server.api_token_file;
    if (tokenFile && fs.existsSync(tokenFile)) {
      try {
        const content = fs.readFileSync(tokenFile, "utf8").trim();
        if (content) return content;
      } catch {
        // ignore unreadable token file
      }
    }
    return null;
  }

  private baseSecurityHeaders(isHtml = false): Record<string, string> {
    const headers: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    };
    if (isHtml) {
      headers["content-security-policy"] = DASHBOARD_CSP;
    }
    return headers;
  }

  /**
   * Authorizes control-plane / mutating endpoints:
   * - If an API token is configured, requires a matching Bearer / X-API-Token header.
   * - If no token is configured and the request is proxied or non-loopback:
   *   - strict=true (RCE/replay/control-plane routes): fail-closed 403.
   *   - strict=false (Dashboard UI decision actions): allowed only if no token configured.
   */
  private authorizeControlPlane(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    strict: boolean,
  ): boolean {
    if (this.apiToken) {
      const provided = extractRequestToken(req);
      if (!provided || !timingSafeTokenEquals(this.apiToken, provided)) {
        this.sendJson(res, 401, {
          ok: false,
          error: "Unauthorized: valid Bearer token required",
        });
        return false;
      }
      return true;
    }

    if (strict && (isProxiedRequest(req) || !isLoopbackAddress(req.socket.remoteAddress))) {
      this.sendJson(res, 403, {
        ok: false,
        error: "Forbidden: control-plane API requires configured API token for non-local requests",
      });
      return false;
    }

    return true;
  }

  private readWorkerTelemetry(): {
    mode: "all" | "web";
    workerOnline: boolean;
    workerUpdatedAt: string | null;
    telemetry: WorkerRuntimeTelemetry;
  } {
    const webMem = process.memoryUsage();
    const webRssMb = Math.round((webMem.rss / 1024 / 1024) * 10) / 10;
    const webHeapMb = Math.round((webMem.heapUsed / 1024 / 1024) * 10) / 10;

    if (
      this.deps.agentRegistry &&
      this.deps.feishuChannel &&
      this.deps.workflowSemaphore &&
      this.deps.cliSemaphore
    ) {
      return {
        mode: "all",
        workerOnline: true,
        workerUpdatedAt: new Date().toISOString(),
        telemetry: {
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          memory: {
            rssMb: webRssMb,
            heapUsedMb: webHeapMb,
            limitMb: this.deps.config.server.memory_limit_mb,
          },
          concurrency: {
            activeWorkflows: this.deps.workflowSemaphore.activeCount,
            maxWorkflows: this.deps.workflowSemaphore.limit,
            activeCliSubprocesses: this.deps.cliSemaphore.activeCount,
            maxCliSubprocesses: this.deps.cliSemaphore.limit,
          },
          bots: this.deps.feishuChannel.getBotStatuses(),
          defaultHarness: this.deps.agentRegistry.defaultHarness,
          agents: this.deps.agentRegistry.getSnapshots(),
        },
      };
    }

    const row = this.deps.store.getRuntimeState("worker");
    const updatedMs = row ? Date.parse(row.updated_at) : 0;
    const workerOnline = Boolean(
      row && row.status === "running" && Date.now() - updatedMs < 30_000,
    );
    if (row) {
      try {
        const parsed = JSON.parse(row.payload_json) as WorkerRuntimeTelemetry;
        if (parsed && typeof parsed === "object") {
          return {
            mode: "web",
            workerOnline,
            workerUpdatedAt: row.updated_at,
            telemetry: {
              ...parsed,
              bots: workerOnline
                ? parsed.bots
                : Object.fromEntries(
                    Object.entries(parsed.bots || {}).map(([k, v]) => [
                      k,
                      { ...v, connected: false, cardCallbackReady: false },
                    ]),
                  ),
            },
          };
        }
      } catch {
        // fallback to offline snapshot below
      }
    }

    const fallbackBots: WorkerRuntimeTelemetry["bots"] = {};
    for (const role of ALL_ROLES) {
      const cfg = this.deps.config.feishu.bots[role];
      fallbackBots[role] = {
        appId: cfg.app_id,
        openId: cfg.open_id,
        displayName: cfg.display_name,
        connected: false,
        cardCallbackReady: false,
      };
    }
    return {
      mode: "web",
      workerOnline: false,
      workerUpdatedAt: row?.updated_at ?? null,
      telemetry: {
        uptimeSec: 0,
        memory: {
          rssMb: webRssMb,
          heapUsedMb: webHeapMb,
          limitMb: this.deps.config.server.memory_limit_mb,
        },
        concurrency: {
          activeWorkflows: 0,
          maxWorkflows: this.deps.config.concurrency.max_concurrent_workflows,
          activeCliSubprocesses: 0,
          maxCliSubprocesses: this.deps.config.concurrency.max_concurrent_cli_subprocesses,
        },
        bots: fallbackBots,
        defaultHarness: this.deps.config.models.default_harness ?? "agy_cli",
        agents: [],
      },
    };
  }

  private async dispatchToWorker(
    commandType: ControlCommandType,
    targetId: string | null,
    payload: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<
    | { ok: true; statusCode: number; body: unknown }
    | { ok: false; statusCode: number; error: string }
  > {
    const id = `cmd_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    this.deps.store.enqueueControlCommand({
      id,
      command_type: commandType,
      target_id: targetId,
      payload_json: JSON.stringify(payload),
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = this.deps.store.getControlCommand(id);
      if (row?.status === "done") {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = row.result_json
            ? (JSON.parse(row.result_json) as Record<string, unknown>)
            : {};
        } catch {
          parsed = {};
        }
        const statusCode =
          typeof parsed.statusCode === "number" ? parsed.statusCode : 200;
        const body = "body" in parsed ? parsed.body : parsed;
        return { ok: true, statusCode, body };
      }
      if (row?.status === "failed") {
        return {
          ok: false,
          statusCode: 500,
          error: row.error_text || "Worker command execution failed",
        };
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    return {
      ok: false,
      statusCode: 503,
      error: `Worker did not respond to command ${commandType} (${id}) within ${timeoutMs}ms`,
    };
  }

  async start(): Promise<{ host: string; port: number }> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.deps.config.server.port, this.deps.config.server.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    const port =
      addr && typeof addr === "object" ? addr.port : this.deps.config.server.port;
    // Pre-warm static assets, minified HTML shell & initial SSR cache so even the 1st request is <1ms
    try {
      this.warmDashboardCache();
    } catch {
      // non-fatal warm-up
    }
    return { host: this.deps.config.server.host, port };
  }

  private warmDashboardCache(): void {
    const bp = this.deps.config.server.base_path || "";
    this.loadStaticAsset("banner.png");
    this.loadStaticAsset("favicon.png");
    const emptyUrl = new URL("http://localhost/");
    this.getOrBuildDashboardHtmlEntry(bp, emptyUrl);
    this.getOrBuildProjectsApiEntry(emptyUrl);
  }

  private getAssetVersion(): string {
    const now = Date.now();
    if (this.cachedAssetVersion && now - this.cachedAssetVersion.checkedAt < 10_000) {
      return this.cachedAssetVersion.value;
    }
    const b = this.loadStaticAsset("banner.png");
    const f = this.loadStaticAsset("favicon.png");
    const val = crypto
      .createHash("sha1")
      .update(`${b.etag}|${f.etag}`)
      .digest("hex")
      .slice(0, 8);
    this.cachedAssetVersion = { value: val, checkedAt: now };
    return val;
  }

  private getCompiledHtmlShell(basePath: string, assetVersion: string): { prefix: string; suffix: string } {
    const key = `${basePath}|${assetVersion}`;
    const cached = this.htmlShellCache.get(key);
    if (cached) return cached;
    const rawHtml = renderDashboardHtml(basePath, { assetVersion });
    const minified = minifyDashboardShell(rawHtml);
    const marker = "<!--__SA_INIT__-->";
    const idx = minified.indexOf(marker);
    const shell =
      idx === -1
        ? { prefix: minified, suffix: "" }
        : { prefix: minified.slice(0, idx), suffix: minified.slice(idx + marker.length) };
    if (this.htmlShellCache.size >= 16) this.htmlShellCache.clear();
    this.htmlShellCache.set(key, shell);
    return shell;
  }

  private getDashboardCacheVersion(): {
    version: string;
    rt: ReturnType<SuperAgentHttpServer["readWorkerTelemetry"]>;
    botsOnline: number;
    botsTotal: number;
  } {
    const now = Date.now();
    const dbVerKey = `${this.deps.store.getVersionKey()}|${this.deps.metricsStore?.getVersionKey() ?? "none"}`;
    if (
      this.cachedDashVer &&
      this.cachedDashVer.dbVerKey === dbVerKey &&
      now - this.cachedDashVer.checkedAt < 2000
    ) {
      return this.cachedDashVer.value;
    }

    const fp = this.deps.store.getDashboardStateFingerprint();
    const metricsVer = this.deps.metricsStore?.getVersionKey() ?? "none";
    const rt = this.readWorkerTelemetry();
    const botStatuses = Object.values(rt.telemetry.bots);
    const botsOnline = botStatuses.filter((b) => b.connected).length;
    const version = `${fp}|${metricsVer}|${rt.workerOnline ? 1 : 0}:${botsOnline}/${botStatuses.length}`;
    const value = { version, rt, botsOnline, botsTotal: botStatuses.length };
    this.cachedDashVer = { dbVerKey, checkedAt: now, value };
    return value;
  }

  private buildDashboardProjectsPayload(
    urlObj: URL,
    rtInfo: {
      rt: ReturnType<SuperAgentHttpServer["readWorkerTelemetry"]>;
      botsOnline: number;
      botsTotal: number;
    },
    includeRunMetrics: boolean,
  ): Record<string, unknown> {
    const dateParam = urlObj.searchParams.get("date") || undefined;
    const daysRaw = urlObj.searchParams.get("days");
    const days = daysRaw ? Number(daysRaw) : undefined;
    const validDays = Number.isFinite(days) ? days : undefined;
    const qParam = urlObj.searchParams.get("q") || undefined;
    const statusParam = urlObj.searchParams.get("status") || undefined;
    const requesterFilter = urlObj.searchParams.get("requester") || undefined;
    const hasFilter = Boolean(dateParam || validDays !== undefined || qParam || statusParam || requesterFilter);

    const allRuns = this.deps.store.listWorkflowRuns();
    const filteredRuns = hasFilter
      ? this.deps.store.listWorkflowRuns({
          date: dateParam,
          days: validDays,
          q: qParam,
          status: statusParam,
          requesterUserId: requesterFilter,
        })
      : allRuns;

    const dbUsers = this.deps.store.listUsers();
    const usersById = new Map(dbUsers.map((u) => [u.id, u]));
    const filteredIds = filteredRuns.map((r) => r.run_id);
    const previewsByRun = this.deps.metricsStore?.getRunPreviews(filteredIds);
    const metricsSummary = this.deps.metricsStore?.getGlobalMetricsSummary({
      runIds: filteredIds,
    });
    const runMetricsById =
      includeRunMetrics && this.deps.metricsStore
        ? this.deps.metricsStore.getRunMetricsBatch(filteredIds.slice(0, 30))
        : undefined;

    const webRssMb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    const rssMb =
      rtInfo.rt.mode === "web" && rtInfo.rt.workerOnline
        ? Math.round((webRssMb + rtInfo.rt.telemetry.memory.rssMb) * 10) / 10
        : webRssMb;

    return {
      memoryRssMb: rssMb,
      workerOnline: rtInfo.rt.workerOnline,
      botsOnline: rtInfo.botsOnline,
      botsTotal: rtInfo.botsTotal,
      totalCount: allRuns.length,
      filteredCount: filteredRuns.length,
      summary: computeDashboardSummary(allRuns),
      metricsSummary: metricsSummary ?? null,
      ...(runMetricsById ? { runMetricsById } : {}),
      requesters: dbUsers.map((u) => ({
        id: u.id,
        displayName: u.display_name,
        avatarUrl: u.avatar_url,
        role: u.role,
        isExternal: Boolean(u.is_external),
      })),
      projects: filteredRuns.map((r) =>
        mapRunToDashboardDTO(r, usersById, previewsByRun?.get(r.run_id)),
      ),
    };
  }

  private getOrBuildDashboardHtmlEntry(basePath: string, urlObj: URL): CompressedEntry {
    const assetVersion = this.getAssetVersion();
    const rtInfo = this.getDashboardCacheVersion();
    const queryKey = [
      urlObj.searchParams.get("q") || "",
      urlObj.searchParams.get("date") || "",
      urlObj.searchParams.get("days") || "",
      urlObj.searchParams.get("status") || "",
      urlObj.searchParams.get("requester") || "",
    ].join("\u001f");
    const cacheKey = `html:${basePath}:${assetVersion}:${queryKey}`;
    const hit = this.responseCache.get(cacheKey);
    if (hit && hit.version === rtInfo.version) {
      return hit.entry;
    }

    const shell = this.getCompiledHtmlShell(basePath, assetVersion);
    const payload = this.buildDashboardProjectsPayload(urlObj, rtInfo, true);
    const inlineScript = `<script>window.__SA_INIT__=${serializeSafeInlineJson(payload)};</script>`;
    const fullHtml = shell.prefix + inlineScript + shell.suffix;
    const entry = buildCompressedEntry(fullHtml);
    if (this.responseCache.size >= 64) this.responseCache.clear();
    this.responseCache.set(cacheKey, { version: rtInfo.version, entry });
    return entry;
  }

  private getOrBuildProjectsApiEntry(urlObj: URL): CompressedEntry {
    const rtInfo = this.getDashboardCacheVersion();
    const queryKey = [
      urlObj.searchParams.get("q") || "",
      urlObj.searchParams.get("date") || "",
      urlObj.searchParams.get("days") || "",
      urlObj.searchParams.get("status") || "",
      urlObj.searchParams.get("requester") || "",
    ].join("\u001f");
    const cacheKey = `projects:${queryKey}`;
    const hit = this.responseCache.get(cacheKey);
    if (hit && hit.version === rtInfo.version) {
      return hit.entry;
    }

    const payload = this.buildDashboardProjectsPayload(urlObj, rtInfo, false);
    const entry = buildCompressedEntry(JSON.stringify(payload));
    if (this.responseCache.size >= 64) this.responseCache.clear();
    this.responseCache.set(cacheKey, { version: rtInfo.version, entry });
    return entry;
  }

  private sendCompressedEntry(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entry: CompressedEntry,
    contentType: string,
    opts: { isHtml?: boolean; cacheControl?: string; isHead?: boolean } = {},
  ): void {
    const baseHeaders: Record<string, string | number> = {
      ...this.baseSecurityHeaders(Boolean(opts.isHtml)),
      etag: entry.etag,
      vary: "Accept-Encoding",
      "cache-control": opts.cacheControl ?? "no-cache",
    };

    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.trim() === entry.etag) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    const ae = typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : "";
    let buf: Buffer;
    let encoding: string | null = null;
    if (/\bbr\b/i.test(ae)) {
      buf = entry.br;
      encoding = "br";
    } else if (/\bgzip\b/i.test(ae)) {
      buf = entry.gzip;
      encoding = "gzip";
    } else {
      buf = entry.raw;
    }

    const headers: Record<string, string | number> = {
      ...baseHeaders,
      "content-type": contentType,
      "content-length": buf.byteLength,
    };
    if (encoding) {
      headers["content-encoding"] = encoding;
    }
    res.writeHead(200, headers);
    res.end(opts.isHead ? undefined : buf);
  }

  async stop(): Promise<void> {
    if (this.sseWatchTimer) {
      clearInterval(this.sseWatchTimer);
      this.sseWatchTimer = null;
    }
    if (this.ssePingTimer) {
      clearInterval(this.ssePingTimer);
      this.ssePingTimer = null;
    }
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        srv.closeAllConnections?.();
        resolve();
      }, 2000);
      forceTimer.unref?.();
      srv.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
  }

  private stripBasePath(pathname: string): { routePath: string; matchedBase: string } {
    const bp = this.deps.config.server.base_path;
    if (bp && (pathname === bp || pathname.startsWith(`${bp}/`))) {
      const rest = pathname.slice(bp.length) || "/";
      return { routePath: rest, matchedBase: bp };
    }
    return { routePath: pathname, matchedBase: "" };
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      const method = (req.method || "GET").toUpperCase();
      const isReadMethod = method === "GET" || method === "HEAD";
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const { routePath, matchedBase } = this.stripBasePath(urlObj.pathname);

      // Static assets with in-memory RAM cache, ETag/304 & graceful built-in SVG fallback
      if (isReadMethod && (routePath === "/assets/banner.png" || routePath === "/assets/favicon.png")) {
        this.serveAssetWithFallback(routePath, req, res, urlObj.searchParams.has("v"), method === "HEAD");
        return;
      }

      // Dashboard HTML (SSR-hydrated with pre-compressed Brotli/Gzip + ETag cache)
      if (isReadMethod && (routePath === "/" || routePath === "/dashboard")) {
        const bp = matchedBase || this.detectHeaderBase(req);
        const entry = this.getOrBuildDashboardHtmlEntry(bp, urlObj);
        this.sendCompressedEntry(req, res, entry, "text/html; charset=utf-8", {
          isHtml: true,
          cacheControl: "no-cache",
          isHead: method === "HEAD",
        });
        return;
      }

      // Cached User Avatar Static Route (/assets/avatars/<safe-file>)
      const avatarMatch = routePath.match(/^\/assets\/avatars\/([a-zA-Z0-9_-]+\.(?:png|jpg|jpeg|webp))$/);
      if (isReadMethod && avatarMatch?.[1]) {
        const avatarPath = path.join(
          this.deps.config.server.workspace_root,
          "avatars",
          avatarMatch[1],
        );
        const asset = this.loadCachedFileAsset(`avatar:${avatarMatch[1]}`, avatarPath);
        if (asset) {
          this.sendStaticAsset(req, res, asset, "public, max-age=86400", method === "HEAD");
          return;
        }
        res.writeHead(404, this.baseSecurityHeaders(false));
        res.end();
        return;
      }

      // Real-time Dashboard state push via SSE (Server-Sent Events)
      if (method === "GET" && routePath === "/api/dashboard/events") {
        res.writeHead(200, {
          ...this.baseSecurityHeaders(false),
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        const initialFp = this.deps.store.getDashboardStateFingerprint();
        res.write(`event: connected\ndata: ${JSON.stringify({ fp: initialFp, ts: Date.now() })}\n\n`);
        this.sseClients.add(res);
        this.ensureSseTimers();

        const cleanup = () => {
          this.sseClients.delete(res);
          this.maybeStopSseTimers();
        };
        res.on("close", cleanup);
        res.on("error", cleanup);
        return;
      }

      // Healthz
      if (isReadMethod && routePath === "/healthz") {
        const mem = process.memoryUsage();
        const rt = this.readWorkerTelemetry();
        this.sendJson(res, 200, {
          ok: true,
          mode: rt.mode,
          workerOnline: rt.workerOnline,
          workerUpdatedAt: rt.workerUpdatedAt,
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          memory: {
            rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
            workerRssMb: rt.mode === "web" ? rt.telemetry.memory.rssMb : undefined,
            limitMb: this.deps.config.server.memory_limit_mb,
          },
          concurrency: rt.telemetry.concurrency,
          bots: rt.telemetry.bots,
          agents: rt.telemetry.agents.map((a) => ({
            id: a.id,
            role: a.role,
            displayName: a.displayName,
            status: a.status,
            harness: a.harness,
            activeSessionCount: a.activeSessionCount,
            totalRuns: a.totalRuns,
            failedRuns: a.failedRuns,
          })),
        });
        return;
      }

      // GET /api/intents (live hot-reloaded intent whitelist & doc-style prompts)
      if (method === "GET" && routePath === "/api/intents") {
        const cfg = this.deps.intentCatalog?.getConfig();
        this.sendJson(res, 200, {
          configPath: cfg?.configPath ?? null,
          loadedAt: cfg?.loadedAt ?? null,
          defaultIntent: cfg?.defaultIntent ?? null,
          count: cfg?.intents.length ?? 0,
          intents: cfg?.intents ?? [],
        });
        return;
      }

      // GET /api/agents (read-only AgentRegistry snapshots)
      if (method === "GET" && routePath === "/api/agents") {
        const rt = this.readWorkerTelemetry();
        this.sendJson(res, 200, {
          count: rt.telemetry.agents.length,
          defaultHarness: rt.telemetry.defaultHarness,
          workerOnline: rt.workerOnline,
          agents: rt.telemetry.agents,
        });
        return;
      }

      // POST /api/agents/:id/abort (abort specific sessionId or all sessions for agent)
      const agentAbortMatch = routePath.match(/^\/api\/agents\/([^/]+)\/abort$/);
      if (method === "POST" && agentAbortMatch) {
        if (!this.authorizeControlPlane(req, res, true)) return;
        const agentId = decodeURIComponent(agentAbortMatch[1] ?? "");
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const rawSessionId = body.sessionId ?? urlObj.searchParams.get("sessionId");
        const sessionId =
          typeof rawSessionId === "string" && rawSessionId.trim().length > 0
            ? rawSessionId.trim()
            : undefined;
        const reason =
          typeof body.reason === "string" && body.reason.trim().length > 0
            ? body.reason.trim()
            : undefined;

        if (!this.deps.agentRegistry) {
          const out = await this.dispatchToWorker("agent_abort", agentId, {
            agentId,
            sessionId,
            reason,
          });
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.sendJson(res, out.statusCode, out.body);
          return;
        }

        const abortRes = this.deps.agentRegistry.abort(agentId, sessionId, reason);
        if (!abortRes.found) {
          this.sendJson(res, 404, {
            ok: false,
            error: `Agent not found: ${agentId}`,
          });
          return;
        }
        if (sessionId && !abortRes.aborted) {
          this.sendJson(res, 404, {
            ok: false,
            agentId: abortRes.agentId,
            role: abortRes.role,
            aborted: false,
            abortedSessionIds: [],
            error: `Active session not found on agent ${abortRes.agentId}: ${sessionId}`,
          });
          return;
        }
        this.sendJson(res, 200, {
          ok: true,
          agentId: abortRes.agentId,
          role: abortRes.role,
          aborted: abortRes.aborted,
          abortedSessionIds: abortRes.abortedSessionIds,
          agent: this.deps.agentRegistry.getSnapshot(agentId),
        });
        return;
      }

      // GET /api/agents/:id (single agent read-only snapshot)
      const agentGetMatch = routePath.match(/^\/api\/agents\/([^/]+)$/);
      if (method === "GET" && agentGetMatch) {
        const agentId = decodeURIComponent(agentGetMatch[1] ?? "");
        const rt = this.readWorkerTelemetry();
        const snapshot = rt.telemetry.agents.find(
          (a) => a.id === agentId || a.role === agentId,
        );
        if (!snapshot) {
          this.sendJson(res, 404, { error: `Agent not found: ${agentId}` });
          return;
        }
        this.sendJson(res, 200, { agent: snapshot });
        return;
      }

      // GET /api/skills
      if (method === "GET" && routePath === "/api/skills") {
        const force = urlObj.searchParams.get("reload") === "1";
        const skills = this.deps.skillCatalog.listSkills(force);
        this.sendJson(res, 200, {
          count: skills.length,
          defaultDocSkills: this.deps.config.skills.default_doc_skills,
          skills,
        });
        return;
      }

      // GET /api/users (configured RBAC roles, users & live quota usage)
      if (method === "GET" && routePath === "/api/users") {
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        const monthStart = new Date();
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);

        const snap = this.deps.userDirectory?.getSnapshot();
        const dbUsers = new Map(this.deps.store.listUsers().map((u) => [u.id, u]));
        const users = (snap?.users ?? []).map((u) => {
          const dbRow = dbUsers.get(u.id);
          return {
            id: u.id,
            unionId: u.unionId,
            openId: u.openId,
            displayName: dbRow?.display_name || u.displayName,
            avatarUrl: dbRow?.avatar_url ?? u.avatarUrl ?? null,
            role: u.role,
            status: u.status,
            isExternal: u.isExternal,
            workerDeliveryMode: u.workerDeliveryMode,
            permissions: u.permissions,
            quota: u.quota,
            usage: {
              dailyRuns: this.deps.store.countUserRunsSince(u.id, dayStart.toISOString()),
              monthlyRuns: this.deps.store.countUserRunsSince(u.id, monthStart.toISOString()),
              activeRuns: this.deps.store.countUserActiveRuns(u.id),
              monthlyTokens: this.deps.store.sumUserTokensSince(u.id, monthStart.toISOString()),
            },
          };
        });
        this.sendJson(res, 200, {
          externalIntakeChats: snap?.externalIntakeChats ?? [],
          roles: snap?.roles ?? {},
          count: users.length,
          users,
        });
        return;
      }

      // GET /api/dashboard/projects (versioned pre-compressed cache + ETag/304)
      if (method === "GET" && routePath === "/api/dashboard/projects") {
        const entry = this.getOrBuildProjectsApiEntry(urlObj);
        this.sendCompressedEntry(req, res, entry, "application/json; charset=utf-8", {
          cacheControl: "no-cache",
        });
        return;
      }

      // GET /api/dashboard/metrics/summary (cross-task global & filtered execution timing aggregation)
      if (method === "GET" && routePath === "/api/dashboard/metrics/summary") {
        if (!this.deps.metricsStore) {
          this.sendJson(res, 200, { metricsSummary: null });
          return;
        }
        const daysRaw = urlObj.searchParams.get("days");
        const days = daysRaw ? Number(daysRaw) : undefined;
        const stage = urlObj.searchParams.get("stage") || undefined;
        const dateParam = urlObj.searchParams.get("date") || undefined;
        const qParam = urlObj.searchParams.get("q") || undefined;
        const statusParam = urlObj.searchParams.get("status") || undefined;
        const requesterParam = urlObj.searchParams.get("requester") || undefined;
        const hasTaskFilter = Boolean(
          dateParam || (Number.isFinite(days) && days) || qParam || statusParam || requesterParam,
        );
        const ver = `${this.deps.metricsStore.getVersionKey()}|${hasTaskFilter ? this.deps.store.getDashboardStateFingerprint() : "all"}`;
        const cacheKey = `msum:${urlObj.search}`;
        const hit = this.responseCache.get(cacheKey);
        if (hit && hit.version === ver) {
          this.sendCompressedEntry(req, res, hit.entry, "application/json; charset=utf-8", {
            cacheControl: "no-cache",
          });
          return;
        }
        const runIds = hasTaskFilter
          ? this.deps.store
              .listWorkflowRuns({
                date: dateParam,
                days: Number.isFinite(days) ? days : undefined,
                q: qParam,
                status: statusParam,
                requesterUserId: requesterParam,
              })
              .map((r) => r.run_id)
          : undefined;
        const summary = this.deps.metricsStore.getGlobalMetricsSummary({
          runIds,
          stage,
        });
        const entry = buildCompressedEntry(JSON.stringify({ ok: true, metricsSummary: summary }));
        if (this.responseCache.size >= 64) this.responseCache.clear();
        this.responseCache.set(cacheKey, { version: ver, entry });
        this.sendCompressedEntry(req, res, entry, "application/json; charset=utf-8", {
          cacheControl: "no-cache",
        });
        return;
      }

      // GET /api/dashboard/projects/:runId/metrics (single-task timing & tool breakdown)
      const projMetricsMatch = routePath.match(
        /^\/api\/dashboard\/projects\/([^/]+)\/metrics$/,
      );
      if (method === "GET" && projMetricsMatch) {
        const runId = decodeURIComponent(projMetricsMatch[1] ?? "");
        const run = this.deps.store.getWorkflowRun(runId);
        if (!run) {
          this.sendJson(res, 404, { ok: false, error: `Project not found: ${runId}` });
          return;
        }
        if (!this.deps.metricsStore) {
          this.sendJson(res, 200, { ok: true, metrics: null });
          return;
        }
        const ver = this.deps.metricsStore.getVersionKey();
        const cacheKey = `rmet:${runId}`;
        const hit = this.responseCache.get(cacheKey);
        if (hit && hit.version === ver) {
          this.sendCompressedEntry(req, res, hit.entry, "application/json; charset=utf-8", {
            cacheControl: "no-cache",
          });
          return;
        }
        const metrics = this.deps.metricsStore.getRunMetrics(runId);
        const entry = buildCompressedEntry(JSON.stringify({ ok: true, metrics }));
        if (this.responseCache.size >= 64) this.responseCache.clear();
        this.responseCache.set(cacheKey, { version: ver, entry });
        this.sendCompressedEntry(req, res, entry, "application/json; charset=utf-8", {
          cacheControl: "no-cache",
        });
        return;
      }

      // POST /api/dashboard/projects/:runId/open-feishu (uses lark-cli to locate thread/group AppLink)
      const openFeishuMatch = routePath.match(
        /^\/api\/dashboard\/projects\/([^/]+)\/open-feishu$/,
      );
      if (method === "POST" && openFeishuMatch) {
        const runId = decodeURIComponent(openFeishuMatch[1] ?? "");
        const body = await readJsonBody(req);
        const target = body.target === "group" ? "group" : "thread";
        let resolved: { ok: boolean; url: string; source: string; diagnostic?: string };
        if (this.deps.feishuChannel) {
          resolved = await this.deps.feishuChannel.resolveFeishuDeepLink(runId, target);
        } else {
          const run = this.deps.store.getWorkflowRun(runId);
          if (!run) {
            resolved = { ok: false, url: "", source: "fallback", diagnostic: `Run not found: ${runId}` };
          } else if (this.deps.larkCli) {
            resolved = await this.deps.larkCli.resolveFeishuAppLink({
              target,
              chatId: target === "group" ? run.worker_chat_id : run.thread_a_chat_id,
              rootMessageId: target === "thread" ? run.thread_a_root_msg_id : null,
              cwd: run.workspace_dir || this.deps.config.server.workspace_root,
            });
          } else {
            const chatId = target === "group" ? run.worker_chat_id : run.thread_a_chat_id;
            resolved = chatId
              ? {
                  ok: true,
                  url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`,
                  source: "fallback",
                }
              : { ok: false, url: "", source: "fallback", diagnostic: "missing chatId" };
          }
        }
        if (!resolved.ok || !resolved.url) {
          this.sendJson(res, 404, {
            ok: false,
            error: resolved.diagnostic || `无法定位 ${runId} 的飞书会话`,
          });
          return;
        }
        this.sendJson(res, 200, resolved);
        return;
      }

      // POST /api/dashboard/projects/:runId/decision
      const decisionMatch = routePath.match(/^\/api\/dashboard\/projects\/([^/]+)\/decision$/);
      if (method === "POST" && decisionMatch) {
        if (!this.authorizeControlPlane(req, res, false)) return;
        const runId = decodeURIComponent(decisionMatch[1] ?? "");
        const body = await readJsonBody(req);
        const decision = String(body.decision || "");
        const allowedDecisions: StageDecisionKind[] = [
          "approve",
          "rework",
          "fail",
          "override_approve",
          "reopen",
          "start_dev",
        ];
        if (!allowedDecisions.includes(decision as StageDecisionKind)) {
          this.sendJson(res, 400, {
            error: `decision must be one of ${allowedDecisions.join("|")}`,
          });
          return;
        }
        const decisionPayload = {
          runId,
          decision: decision as StageDecisionKind,
          feedback: body.feedback ? String(body.feedback) : undefined,
          repoUrl: body.repoUrl ? String(body.repoUrl) : undefined,
          decidedBy: String(body.decidedBy || "dashboard_owner"),
        };

        if (!this.deps.feishuChannel) {
          const out = await this.dispatchToWorker(
            "stage_decision",
            runId,
            decisionPayload,
          );
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.notifyDashboardChanged();
          this.sendJson(res, out.statusCode, out.body);
          return;
        }

        const updated = await this.deps.feishuChannel.applyStageDecision({
          ...decisionPayload,
          triggerSource: "dashboard",
        });
        if (!updated) {
          this.sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        this.notifyDashboardChanged();
        this.sendJson(res, 200, { ok: true, project: mapRunToDashboardDTO(updated) });
        return;
      }

      // POST /api/chat
      if (method === "POST" && routePath === "/api/chat") {
        if (!this.authorizeControlPlane(req, res, true)) return;
        const body = await readJsonBody(req);
        const role = String(body.role || "commander");
        const message = String(body.message || "").trim();
        if (!message) {
          this.sendJson(res, 400, { error: "message is required" });
          return;
        }
        let confinedWorkspace = this.deps.config.server.workspace_root;
        if (typeof body.workspaceDir === "string" && body.workspaceDir.trim()) {
          try {
            confinedWorkspace = resolveInsideWorkspace(
              this.deps.config.server.workspace_root,
              body.workspaceDir.trim(),
            );
          } catch (err) {
            this.sendJson(res, 403, {
              ok: false,
              error: err instanceof Error ? err.message : "workspaceDir outside allowed root",
            });
            return;
          }
        }
        if (!this.deps.agentRegistry) {
          const out = await this.dispatchToWorker(
            "chat",
            role,
            {
              role,
              message,
              sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
              systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt : undefined,
              workspaceDir: confinedWorkspace,
            },
            120_000,
          );
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.sendJson(res, out.statusCode, out.body);
          return;
        }

        const agent = this.deps.agentRegistry.get(role);
        if (!agent) {
          this.sendJson(res, 404, { error: `Agent not found: ${role}` });
          return;
        }
        const result = await agent.run({
          label: "http-chat",
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          systemPrompt: String(
            body.systemPrompt ||
              `You are ${agent.displayName}. Reply concisely.`,
          ),
          messages: [{ role: "user", content: message }],
          workspaceDir: confinedWorkspace,
        });
        this.sendJson(res, 200, { ok: true, result });
        return;
      }

      // GET /api/workflows & POST /api/workflows
      if (method === "GET" && routePath === "/api/workflows") {
        this.sendJson(res, 200, { workflows: this.deps.store.listWorkflowRuns() });
        return;
      }
      if (method === "POST" && routePath === "/api/workflows") {
        if (!this.authorizeControlPlane(req, res, true)) return;
        const body = await readJsonBody(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          this.sendJson(res, 400, { error: "prompt is required" });
          return;
        }
        const kind = (body.kind || "research") as WorkflowKind;
        if (!this.deps.feishuChannel) {
          const out = await this.dispatchToWorker("create_workflow", null, {
            prompt,
            projectName: body.projectName ? String(body.projectName) : undefined,
            kind,
            repoUrl: body.repoUrl ? String(body.repoUrl) : null,
            autoStart: body.autoStart !== false,
          });
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.notifyDashboardChanged();
          this.sendJson(res, out.statusCode, out.body);
          return;
        }
        const explicitProjectName = body.projectName
          ? String(body.projectName).trim()
          : await this.deps.feishuChannel.summarizeProjectTitle(prompt);
        const run = this.deps.feishuChannel.createRunAndBindThread({
          prompt,
          projectName: explicitProjectName,
          kind,
          repoUrl: body.repoUrl ? String(body.repoUrl) : null,
        });
        this.notifyDashboardChanged();
        if (body.autoStart !== false) {
          void this.deps.feishuChannel.launchDispatchedRun(run.run_id);
        }
        this.sendJson(res, 201, { ok: true, workflow: run });
        return;
      }

      // GET /api/workflows/:runId/transitions
      const wfTransMatch = routePath.match(/^\/api\/workflows\/([^/]+)\/transitions$/);
      if (method === "GET" && wfTransMatch) {
        const runId = decodeURIComponent(wfTransMatch[1] ?? "");
        this.sendJson(res, 200, {
          runId,
          transitions: this.deps.store.listStatusTransitions(runId, 200),
        });
        return;
      }

      // GET /api/workflows/:runId
      const wfMatch = routePath.match(/^\/api\/workflows\/([^/]+)$/);
      if (method === "GET" && wfMatch) {
        const runId = decodeURIComponent(wfMatch[1] ?? "");
        const run = this.deps.store.getWorkflowRun(runId);
        if (!run) {
          this.sendJson(res, 404, { error: `Workflow not found: ${runId}` });
          return;
        }
        this.sendJson(res, 200, {
          workflow: run,
          arbitrations: this.deps.store
            .listArbitrations()
            .filter((a) => a.run_id === runId),
          reviews: this.deps.store.listStageReviews(runId),
          transitions: this.deps.store.listStatusTransitions(runId, 200),
        });
        return;
      }

      // GET /api/arbitrations & POST /api/arbitrations/:id/resolve
      if (method === "GET" && routePath === "/api/arbitrations") {
        const status = urlObj.searchParams.get("status") as
          | "pending"
          | "resolved"
          | "cancelled"
          | null;
        this.sendJson(res, 200, {
          arbitrations: this.deps.store.listArbitrations(status || undefined),
        });
        return;
      }
      const arbMatch = routePath.match(/^\/api\/arbitrations\/([^/]+)\/resolve$/);
      if (method === "POST" && arbMatch) {
        if (!this.authorizeControlPlane(req, res, true)) return;
        const arbId = decodeURIComponent(arbMatch[1] ?? "");
        const body = await readJsonBody(req);
        const decision = String(body.decision || "").trim();
        if (!decision) {
          this.sendJson(res, 400, { error: "decision is required" });
          return;
        }
        if (!this.deps.feishuChannel) {
          const out = await this.dispatchToWorker("resolve_arbitration", arbId, {
            arbId,
            decision,
            decidedBy: String(body.decidedBy || "http_api"),
          });
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.notifyDashboardChanged();
          this.sendJson(res, out.statusCode, out.body);
          return;
        }
        const out = await this.deps.feishuChannel.resolveArbitration(
          arbId,
          decision,
          String(body.decidedBy || "http_api"),
          { triggerSource: "dashboard" },
        );
        if (!out.ok) {
          this.sendJson(res, 404, { error: `Pending arbitration not found: ${arbId}` });
          return;
        }
        this.notifyDashboardChanged();
        this.sendJson(res, 200, out);
        return;
      }

      // GET /api/feishu/comment-edits
      if (method === "GET" && routePath === "/api/feishu/comment-edits") {
        this.sendJson(res, 200, {
          tasks: this.deps.store.listAllCommentEdits(100),
        });
        return;
      }

      // POST /api/feishu/documents/:fileToken/apply-comments
      const docApplyMatch = routePath.match(
        /^\/api\/feishu\/documents\/([^/]+)\/apply-comments$/,
      );
      if (method === "POST" && docApplyMatch) {
        if (!this.authorizeControlPlane(req, res, true)) return;
        const fileToken = decodeURIComponent(docApplyMatch[1] ?? "");
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        if (body.commentText) {
          const binding = this.deps.store.getDocumentBinding(fileToken);
          if (binding) {
            this.deps.store.enqueueCommentEditTask({
              id: `ce_manual_${Date.now()}`,
              file_token: fileToken,
              run_id: binding.run_id,
              author_role: binding.author_role,
              comment_id: String(body.commentId || `manual_${Date.now()}`),
              comment_text: String(body.commentText),
              requester_open_id: this.deps.config.feishu.owner_open_id,
            });
          }
        }
        if (!this.deps.commentService) {
          const out = await this.dispatchToWorker(
            "apply_comments",
            fileToken,
            { fileToken },
            30_000,
          );
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.sendJson(res, out.statusCode, out.body);
          return;
        }
        const result = await this.deps.commentService.drainDocumentQueue(fileToken);
        this.sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // GET /api/outbox
      if (method === "GET" && routePath === "/api/outbox") {
        this.sendJson(res, 200, { messages: this.deps.store.listOutbox(100) });
        return;
      }

      // POST /api/feishu/replay
      if (method === "POST" && routePath === "/api/feishu/replay") {
        const allowReplay =
          this.deps.config.server.allow_replay ?? process.env.NODE_ENV !== "production";
        if (!allowReplay) {
          this.sendJson(res, 403, {
            ok: false,
            error: "Forbidden: /api/feishu/replay is disabled in production",
          });
          return;
        }
        if (!this.authorizeControlPlane(req, res, true)) return;
        const body = await readJsonBody(req);
        const evt: FeishuInboundEvent = {
          eventId: String(body.eventId || `replay_${Date.now()}`),
          botRole: (body.botRole || "commander") as RoleName,
          chatId: String(body.chatId || "oc_replay"),
          messageId: String(body.messageId || `om_replay_${Date.now()}`),
          rootId: body.rootId ? String(body.rootId) : null,
          parentId: body.parentId ? String(body.parentId) : null,
          senderOpenId: String(
            body.senderOpenId || this.deps.config.feishu.owner_open_id,
          ),
          text: String(body.text || ""),
          raw: body,
        };
        if (!this.deps.feishuChannel) {
          const out = await this.dispatchToWorker(
            "feishu_replay",
            evt.eventId,
            evt as unknown as Record<string, unknown>,
            30_000,
          );
          if (!out.ok) {
            this.sendJson(res, out.statusCode, { ok: false, error: out.error });
            return;
          }
          this.sendJson(res, out.statusCode, out.body);
          return;
        }
        const out = await this.deps.feishuChannel.handleInboundEvent(evt);
        this.sendJson(res, 200, out);
        return;
      }

      this.sendJson(res, 404, { error: `Not Found: ${method} ${routePath}` });
    } catch (err) {
      this.sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private detectHeaderBase(req: http.IncomingMessage): string {
    const prefix = req.headers["x-forwarded-prefix"];
    if (typeof prefix === "string" && SAFE_PREFIX_RE.test(prefix)) {
      return prefix.replace(/\/+$/, "");
    }
    return "";
  }

  private loadCachedFileAsset(cacheKey: string, filePath: string): CachedStaticAsset | null {
    const now = Date.now();
    const cached = this.assetCache.get(cacheKey);
    if (cached && now - cached.checkedAt < 10_000) {
      return cached;
    }
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return null;
      if (cached && cached.mtimeMs === st.mtimeMs) {
        cached.checkedAt = now;
        return cached;
      }
      const buf = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType =
        ext === ".webp"
          ? "image/webp"
          : ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : ext === ".svg"
              ? "image/svg+xml; charset=utf-8"
              : "image/png";
      const etag = `"${crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16)}"`;
      const fresh: CachedStaticAsset = { buf, contentType, etag, mtimeMs: st.mtimeMs, checkedAt: now };
      if (this.assetCache.size >= 64) this.assetCache.clear();
      this.assetCache.set(cacheKey, fresh);
      return fresh;
    } catch {
      this.assetCache.delete(cacheKey);
      return null;
    }
  }

  private loadStaticAsset(fileName: "banner.png" | "favicon.png"): CachedStaticAsset {
    const assetPath = path.resolve(
      process.cwd(),
      this.deps.config.server.assets_dir || "assets/web",
      fileName,
    );
    const fileAsset = this.loadCachedFileAsset(`web:${fileName}`, assetPath);
    if (fileAsset) return fileAsset;

    const fbKey = `fallback:${fileName}`;
    const fbCached = this.assetCache.get(fbKey);
    if (fbCached) return fbCached;
    const buf = Buffer.from(
      fileName === "banner.png" ? FALLBACK_BANNER_SVG : FALLBACK_FAVICON_SVG,
      "utf8",
    );
    const etag = `"${crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16)}"`;
    const fresh: CachedStaticAsset = {
      buf,
      contentType: "image/svg+xml; charset=utf-8",
      etag,
      mtimeMs: 0,
      checkedAt: Date.now(),
    };
    this.assetCache.set(fbKey, fresh);
    return fresh;
  }

  private sendStaticAsset(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    asset: CachedStaticAsset,
    cacheControl: string,
    isHead = false,
  ): void {
    const headers: Record<string, string | number> = {
      ...this.baseSecurityHeaders(false),
      etag: asset.etag,
      "cache-control": cacheControl,
    };
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.trim() === asset.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      "content-type": asset.contentType,
      "content-length": asset.buf.byteLength,
    });
    res.end(isHead ? undefined : asset.buf);
  }

  private serveAssetWithFallback(
    routePath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    isVersioned = false,
    isHead = false,
  ): void {
    const fileName = routePath.endsWith("banner.png") ? "banner.png" : "favicon.png";
    const asset = this.loadStaticAsset(fileName);
    const cacheControl = isVersioned
      ? "public, max-age=31536000, immutable"
      : "public, max-age=3600";
    this.sendStaticAsset(req, res, asset, cacheControl, isHead);
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      ...this.baseSecurityHeaders(false),
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 2 * 1024 * 1024) {
      throw new Error("Request body exceeds 2MB");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}
