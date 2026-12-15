import crypto from "node:crypto";
import path from "node:path";
import type {
  CloudRunnerEndpointConfig,
  HarnessKind,
  RoleModelConfig,
  RoleName,
} from "../config/schema.js";
import {
  ToolRegistry,
  type ToolPermissionScope,
} from "../runtime/tool-registry.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import {
  AgentAbortError,
  type ActiveSessionSnapshot,
  type AgentBudgets,
  type AgentExecutionTelemetryEvent,
  type AgentExternalIdentity,
  type AgentHarness,
  type AgentSessionInput,
  type AgentSnapshot,
  type AgentStatus,
  type AgentToolPolicy,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
  type TokenUsage,
  type ToolTraceEntry,
} from "./types.js";

export interface ActiveSessionRecord {
  readonly sessionId: string;
  readonly startedAtMs: number;
  readonly startedAt: string;
  readonly workspaceRoot: string;
  readonly abortController: AbortController;
  readonly toolRegistry: ToolRegistry;
  readonly label?: string;
}

export interface AgentConfig {
  id: string;
  role: RoleName;
  displayName: string;
  harness: AgentHarness;
  model: string;
  roleConfig: RoleModelConfig;
  budgets: AgentBudgets;
  toolPolicy: AgentToolPolicy;
  defaultSkills: string[];
  defaultWorkspaceRoot: string;
  externalIdentity?: AgentExternalIdentity;
  cloudRunnerConfig?: CloudRunnerEndpointConfig;
  skillCatalog?: HostSkillCatalog;
  createToolRegistry?: (opts: {
    sessionId: string;
    workspaceRoot: string;
    toolPolicy: AgentToolPolicy;
    skillCatalog?: HostSkillCatalog;
  }) => ToolRegistry;
}

const DEGRADED_CONSECUTIVE_FAILURE_THRESHOLD = 3;

/**
 * First-class fixed-role Agent singleton resident in-process.
 *
 * Aggregates immutable role identity, harness binding, model, budgets, toolPolicy,
 * defaultSkills, and optional external identity (e.g. Feishu Bot).
 *
 * NEVER stores shared mutable execution context on the instance: every `run(input)`
 * dynamically allocates an isolated `sessionId`, fresh `ToolRegistry`, isolated
 * `workspaceRoot`, and independent `AbortController`, tracked in `activeSessions`.
 */
export class Agent {
  readonly id: string;
  readonly role: RoleName;
  readonly displayName: string;
  readonly harness: AgentHarness;
  readonly model: string;
  readonly roleConfig: Readonly<RoleModelConfig>;
  readonly budgets: Readonly<AgentBudgets>;
  readonly toolPolicy: Readonly<AgentToolPolicy>;
  readonly defaultSkills: readonly string[];
  readonly externalIdentity?: Readonly<AgentExternalIdentity>;

  private readonly defaultWorkspaceRoot: string;
  private readonly cloudRunnerConfig?: CloudRunnerEndpointConfig;
  private readonly skillCatalog?: HostSkillCatalog;
  private readonly createToolRegistry: NonNullable<AgentConfig["createToolRegistry"]>;

  private readonly activeSessions = new Map<string, ActiveSessionRecord>();
  private totalRunsCount = 0;
  private failedRunsCount = 0;
  private consecutiveFailuresCount = 0;
  private readonly cumulativeUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
  private lastErrorMessage: string | null = null;
  private lastErrorTimestamp: string | null = null;
  private lastRunTimestamp: string | null = null;
  private usageListener:
    | ((event: { role: RoleName; label?: string; workspaceRoot: string; usage: TokenUsage }) => void)
    | null = null;
  private executionListener:
    | ((event: AgentExecutionTelemetryEvent) => void)
    | null = null;

  constructor(cfg: AgentConfig) {
    this.id = cfg.id;
    this.role = cfg.role;
    this.displayName = cfg.displayName;
    this.harness = cfg.harness;
    this.model = cfg.model;
    this.roleConfig = Object.freeze({ ...cfg.roleConfig });
    this.budgets = Object.freeze({ ...cfg.budgets });
    this.toolPolicy = Object.freeze({
      allowWrite: cfg.toolPolicy.allowWrite,
      allowShell: cfg.toolPolicy.allowShell,
      allowedTools: cfg.toolPolicy.allowedTools
        ? [...cfg.toolPolicy.allowedTools]
        : undefined,
      deniedTools: cfg.toolPolicy.deniedTools
        ? [...cfg.toolPolicy.deniedTools]
        : undefined,
    });
    this.defaultSkills = Object.freeze([...cfg.defaultSkills]);
    this.defaultWorkspaceRoot = path.resolve(cfg.defaultWorkspaceRoot);
    this.externalIdentity = cfg.externalIdentity
      ? Object.freeze({ ...cfg.externalIdentity })
      : undefined;
    this.cloudRunnerConfig = cfg.cloudRunnerConfig;
    this.skillCatalog = cfg.skillCatalog;
    this.createToolRegistry =
      cfg.createToolRegistry ??
      (({ toolPolicy, skillCatalog }) =>
        new ToolRegistry(skillCatalog, {
          allowedTools: toolPolicy.allowedTools,
          deniedTools: toolPolicy.deniedTools,
        }));
  }

