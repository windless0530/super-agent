import type {
  BackendKind,
  CloudRunnerEndpointConfig,
  HarnessKind,
  RoleModelConfig,
  RoleName,
} from "../config/schema.js";
import type {
  ChatMessage,
  ContentPart,
  TokenUsage,
  ToolDefinition,
  ToolTraceEntry,
} from "../runtime/model-types.js";
import type {
  ToolPermissionScope,
  ToolRegistry,
} from "../runtime/tool-registry.js";

export type {
  ChatMessage,
  ContentPart,
  HarnessKind,
  TokenUsage,
  ToolDefinition,
  ToolTraceEntry,
};

export class AgentAbortError extends Error {
  constructor(message = "Agent session aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "AbortError";
}

export interface AgentBudgets {
  maxTurns: number;
  contextBudgetTokens: number;
  modelContextWindow: number;
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  maxTimeoutRetries: number;
  maxLengthContinuations: number;
}

export interface AgentToolPolicy {
  allowWrite: boolean;
  allowShell: boolean;
  allowedTools?: string[];
  deniedTools?: string[];
}

export interface FeishuBotIdentity {
  appId: string;
  openId: string;
  displayName: string;
  larkCliProfile?: string;
}

export interface AgentExternalIdentity {
  feishuBot?: FeishuBotIdentity;
  [provider: string]: unknown;
}

/**
 * Isolated per-run execution context constructed by Agent.run() and passed to AgentHarness.execute(ctx).
 * Never shared across concurrent runs on the same Agent singleton.
 */
export interface HarnessExecutionContext {
  readonly sessionId: string;
  readonly agentId: string;
  readonly role: RoleName;
  readonly displayName: string;
  readonly model: string;
  readonly roleConfig: RoleModelConfig;
  readonly budgets: AgentBudgets;
  readonly toolPolicy: AgentToolPolicy;
  readonly toolScope: ToolPermissionScope;
  readonly toolRegistry: ToolRegistry;
  readonly defaultSkills: readonly string[];
  readonly workspaceRoot: string;
  readonly addDirs?: readonly string[];
  readonly systemPrompt: string;
  readonly messages: readonly ChatMessage[];
  readonly jsonSchema?: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly externalIdentity?: AgentExternalIdentity;
  readonly cloudRunnerConfig?: CloudRunnerEndpointConfig;
  readonly onTextDelta?: (delta: string) => void;
  readonly onToolTrace?: (entry: ToolTraceEntry) => void;
}

export interface HarnessExecutionResult {
  text: string;
  harness: HarnessKind;
  backend?: BackendKind;
  model: string;
  finishReason: "stop" | "length" | "tool_use" | "timeout" | "error" | "aborted";
  toolTrace: ToolTraceEntry[];
  usage: TokenUsage;
  durationMs: number;
  sessionId?: string;
  harnessSessionId?: string;
  continuations?: number;
}

/**
 * First-class pluggable execution backend interface.
 * Intentionally exposes ONLY `kind` and `execute(ctx)` to completely shield callers from underlying runtime details.
 */
export interface AgentHarness {
  readonly kind: HarnessKind;
  execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult>;
}

export interface AgentSessionInput {
  sessionId?: string;
  label?: string;
  runId?: string;
  stage?: "intake" | "research" | "development" | "comment_edit" | "system";
  correlationId?: string;
  systemPrompt: string;
  messages: ChatMessage[];
  workspaceDir?: string;
  addDirs?: string[];
  scope?: Partial<ToolPermissionScope>;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolTrace?: (entry: ToolTraceEntry) => void;
}

export interface AgentExecutionTelemetryEvent {
  role: RoleName;
  model: string;
  harness: HarnessKind;
  label?: string;
  runId?: string;
  stage?: "intake" | "research" | "development" | "comment_edit" | "system";
  correlationId?: string;
  workspaceRoot: string;
  durationMs: number;
  success: boolean;
  aborted?: boolean;
  errorMessage?: string;
  usage?: TokenUsage;
  toolTrace: ToolTraceEntry[];
}

export type AgentStatus = "idle" | "busy" | "degraded";

export interface ActiveSessionSnapshot {
  sessionId: string;
  startedAt: string;
  workspaceRoot: string;
  durationMs: number;
  label?: string;
}

export interface AgentSnapshot {
  id: string;
  role: RoleName;
  displayName: string;
  status: AgentStatus;
  harness: HarnessKind;
  model: string;
  budgets: AgentBudgets;
  toolPolicy: AgentToolPolicy;
  defaultSkills: string[];
  externalIdentity?: AgentExternalIdentity;
  activeSessionCount: number;
  activeSessions: ActiveSessionSnapshot[];
  totalRuns: number;
  failedRuns: number;
  consecutiveFailures: number;
  totalUsage: TokenUsage;
  lastError: string | null;
  lastErrorAt: string | null;
  lastRunAt: string | null;
}

export interface AgentAbortResult {
  found: boolean;
  agentId?: string;
  role?: RoleName;
  aborted: boolean;
  abortedSessionIds: string[];
}
