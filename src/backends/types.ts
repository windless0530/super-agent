import type { BackendKind, RoleModelConfig, RoleName } from "../config/schema.js";

export type ContentPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
      base64: string;
    };

export interface ChatMessage {
  role: "user" | "assistant";
  content: string | ContentPart[];
  pinned?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolTraceEntry {
  tool: string;
  input?: unknown;
  outputPreview?: string;
  isError?: boolean;
  timestamp: string;
  durationMs?: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens: number;
}

export interface AgentExecutionRequest {
  role: RoleName;
  roleConfig: RoleModelConfig;
  systemPrompt: string;
  messages: ChatMessage[];
  cwd?: string;
  addDirs?: string[];
  tools?: ToolDefinition[];
  executeTool?: (name: string, input: Record<string, unknown>) => Promise<string | ContentPart[]>;
  jsonSchema?: Record<string, unknown>;
  idleTimeoutMs?: number;
  hardTimeoutMs?: number;
  maxTimeoutRetries?: number;
  maxLengthContinuations?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolTrace?: (entry: ToolTraceEntry) => void;
}

export interface AgentExecutionResult {
  text: string;
  backend: BackendKind;
  model: string;
  finishReason: "stop" | "length" | "tool_use" | "timeout" | "error";
  toolTrace: ToolTraceEntry[];
  usage: TokenUsage;
  durationMs: number;
  sessionId?: string;
  continuations?: number;
}

export interface AgentBackend {
  readonly kind: BackendKind;
  execute(req: AgentExecutionRequest): Promise<AgentExecutionResult>;
}
