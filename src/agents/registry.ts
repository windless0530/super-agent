import {
  ALL_ROLES,
  resolveRoleHarnessKind,
  type HarnessKind,
  type RoleName,
  type RuntimeConfig,
} from "../config/schema.js";
import { DirectHttpLLMClient, type LLMClient } from "../runtime/llm-client.js";
import type { Semaphore } from "../runtime/semaphore.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import { Agent, type AgentConfig } from "./agent.js";
import { HarnessRegistry } from "./harness.js";
import { AgyCliHarness } from "./harnesses/agy-cli-harness.js";
import { BuiltinLoopHarness } from "./harnesses/builtin-loop-harness.js";
import { ClaudeCodeHarness } from "./harnesses/claude-code-harness.js";
import {
  CloudRunnerHarness,
  type CloudRunnerTransport,
} from "./harnesses/cloud-runner-harness.js";
import { CodexCliHarness } from "./harnesses/codex-cli-harness.js";
import type {
  AgentAbortResult,
  AgentBudgets,
  AgentExecutionTelemetryEvent,
  AgentExternalIdentity,
  AgentSessionInput,
  AgentSnapshot,
  AgentToolPolicy,
  HarnessExecutionResult,
  TokenUsage,
} from "./types.js";

/**
 * Global management registry for resident fixed-role Agent singletons.
 */
export class AgentRegistry {
  private readonly byId = new Map<string, Agent>();
  private readonly byRole = new Map<RoleName, Agent>();
  private readonly defaultHarnessKind: HarnessKind;

  constructor(defaultHarnessKind: HarnessKind = "builtin_loop") {
    this.defaultHarnessKind = defaultHarnessKind;
  }

  get defaultHarness(): HarnessKind {
    return this.defaultHarnessKind;
  }

  register(agent: Agent): this {
    this.byId.set(agent.id, agent);
    this.byRole.set(agent.role, agent);
    return this;
  }

  get(idOrRole: string): Agent | undefined {
    return this.byId.get(idOrRole) ?? this.byRole.get(idOrRole as RoleName);
  }

  require(idOrRole: string): Agent {
    const found = this.get(idOrRole);
    if (!found) {
      throw new Error(`No Agent registered for id/role="${idOrRole}"`);
    }
    return found;
  }

  getByRole(role: RoleName): Agent {
    const found = this.byRole.get(role);
    if (!found) {
      throw new Error(`No Agent registered for role="${role}"`);
    }
    return found;
  }

  list(): Agent[] {
    return Array.from(this.byId.values());
  }

  setUsageListener(
    listener:
      | ((event: {
          role: RoleName;
          label?: string;
          workspaceRoot: string;
          usage: TokenUsage;
        }) => void)
      | null,
  ): void {
    for (const agent of this.list()) {
      agent.setUsageListener(listener);
    }
  }

  setExecutionListener(
    listener: ((event: AgentExecutionTelemetryEvent) => void) | null,
  ): void {
    for (const agent of this.list()) {
      agent.setExecutionListener(listener);
    }
  }

  getSnapshot(idOrRole: string): AgentSnapshot | undefined {
    return this.get(idOrRole)?.getSnapshot();
  }

  getSnapshots(): AgentSnapshot[] {
    return this.list().map((agent) => agent.getSnapshot());
  }

  async run(
    idOrRole: string,
    input: AgentSessionInput,
  ): Promise<HarnessExecutionResult> {
    return this.require(idOrRole).run(input);
  }

  /**
   * Abort either a single session (`sessionId` provided) or all active sessions on an Agent.
   */
  abort(idOrRole: string, sessionId?: string, reason?: string): AgentAbortResult {
    const agent = this.get(idOrRole);
    if (!agent) {
      return {
        found: false,
        aborted: false,
        abortedSessionIds: [],
      };
    }

    if (sessionId) {
      const ok = agent.abort(sessionId, reason);
      return {
        found: true,
        agentId: agent.id,
        role: agent.role,
        aborted: ok,
        abortedSessionIds: ok ? [sessionId] : [],
      };
    }

    const abortedSessionIds = agent.abortAll(reason);
    return {
      found: true,
      agentId: agent.id,
      role: agent.role,
      aborted: abortedSessionIds.length > 0,
      abortedSessionIds,
    };
  }

  /**
   * Abort all active sessions across every registered Agent.
   */
  abortAll(reason?: string): Record<string, string[]> {
    const summary: Record<string, string[]> = {};
    for (const agent of this.list()) {
      const ids = agent.abortAll(reason);
      if (ids.length > 0) {
        summary[agent.id] = ids;
      }
    }
    return summary;
  }
}

