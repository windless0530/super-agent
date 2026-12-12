import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AgentRegistry } from "../agents/registry.js";
import type { DocCommentEditService } from "../channels/feishu/doc-edit-tools.js";
import type {
  FeishuChannel,
  FeishuInboundEvent,
} from "../channels/feishu/feishu-channel.js";
import type { RoleName, RuntimeConfig } from "../config/schema.js";
import type { Semaphore } from "../runtime/semaphore.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import type {
  SqliteStore,
  StageDecisionKind,
  WorkflowKind,
} from "../store/sqlite-store.js";
import {
  computeDashboardSummary,
  FALLBACK_BANNER_SVG,
  FALLBACK_FAVICON_SVG,
  mapRunToDashboardDTO,
  renderDashboardHtml,
} from "./dashboard.js";

export interface HttpServerDeps {
  config: RuntimeConfig;
  store: SqliteStore;
  skillCatalog: HostSkillCatalog;
  agentRegistry: AgentRegistry;
  feishuChannel: FeishuChannel;
  commentService: DocCommentEditService;
  workflowSemaphore: Semaphore;
  cliSemaphore: Semaphore;
}

export class SuperAgentHttpServer {
  private server: http.Server | null = null;
  private readonly startedAt = Date.now();

  constructor(private readonly deps: HttpServerDeps) {}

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
    return { host: this.deps.config.server.host, port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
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

      // Static assets with graceful built-in SVG fallback
      if (isReadMethod && (routePath === "/assets/banner.png" || routePath === "/assets/favicon.png")) {
        this.serveAssetWithFallback(routePath, res);
        return;
      }

      // Dashboard HTML
      if (isReadMethod && (routePath === "/" || routePath === "/dashboard")) {
        const html = renderDashboardHtml(matchedBase || this.detectHeaderBase(req));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(method === "HEAD" ? undefined : html);
        return;
      }

      // Healthz
      if (isReadMethod && routePath === "/healthz") {
        const mem = process.memoryUsage();
        this.sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          memory: {
            rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
            limitMb: this.deps.config.server.memory_limit_mb,
          },
          concurrency: {
            activeWorkflows: this.deps.workflowSemaphore.activeCount,
            maxWorkflows: this.deps.workflowSemaphore.limit,
            activeCliSubprocesses: this.deps.cliSemaphore.activeCount,
            maxCliSubprocesses: this.deps.cliSemaphore.limit,
          },
          bots: this.deps.feishuChannel.getBotStatuses(),
          agents: this.deps.agentRegistry.getSnapshots().map((a) => ({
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

      // GET /api/agents (read-only AgentRegistry snapshots)
      if (method === "GET" && routePath === "/api/agents") {
        const agents = this.deps.agentRegistry.getSnapshots();
        this.sendJson(res, 200, {
          count: agents.length,
          defaultHarness: this.deps.agentRegistry.defaultHarness,
          agents,
        });
        return;
      }

      // POST /api/agents/:id/abort (abort specific sessionId or all sessions for agent)
      const agentAbortMatch = routePath.match(/^\/api\/agents\/([^/]+)\/abort$/);
      if (method === "POST" && agentAbortMatch) {
        const agentId = decodeURIComponent(agentAbortMatch[1]);
        const body: Record<string, any> = await readJsonBody(req).catch(() => ({}));
        const rawSessionId = body.sessionId ?? urlObj.searchParams.get("sessionId");
        const sessionId =
          typeof rawSessionId === "string" && rawSessionId.trim().length > 0
            ? rawSessionId.trim()
            : undefined;
        const reason =
          typeof body.reason === "string" && body.reason.trim().length > 0
            ? body.reason.trim()
            : undefined;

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
        const agentId = decodeURIComponent(agentGetMatch[1]);
        const snapshot = this.deps.agentRegistry.getSnapshot(agentId);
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

      // GET /api/dashboard/projects
      if (method === "GET" && routePath === "/api/dashboard/projects") {
        const daysRaw = urlObj.searchParams.get("days");
        const days = daysRaw ? Number(daysRaw) : undefined;
        const allRuns = this.deps.store.listWorkflowRuns();
        const filteredRuns = this.deps.store.listWorkflowRuns({
          date: urlObj.searchParams.get("date") || undefined,
          days: Number.isFinite(days) ? days : undefined,
          q: urlObj.searchParams.get("q") || undefined,
          status: urlObj.searchParams.get("status") || undefined,
        });
        const botStatuses = Object.values(this.deps.feishuChannel.getBotStatuses());
        const botsOnline = botStatuses.filter((b) => b.connected).length;
        const rssMb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
        this.sendJson(res, 200, {
          memoryRssMb: rssMb,
          botsOnline,
          botsTotal: botStatuses.length,
          totalCount: allRuns.length,
          filteredCount: filteredRuns.length,
          summary: computeDashboardSummary(allRuns),
          projects: filteredRuns.map(mapRunToDashboardDTO),
        });
        return;
      }

      // POST /api/dashboard/projects/:runId/open-feishu (uses lark-cli to locate thread/group AppLink)
      const openFeishuMatch = routePath.match(
        /^\/api\/dashboard\/projects\/([^/]+)\/open-feishu$/,
      );
      if (method === "POST" && openFeishuMatch) {
        const runId = decodeURIComponent(openFeishuMatch[1]);
        const body = await readJsonBody(req);
        const target = body.target === "group" ? "group" : "thread";
        const resolved = await this.deps.feishuChannel.resolveFeishuDeepLink(
          runId,
          target,
        );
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
        const runId = decodeURIComponent(decisionMatch[1]);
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
        const updated = await this.deps.feishuChannel.applyStageDecision({
          runId,
          decision: decision as StageDecisionKind,
          feedback: body.feedback ? String(body.feedback) : undefined,
          repoUrl: body.repoUrl ? String(body.repoUrl) : undefined,
          decidedBy: String(body.decidedBy || "dashboard_owner"),
        });
        if (!updated) {
          this.sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        this.sendJson(res, 200, { ok: true, project: mapRunToDashboardDTO(updated) });
        return;
      }

      // POST /api/chat
      if (method === "POST" && routePath === "/api/chat") {
        const body = await readJsonBody(req);
        const role = String(body.role || "commander");
        const message = String(body.message || "").trim();
        if (!message) {
          this.sendJson(res, 400, { error: "message is required" });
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
          workspaceDir:
            typeof body.workspaceDir === "string" && body.workspaceDir.trim()
              ? body.workspaceDir.trim()
              : this.deps.config.server.workspace_root,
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
        const body = await readJsonBody(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          this.sendJson(res, 400, { error: "prompt is required" });
          return;
        }
        const kind = (body.kind || "research") as WorkflowKind;
        const run = this.deps.feishuChannel.createRunAndBindThread({
          prompt,
          projectName: body.projectName ? String(body.projectName) : undefined,
          kind,
          repoUrl: body.repoUrl ? String(body.repoUrl) : null,
        });
        if (body.autoStart !== false) {
          void this.deps.feishuChannel.launchDispatchedRun(run.run_id);
        }
        this.sendJson(res, 201, { ok: true, workflow: run });
        return;
      }

      // GET /api/workflows/:runId/transitions
      const wfTransMatch = routePath.match(/^\/api\/workflows\/([^/]+)\/transitions$/);
      if (method === "GET" && wfTransMatch) {
        const runId = decodeURIComponent(wfTransMatch[1]);
        this.sendJson(res, 200, {
          runId,
          transitions: this.deps.store.listStatusTransitions(runId, 200),
        });
        return;
      }

      // GET /api/workflows/:runId
      const wfMatch = routePath.match(/^\/api\/workflows\/([^/]+)$/);
      if (method === "GET" && wfMatch) {
        const runId = decodeURIComponent(wfMatch[1]);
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
        const arbId = decodeURIComponent(arbMatch[1]);
        const body = await readJsonBody(req);
        const decision = String(body.decision || "").trim();
        if (!decision) {
          this.sendJson(res, 400, { error: "decision is required" });
          return;
        }
        const out = await this.deps.feishuChannel.resolveArbitration(
          arbId,
          decision,
          String(body.decidedBy || "http_api"),
        );
        if (!out.ok) {
          this.sendJson(res, 404, { error: `Pending arbitration not found: ${arbId}` });
          return;
        }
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
        const fileToken = decodeURIComponent(docApplyMatch[1]);
        const body: Record<string, any> = await readJsonBody(req).catch(() => ({}));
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
    if (typeof prefix === "string" && prefix.startsWith("/")) {
      return prefix.replace(/\/+$/, "");
    }
    return "";
  }

  private serveAssetWithFallback(routePath: string, res: http.ServerResponse): void {
    const fileName = routePath.endsWith("banner.png") ? "banner.png" : "favicon.png";
    const assetPath = path.resolve(
      process.cwd(),
      this.deps.config.server.assets_dir || "assets/web",
      fileName,
    );
    if (fs.existsSync(assetPath) && fs.statSync(assetPath).isFile()) {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "public, max-age=300",
      });
      fs.createReadStream(assetPath).pipe(res);
      return;
    }

    const svg = fileName === "banner.png" ? FALLBACK_BANNER_SVG : FALLBACK_FAVICON_SVG;
    res.writeHead(200, {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    });
    res.end(svg);
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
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
  return JSON.parse(raw);
}
