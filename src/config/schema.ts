export type RoleName =
  | "commander"
  | "planner"
  | "plan_reviewer"
  | "spec_writer"
  | "developer"
  | "dev_reviewer";

export const ALL_ROLES: readonly RoleName[] = [
  "commander",
  "planner",
  "plan_reviewer",
  "spec_writer",
  "developer",
  "dev_reviewer",
] as const;

export type BackendKind = "direct_http" | "claude_cli" | "agy_cli";

export type HarnessKind =
  | "builtin_loop"
  | "claude_code"
  | "codex_cli"
  | "cloud_runner"
  | "agy_cli";

export interface RoleToolPolicyConfig {
  allow_write?: boolean;
  allow_shell?: boolean;
  allowed_tools?: string[];
  denied_tools?: string[];
}

export interface CloudRunnerEndpointConfig {
  endpoint?: string;
  api_key?: string;
  headers?: Record<string, string>;
}

export interface RoleModelConfig {
  harness?: HarnessKind;
  backend?: BackendKind;
  model?: string;
  settings_file?: string;
  effort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  protocol?: "anthropic" | "openai";
  max_turns: number;
  context_budget_tokens: number;
  model_context_window: number;
  default_skills?: string[];
  tool_policy?: RoleToolPolicyConfig;
  cloud_runner?: CloudRunnerEndpointConfig;
}

export interface BotConfig {
  display_name: string;
  app_id: string;
  open_id: string;
  lark_cli_profile?: string;
}

export interface BotCredentials {
  app_id: string;
  app_secret: string;
  open_id?: string;
  display_name?: string;
}

export interface RuntimeConfig {
  server: {
    host: string;
    port: number;
    base_path: string;
    public_url: string;
    preview_url_template: string;
    preview_port_min: number;
    preview_port_max: number;
    db_path: string;
    metrics_db_path?: string;
    workspace_root: string;
    assets_dir: string;
    memory_limit_mb: number;
    api_token_file?: string;
    allow_replay?: boolean;
  };
  concurrency: {
    max_concurrent_workflows: number;
    max_concurrent_cli_subprocesses: number;
    comment_poll_interval_ms: number;
    outbox_poll_interval_ms: number;
    card_callback_probe_interval_ms: number;
  };
  skills: {
    host_skill_dirs: string[];
    reload_ttl_ms: number;
    max_file_bytes: number;
    default_doc_skills: string[];
  };
  intents?: {
    config_file?: string;
  };
  users?: {
    config_file?: string;
  };
  git: {
    platform: "github" | "gitlab" | "gitee" | "custom";
    default_namespace: string;
    auth_mode: "ssh" | "https";
    auto_create_repo: boolean;
    branch_prefix: string;
    protected_branches: string[];
    custom_web_base_url?: string;
  };
  feishu: {
    edition: "personal" | "enterprise";
    owner_open_id: string;
    owner_union_id?: string;
    credentials_file: string;
    drive_root_folder: string;
    enable_user_fallback_for_media: boolean;
    chat_group_labels: {
      research?: string;
      development?: string;
    };
    bots: Record<RoleName, BotConfig>;
  };
  models: {
    default_harness?: HarnessKind;
    defaults: {
      default_harness?: HarnessKind;
      model_context_window: number;
      sse_idle_timeout_ms: number;
      hard_timeout_ms: number;
      max_timeout_retries: number;
      max_length_continuations: number;
      cloud_runner?: CloudRunnerEndpointConfig;
    };
    roles: Record<RoleName, RoleModelConfig>;
  };
}

export function mapLegacyBackendToHarness(backend: BackendKind): HarnessKind {
  switch (backend) {
    case "direct_http":
      return "builtin_loop";
    case "claude_cli":
      return "claude_code";
    case "agy_cli":
      return "agy_cli";
  }
}

export function resolveRoleHarnessKind(
  config: RuntimeConfig,
  role: RoleName,
): HarnessKind {
  const roleCfg = config.models.roles[role];
  if (roleCfg?.harness) {
    return roleCfg.harness;
  }
  if (roleCfg?.backend) {
    return mapLegacyBackendToHarness(roleCfg.backend);
  }
  return (
    config.models.default_harness ??
    config.models.defaults?.default_harness ??
    "builtin_loop"
  );
}