  get harnessKind(): HarnessKind {
    return this.harness.kind;
  }

  /**
   * Dynamically aggregated status:
   * - `busy`: activeSessions.size > 0
   * - `degraded`: idle and consecutiveFailures >= 3 (resets to 0 on next success)
   * - `idle`: no active sessions and consecutiveFailures < 3
   */
  get status(): AgentStatus {
    if (this.activeSessions.size > 0) {
      return "busy";
    }
    if (this.consecutiveFailuresCount >= DEGRADED_CONSECUTIVE_FAILURE_THRESHOLD) {
      return "degraded";
    }
    return "idle";
  }

  get totalRuns(): number {
    return this.totalRunsCount;
  }

  get failedRuns(): number {
    return this.failedRunsCount;
  }

  get consecutiveFailures(): number {
    return this.consecutiveFailuresCount;
  }

  get totalUsage(): TokenUsage {
    return { ...this.cumulativeUsage };
  }

  get lastError(): string | null {
    return this.lastErrorMessage;
  }

  setUsageListener(
    listener:
      | ((event: { role: RoleName; label?: string; workspaceRoot: string; usage: TokenUsage }) => void)
      | null,
  ): void {
    this.usageListener = listener;
  }

  setExecutionListener(
    listener: ((event: AgentExecutionTelemetryEvent) => void) | null,
  ): void {
    this.executionListener = listener;
  }

  getActiveSessionIds(): string[] {
    return Array.from(this.activeSessions.keys());
  }

