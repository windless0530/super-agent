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

export interface RoleModelConfig {
  backend: BackendKind;
  model?: string;
  settings_file?: string;
  effort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  protocol?: "anthropic" | "openai";
  max_turns: number;
  context_budget_tokens: number;
  model_context_window: number;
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
    workspace_root: string;
    assets_dir: string;
    memory_limit_mb: number;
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
    defaults: {
      model_context_window: number;
      sse_idle_timeout_ms: number;
      hard_timeout_ms: number;
      max_timeout_retries: number;
      max_length_continuations: number;
    };
    roles: Record<RoleName, RoleModelConfig>;
  };
}
