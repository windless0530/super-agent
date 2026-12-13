import fs from "node:fs";
import { expandHome } from "../config/loader.js";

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

export interface ProviderCredentials {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol: "anthropic" | "openai";
}

function asNonEmptyString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

export function loadProviderCredentials(
  settingsFile: string,
  modelOverride?: string,
  protocolOverride?: "anthropic" | "openai",
): ProviderCredentials {
  const abs = expandHome(settingsFile);
  const parsed: unknown = JSON.parse(fs.readFileSync(abs, "utf8"));
  const raw: Record<string, unknown> =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  const env: Record<string, unknown> =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? (raw.env as Record<string, unknown>)
      : {};

  const baseUrl =
    asNonEmptyString(env.ANTHROPIC_BASE_URL) ||
    asNonEmptyString(env.OPENAI_BASE_URL) ||
    asNonEmptyString(raw.baseURL) ||
    asNonEmptyString(raw.base_url);
  const apiKey =
    asNonEmptyString(env.ANTHROPIC_AUTH_TOKEN) ||
    asNonEmptyString(env.ANTHROPIC_API_KEY) ||
    asNonEmptyString(env.OPENAI_API_KEY) ||
    asNonEmptyString(env.OPENROUTER_API_KEY) ||
    asNonEmptyString(raw.apiKey) ||
    asNonEmptyString(raw.api_key);
  const rawModel =
    asNonEmptyString(modelOverride) ||
    asNonEmptyString(env.ANTHROPIC_MODEL) ||
    asNonEmptyString(env.OPENAI_MODEL) ||
    asNonEmptyString(raw.model);
  // Strip Claude Code context suffix like "[1m]" when calling direct HTTP endpoints
  const model = rawModel.replace(/\[\d+[km]\]$/i, "").trim();

  if (!baseUrl || !apiKey || !model) {
    throw new Error(
      `Incomplete provider config in ${abs}: missing baseUrl/apiKey/model`,
    );
  }

  const protocol: "anthropic" | "openai" =
    protocolOverride ||
    (asNonEmptyString(env.OPENAI_BASE_URL) ||
    (!asNonEmptyString(env.ANTHROPIC_BASE_URL) && baseUrl.includes("/v1"))
      ? "openai"
      : "anthropic");

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    protocol,
  };
}
