import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  ALL_ROLES,
  type BotCredentials,
  type RoleName,
  type RuntimeConfig,
} from "./schema.js";

export function expandHome(filePath: string): string {
  if (!filePath) return filePath;
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function loadRuntimeConfig(
  configPath = process.env.SUPER_AGENT_CONFIG ??
    path.resolve(process.cwd(), "config/runtime.yaml"),
): RuntimeConfig {
  const absPath = path.resolve(expandHome(configPath));
  const raw = fs.readFileSync(absPath, "utf8");
  const parsed = YAML.parse(raw) as RuntimeConfig & {
    default_harness?: RuntimeConfig["models"]["default_harness"];
  };

  if (!parsed || !parsed.server || !parsed.feishu || !parsed.models) {
    throw new Error(`Invalid runtime config at ${absPath}`);
  }

  if (!parsed.models.default_harness) {
    parsed.models.default_harness =
      parsed.default_harness ??
      parsed.models.defaults?.default_harness ??
      "builtin_loop";
  }

  parsed.server.db_path = expandHome(parsed.server.db_path);
  parsed.server.workspace_root = expandHome(parsed.server.workspace_root);
  parsed.server.base_path = normalizeBasePath(parsed.server.base_path || "");
  parsed.feishu.credentials_file = expandHome(parsed.feishu.credentials_file);
  parsed.skills.host_skill_dirs = (parsed.skills.host_skill_dirs || []).map(
    (d) => (d.startsWith(".") ? path.resolve(process.cwd(), d) : expandHome(d)),
  );

  for (const role of ALL_ROLES) {
    const rc = parsed.models.roles[role];
    if (!rc) {
      throw new Error(`Missing model configuration for role: ${role}`);
    }
    if (rc.settings_file) {
      rc.settings_file = expandHome(rc.settings_file);
    }
    if (!rc.model_context_window) {
      rc.model_context_window =
        parsed.models.defaults.model_context_window || 1_000_000;
    }
  }

  return parsed;
}

export function normalizeBasePath(basePath: string): string {
  if (!basePath || basePath === "/") return "";
  const withLead = basePath.startsWith("/") ? basePath : `/${basePath}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

export function loadFeishuBotCredentials(
  config: RuntimeConfig,
): Partial<Record<RoleName, BotCredentials>> {
  const credPath = expandHome(config.feishu.credentials_file);
  const result: Partial<Record<RoleName, BotCredentials>> = {};

  if (!fs.existsSync(credPath)) {
    return result;
  }

  const raw = fs.readFileSync(credPath, "utf8");
  const parsed = JSON.parse(raw) as Record<string, any>;

  // Support either { roles: { commander: { app_id, app_secret } } }
  // or { commander: { app_id, app_secret } }
  // or { apps: [ { app_id, app_secret } ] }
  const roleMap = parsed.roles && typeof parsed.roles === "object" ? parsed.roles : parsed;
  const byAppId = new Map<string, BotCredentials>();

  if (Array.isArray(parsed.apps)) {
    for (const item of parsed.apps) {
      const appId = item.app_id || item.appId || item.larkAppId;
      const appSecret = item.app_secret || item.appSecret || item.larkAppSecret;
      if (appId && appSecret) {
        byAppId.set(String(appId), {
          app_id: String(appId),
          app_secret: String(appSecret),
          open_id: item.open_id || item.openId,
          display_name: item.display_name || item.displayName || item.name,
        });
      }
    }
  }

  for (const role of ALL_ROLES) {
    const botCfg = config.feishu.bots[role];
    const direct = roleMap?.[role];
    if (direct && typeof direct === "object") {
      const appId = direct.app_id || direct.appId || botCfg.app_id;
      const appSecret = direct.app_secret || direct.appSecret;
      if (appId && appSecret) {
        result[role] = {
          app_id: String(appId),
          app_secret: String(appSecret),
          open_id: direct.open_id || direct.openId || botCfg.open_id,
          display_name:
            direct.display_name || direct.displayName || botCfg.display_name,
        };
        continue;
      }
    }
    const matched = byAppId.get(botCfg.app_id);
    if (matched) {
      result[role] = {
        ...matched,
        open_id: matched.open_id || botCfg.open_id,
        display_name: matched.display_name || botCfg.display_name,
      };
    }
  }

  return result;
}