export interface CreateDefaultHarnessesOptions {
  cliSemaphore: Semaphore;
  llmClient?: LLMClient;
  cloudRunnerTransport?: CloudRunnerTransport;
  config?: RuntimeConfig;
}

export function createDefaultHarnessRegistry(
  opts: CreateDefaultHarnessesOptions,
): HarnessRegistry {
  const registry = new HarnessRegistry();
  registry.register(
    new BuiltinLoopHarness(opts.llmClient ?? new DirectHttpLLMClient()),
  );
  registry.register(new ClaudeCodeHarness(opts.cliSemaphore));
  registry.register(new CodexCliHarness(opts.cliSemaphore));
  registry.register(
    new CloudRunnerHarness({
      defaultConfig: opts.config?.models.defaults.cloud_runner,
      transport: opts.cloudRunnerTransport,
    }),
  );
  registry.register(new AgyCliHarness(opts.cliSemaphore));
  return registry;
}

export function defaultToolPolicyForRole(
  role: RoleName,
  override?: RuntimeConfig["models"]["roles"][RoleName]["tool_policy"],
): AgentToolPolicy {
  const isDeveloper = role === "developer";
  return {
    allowWrite: override?.allow_write ?? isDeveloper,
    allowShell: override?.allow_shell ?? isDeveloper,
    allowedTools: override?.allowed_tools ? [...override.allowed_tools] : undefined,
    deniedTools: override?.denied_tools ? [...override.denied_tools] : undefined,
  };
}

export function defaultSkillsForRole(
  role: RoleName,
  config: RuntimeConfig,
): string[] {
  const roleCfg = config.models.roles[role];
  if (roleCfg?.default_skills) {
    return [...roleCfg.default_skills];
  }
  if (role === "planner" || role === "spec_writer") {
    return [...(config.skills.default_doc_skills || [])];
  }
  return [];
}

export interface CreateAgentRegistryOptions {
  config: RuntimeConfig;
  harnesses: HarnessRegistry;
  skillCatalog?: HostSkillCatalog;
  createToolRegistry?: AgentConfig["createToolRegistry"];
}

/**
 * Instantiates the resident fixed-role Agent singletons for all configured roles
 * and registers them in a new AgentRegistry.
 */
export function createAgentRegistryFromConfig(
  opts: CreateAgentRegistryOptions,
): AgentRegistry {
  const { config, harnesses, skillCatalog, createToolRegistry } = opts;
  const defaultHarness =
    config.models.default_harness ??
    config.models.defaults.default_harness ??
    "builtin_loop";
  const registry = new AgentRegistry(defaultHarness);

  for (const role of ALL_ROLES) {
    const roleCfg = config.models.roles[role];
    const harnessKind = resolveRoleHarnessKind(config, role);
    const harness = harnesses.get(harnessKind);
    const botCfg = config.feishu.bots[role];

    const budgets: AgentBudgets = {
      maxTurns: roleCfg.max_turns,
      contextBudgetTokens: roleCfg.context_budget_tokens,
      modelContextWindow:
        roleCfg.model_context_window ||
        config.models.defaults.model_context_window,
      idleTimeoutMs: config.models.defaults.sse_idle_timeout_ms,
      hardTimeoutMs: config.models.defaults.hard_timeout_ms,
      maxTimeoutRetries: config.models.defaults.max_timeout_retries,
      maxLengthContinuations: config.models.defaults.max_length_continuations,
    };

    const externalIdentity: AgentExternalIdentity | undefined = botCfg
      ? {
          feishuBot: {
            appId: botCfg.app_id,
            openId: botCfg.open_id,
            displayName: botCfg.display_name,
            larkCliProfile: botCfg.lark_cli_profile,
          },
        }
      : undefined;

    const agent = new Agent({
      id: role,
      role,
      displayName: botCfg?.display_name || role,
      harness,
      model: roleCfg.model || "",
      roleConfig: roleCfg,
      budgets,
      toolPolicy: defaultToolPolicyForRole(role, roleCfg.tool_policy),
      defaultSkills: defaultSkillsForRole(role, config),
      defaultWorkspaceRoot: config.server.workspace_root,
      externalIdentity,
      cloudRunnerConfig:
        roleCfg.cloud_runner ?? config.models.defaults.cloud_runner,
      skillCatalog,
      createToolRegistry,
    });

    registry.register(agent);
  }

  return registry;
}
