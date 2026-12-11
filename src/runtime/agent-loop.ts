import type { BackendRegistry } from "../backends/registry.js";
import type {
  AgentExecutionResult,
  ChatMessage,
  ToolTraceEntry,
} from "../backends/types.js";
import type { RoleName, RuntimeConfig } from "../config/schema.js";
import { estimateTextTokens, trimConversationHistory } from "./context-budget.js";
import {
  defaultScopeForRole,
  type ToolPermissionScope,
  type ToolRegistry,
} from "./tool-registry.js";

export interface AgentRunInput {
  role: RoleName;
  systemPrompt: string;
  messages: ChatMessage[];
  workspaceDir: string;
  addDirs?: string[];
  scope?: ToolPermissionScope;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolTrace?: (entry: ToolTraceEntry) => void;
}

export class AgentLoop {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly backends: BackendRegistry,
    private readonly tools: ToolRegistry,
  ) {}

  async run(input: AgentRunInput): Promise<AgentExecutionResult> {
    const roleConfig = this.config.models.roles[input.role];
    const scope =
      input.scope ?? defaultScopeForRole(input.role, input.workspaceDir);
    const systemTokens = estimateTextTokens(input.systemPrompt);
    const trimmed = trimConversationHistory(
      input.messages,
      roleConfig.context_budget_tokens,
      systemTokens,
    );

    const availableTools = this.tools.listForScope(scope);

    return this.backends.execute({
      role: input.role,
      roleConfig,
      systemPrompt: input.systemPrompt,
      messages: trimmed.messages,
      cwd: input.workspaceDir,
      addDirs: input.addDirs,
      tools: roleConfig.backend === "direct_http" ? availableTools : undefined,
      executeTool:
        roleConfig.backend === "direct_http"
          ? (name, args) => this.tools.execute(name, args, scope)
          : undefined,
      jsonSchema: input.jsonSchema,
      idleTimeoutMs: this.config.models.defaults.sse_idle_timeout_ms,
      hardTimeoutMs: this.config.models.defaults.hard_timeout_ms,
      maxTimeoutRetries: this.config.models.defaults.max_timeout_retries,
      maxLengthContinuations: this.config.models.defaults.max_length_continuations,
      signal: input.signal,
      onTextDelta: input.onTextDelta,
      onToolTrace: input.onToolTrace,
    });
  }
}
