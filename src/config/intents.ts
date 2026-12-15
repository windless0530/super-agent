import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export interface IntentProfile {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  docStyleSystemPrompt: string;
  isDefault: boolean;
}

export interface IntentWhitelistConfig {
  defaultIntent: IntentProfile;
  intents: IntentProfile[];
  configPath: string;
  loadedAt: string;
}

const FALLBACK_DEFAULT_INTENT: IntentProfile = {
  id: "default",
  name: "通用技术与方案调研",
  description: "除白名单专项意图外的所有常规技术调研、架构分析与工程方案需求。",
  keywords: [],
  docStyleSystemPrompt: "",
  isDefault: true,
};

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function normalizeProfile(raw: unknown, isDefault: boolean): IntentProfile | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = String(rec.id ?? (isDefault ? "default" : "")).trim();
  const name = String(rec.name ?? (isDefault ? FALLBACK_DEFAULT_INTENT.name : "")).trim();
  if (!id || !name) return null;

  const description = String(rec.description ?? "").trim();
  const docStyleSystemPrompt = String(
    rec.doc_style_system_prompt ?? rec.docStyleSystemPrompt ?? "",
  ).trim();
  const keywords = Array.isArray(rec.keywords)
    ? rec.keywords.map((k) => String(k).trim()).filter(Boolean)
    : [];

  return {
    id,
    name,
    description,
    keywords,
    docStyleSystemPrompt,
    isDefault,
  };
}

/**
 * Hot-reloading intent whitelist catalog backed by `config/intents.yaml`.
 * Editing the YAML file takes effect automatically on the next lookup without restarting Worker.
 */
export class IntentCatalog {
  private readonly resolvedPath: string;
  private cachedMtimeMs = -1;
  private cachedConfig: IntentWhitelistConfig | null = null;

  constructor(configFilePath?: string) {
    this.resolvedPath = path.resolve(
      process.cwd(),
      configFilePath || process.env.SUPER_AGENT_INTENTS_CONFIG || "config/intents.yaml",
    );
  }

  get configPath(): string {
    return this.resolvedPath;
  }

  private loadIntentsFromFile(): { defaultIntent: IntentProfile; intents: IntentProfile[] } {
    let defaultIntent: IntentProfile = { ...FALLBACK_DEFAULT_INTENT };
    const intents: IntentProfile[] = [];
    if (!fs.existsSync(this.resolvedPath)) {
      return { defaultIntent, intents };
    }
    try {
      const parsed = asRecord(YAML.parse(fs.readFileSync(this.resolvedPath, "utf8")));
      if (!parsed) return { defaultIntent, intents };
      const parsedDefault = normalizeProfile(parsed.default_intent, true);
      if (parsedDefault) defaultIntent = parsedDefault;
      const rawList = Array.isArray(parsed.intents) ? parsed.intents : [];
      const seen = new Set<string>([defaultIntent.id]);
      for (const item of rawList) {
        const prof = normalizeProfile(item, false);
        if (prof && !seen.has(prof.id)) {
          seen.add(prof.id);
          intents.push(prof);
        }
      }
    } catch (err) {
      console.warn(
        `[IntentCatalog] Failed to parse ${this.resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { defaultIntent, intents };
  }

  getConfig(): IntentWhitelistConfig {
    let mtimeMs = 0;
    try {
      if (fs.existsSync(this.resolvedPath)) {
        mtimeMs = fs.statSync(this.resolvedPath).mtimeMs;
      }
    } catch {
      mtimeMs = 0;
    }

    if (this.cachedConfig && mtimeMs === this.cachedMtimeMs) {
      return this.cachedConfig;
    }

    const { defaultIntent, intents } = this.loadIntentsFromFile();
    this.cachedMtimeMs = mtimeMs;
    this.cachedConfig = {
      defaultIntent,
      intents,
      configPath: this.resolvedPath,
      loadedAt: new Date().toISOString(),
    };
    return this.cachedConfig;
  }

  /**
   * Resolves an intent strictly against the configured whitelist; unknown IDs fall back to defaultIntent.
   */
  resolveById(intentId?: string | null): IntentProfile {
    const cfg = this.getConfig();
    if (!intentId) return cfg.defaultIntent;
    const normalized = intentId.trim();
    if (!normalized || normalized === cfg.defaultIntent.id) {
      return cfg.defaultIntent;
    }
    const found = cfg.intents.find(
      (i) => i.id === normalized || i.name === normalized,
    );
    return found ?? cfg.defaultIntent;
  }

  /**
   * Lightweight keyword fallback used ONLY when commander LLM is unavailable (e.g., offline unit tests).
   */
  matchHeuristicFallback(text: string): IntentProfile {
    const cfg = this.getConfig();
    const lowered = text.toLowerCase();
    for (const intent of cfg.intents) {
      if (intent.keywords.some((kw) => kw && lowered.includes(kw.toLowerCase()))) {
        return intent;
      }
    }
    return cfg.defaultIntent;
  }

  /**
   * Renders the N+1 intent whitelist table for injection into SA-先知's classification prompt.
   */
  buildRoutingPromptBlock(): string {
    const cfg = this.getConfig();
    const lines: string[] = [
      "【意图白名单（必须严格从以下 N+1 个 intentId 中单选其一）】",
    ];
    cfg.intents.forEach((intent, idx) => {
      const kwHint =
        intent.keywords.length > 0
          ? `（典型触发线索：${intent.keywords.slice(0, 8).join("、")}）`
          : "";
      lines.push(
        `${idx + 1}. \`${intent.id}\` — **${intent.name}**：${intent.description}${kwHint}`,
      );
    });
    lines.push(
      `${cfg.intents.length + 1}. \`${cfg.defaultIntent.id}\` — **${cfg.defaultIntent.name}（默认兜底意图）**：${cfg.defaultIntent.description}`,
    );
    return lines.join("\n");
  }

  /**
   * Builds the per-intent extra doc-style system prompt block for planner & plan_reviewer.
   */
  buildDocStylePromptForIntent(intentId?: string | null): string {
    const profile = this.resolveById(intentId);
    if (!profile.docStyleSystemPrompt) return "";
    return [
      `【命中专项意图「${profile.name}」(${profile.id}) — 方案文档专属文风与内容要求（高优先级，必须严格落实）】`,
      profile.docStyleSystemPrompt,
    ].join("\n");
  }
}