  async run(input: AgentSessionInput): Promise<HarnessExecutionResult> {
    const sessionId =
      input.sessionId?.trim() ||
      `${this.id}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

    if (this.activeSessions.has(sessionId)) {
      throw new Error(
        `Session "${sessionId}" is already active on agent "${this.id}"`,
      );
    }

    const workspaceRoot = path.resolve(
      input.workspaceDir || this.defaultWorkspaceRoot,
    );
    const abortController = new AbortController();
    const toolRegistry = this.createToolRegistry({
      sessionId,
      workspaceRoot,
      toolPolicy: this.toolPolicy,
      skillCatalog: this.skillCatalog,
    });

    const toolScope: ToolPermissionScope = {
      role: this.role,
      workspaceDir: workspaceRoot,
      allowWrite: input.scope?.allowWrite ?? this.toolPolicy.allowWrite,
      allowShell: input.scope?.allowShell ?? this.toolPolicy.allowShell,
      scopedDocToken: input.scope?.scopedDocToken,
    };

    const startedAtMs = Date.now();
    const record: ActiveSessionRecord = {
      sessionId,
      startedAtMs,
      startedAt: new Date(startedAtMs).toISOString(),
      workspaceRoot,
      abortController,
      toolRegistry,
      label: input.label,
    };
    this.activeSessions.set(sessionId, record);

    const onExternalAbort = () => {
      abortController.abort(
        input.signal?.reason ?? new AgentAbortError(`Session ${sessionId} aborted by caller`),
      );
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const ctx: HarnessExecutionContext = {
      sessionId,
      agentId: this.id,
      role: this.role,
      displayName: this.displayName,
      model: this.model,
      roleConfig: this.roleConfig,
      budgets: this.budgets,
      toolPolicy: this.toolPolicy,
      toolScope,
      toolRegistry,
      defaultSkills: this.defaultSkills,
      workspaceRoot,
      addDirs: input.addDirs ? [...input.addDirs] : undefined,
      systemPrompt: input.systemPrompt,
      messages: input.messages.map((m) => ({ ...m })),
      jsonSchema: input.jsonSchema,
      signal: abortController.signal,
      externalIdentity: this.externalIdentity,
      cloudRunnerConfig: this.cloudRunnerConfig,
      onTextDelta: input.onTextDelta,
      onToolTrace: input.onToolTrace,
    };

    try {
      const result = await this.harness.execute(ctx);

      this.totalRunsCount += 1;
      this.consecutiveFailuresCount = 0;
      this.lastRunTimestamp = new Date().toISOString();
      this.accumulateUsage(result.usage);
      if (this.usageListener && result.usage) {
        try {
          this.usageListener({
            role: this.role,
            label: input.label,
            workspaceRoot,
            usage: result.usage,
          });
        } catch {
          // usage telemetry must never break agent execution
        }
      }

      if (this.executionListener) {
        try {
          this.executionListener({
            role: this.role,
            model: result.model || this.model,
            harness: result.harness || this.harness.kind,
            label: input.label,
            runId: input.runId,
            stage: input.stage,
            correlationId: input.correlationId,
            workspaceRoot,
            durationMs: result.durationMs ?? Math.max(0, Date.now() - startedAtMs),
            success: true,
            usage: result.usage,
            toolTrace: result.toolTrace || [],
          });
        } catch {
          // execution telemetry must never break agent execution
        }
      }

      return {
        ...result,
        sessionId: result.sessionId || sessionId,
      };
    } catch (err) {
      this.totalRunsCount += 1;
      this.failedRunsCount += 1;
      this.lastRunTimestamp = new Date().toISOString();
      this.lastErrorTimestamp = this.lastRunTimestamp;
      this.lastErrorMessage = err instanceof Error ? err.message : String(err);
      const isAbort = err instanceof AgentAbortError;
      // User-initiated aborts should NOT count toward consecutive health failures / degraded state
      if (!isAbort) {
        this.consecutiveFailuresCount += 1;
      }
      if (this.executionListener && !isAbort) {
        const rawTrace =
          err instanceof Error && "toolTrace" in err
            ? (err as Error & { toolTrace?: unknown }).toolTrace
            : undefined;
        const partialTrace: ToolTraceEntry[] = Array.isArray(rawTrace)
          ? (rawTrace as ToolTraceEntry[])
          : [];
        try {
          this.executionListener({
            role: this.role,
            model: this.model,
            harness: this.harness.kind,
            label: input.label,
            runId: input.runId,
            stage: input.stage,
            correlationId: input.correlationId,
            workspaceRoot,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            success: false,
            errorMessage: this.lastErrorMessage,
            toolTrace: partialTrace,
          });
        } catch {
          // ignore telemetry error
        }
      }
      throw err;
    } finally {
      this.activeSessions.delete(sessionId);
      input.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Abort a single active session by sessionId without impacting other concurrent sessions.
   */
  abort(sessionId: string, reason?: string): boolean {
    const session = this.activeSessions.get(sessionId);
    if (!session) return false;
    session.abortController.abort(
      new AgentAbortError(
        reason || `Session "${sessionId}" on agent "${this.id}" was aborted`,
      ),
    );
    return true;
  }

  /**
   * Abort all currently active sessions on this agent.
   */
  abortAll(reason?: string): string[] {
    const ids: string[] = [];
    for (const [sessionId, session] of this.activeSessions.entries()) {
      ids.push(sessionId);
      session.abortController.abort(
        new AgentAbortError(
          reason || `All sessions on agent "${this.id}" were aborted`,
        ),
      );
    }
    return ids;
  }

  /**
   * Read-only serializable observability snapshot.
   */
  getSnapshot(): AgentSnapshot {
    const now = Date.now();
    const sessions: ActiveSessionSnapshot[] = Array.from(
      this.activeSessions.values(),
    ).map((s) => ({
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      workspaceRoot: s.workspaceRoot,
      durationMs: Math.max(0, now - s.startedAtMs),
      label: s.label,
    }));

    return {
      id: this.id,
      role: this.role,
      displayName: this.displayName,
      status: this.status,
      harness: this.harness.kind,
      model: this.model,
      budgets: { ...this.budgets },
      toolPolicy: {
        allowWrite: this.toolPolicy.allowWrite,
        allowShell: this.toolPolicy.allowShell,
        allowedTools: this.toolPolicy.allowedTools
          ? [...this.toolPolicy.allowedTools]
          : undefined,
        deniedTools: this.toolPolicy.deniedTools
          ? [...this.toolPolicy.deniedTools]
          : undefined,
      },
      defaultSkills: [...this.defaultSkills],
      externalIdentity: this.externalIdentity
        ? structuredClone(this.externalIdentity)
        : undefined,
      activeSessionCount: sessions.length,
      activeSessions: sessions,
      totalRuns: this.totalRunsCount,
      failedRuns: this.failedRunsCount,
      consecutiveFailures: this.consecutiveFailuresCount,
      totalUsage: { ...this.cumulativeUsage },
      lastError: this.lastErrorMessage,
      lastErrorAt: this.lastErrorTimestamp,
      lastRunAt: this.lastRunTimestamp,
    };
  }

  private accumulateUsage(usage?: TokenUsage): void {
    if (!usage) return;
    const inputTokens = Number(usage.inputTokens || 0);
    const outputTokens = Number(usage.outputTokens || 0);
    const thinkingTokens = Number(usage.thinkingTokens || 0);
    const cacheReadTokens = Number(usage.cacheReadTokens || 0);
    const totalTokens = Number(usage.totalTokens || inputTokens + outputTokens);

    this.cumulativeUsage.inputTokens += inputTokens;
    this.cumulativeUsage.outputTokens += outputTokens;
    this.cumulativeUsage.thinkingTokens =
      (this.cumulativeUsage.thinkingTokens ?? 0) + thinkingTokens;
    this.cumulativeUsage.cacheReadTokens =
      (this.cumulativeUsage.cacheReadTokens ?? 0) + cacheReadTokens;
    this.cumulativeUsage.totalTokens += totalTokens;
  }
}
