import fs from "node:fs";
import { expandHome } from "../config/loader.js";
import type {
  AgentBackend,
  AgentExecutionRequest,
  AgentExecutionResult,
  ChatMessage,
  ContentPart,
  TokenUsage,
  ToolTraceEntry,
} from "./types.js";

export interface ProviderCredentials {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol: "anthropic" | "openai";
}

export function loadProviderCredentials(
  settingsFile: string,
  modelOverride?: string,
  protocolOverride?: "anthropic" | "openai",
): ProviderCredentials {
  const abs = expandHome(settingsFile);
  const raw = JSON.parse(fs.readFileSync(abs, "utf8")) as Record<string, any>;
  const env = (raw.env && typeof raw.env === "object" ? raw.env : {}) as Record<
    string,
    string | undefined
  >;

  const baseUrl =
    env.ANTHROPIC_BASE_URL ||
    env.OPENAI_BASE_URL ||
    raw.baseURL ||
    raw.base_url ||
    "";
  const apiKey =
    env.ANTHROPIC_AUTH_TOKEN ||
    env.ANTHROPIC_API_KEY ||
    env.OPENAI_API_KEY ||
    env.OPENROUTER_API_KEY ||
    raw.apiKey ||
    raw.api_key ||
    "";
  const rawModel =
    modelOverride ||
    env.ANTHROPIC_MODEL ||
    env.OPENAI_MODEL ||
    raw.model ||
    "";
  // Strip Claude Code context suffix like "[1m]" when calling direct HTTP endpoints
  const model = rawModel.replace(/\[\d+[km]\]$/i, "").trim();

  if (!baseUrl || !apiKey || !model) {
    throw new Error(
      `Incomplete provider config in ${abs}: missing baseUrl/apiKey/model`,
    );
  }

  const protocol: "anthropic" | "openai" =
    protocolOverride ||
    (env.OPENAI_BASE_URL || (!env.ANTHROPIC_BASE_URL && baseUrl.includes("/v1"))
      ? "openai"
      : "anthropic");

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    protocol,
  };
}

interface SingleStreamOutcome {
  text: string;
  finishReason: "stop" | "length" | "tool_use";
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  usage: TokenUsage;
}

class StreamIdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`SSE stream idle timeout after ${ms}ms`);
    this.name = "StreamIdleTimeoutError";
  }
}

export class DirectHttpBackend implements AgentBackend {
  readonly kind = "direct_http" as const;

  constructor(
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly defaults = {
      idleTimeoutMs: 300_000,
      hardTimeoutMs: 1_800_000,
      maxTimeoutRetries: 1,
      maxLengthContinuations: 3,
    },
  ) {}

  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    if (!req.roleConfig.settings_file) {
      throw new Error(
        `direct_http backend for role=${req.role} requires settings_file`,
      );
    }

    const creds = loadProviderCredentials(
      req.roleConfig.settings_file,
      req.roleConfig.model,
      req.roleConfig.protocol,
    );

    const idleTimeoutMs = req.idleTimeoutMs ?? this.defaults.idleTimeoutMs;
    const hardTimeoutMs = req.hardTimeoutMs ?? this.defaults.hardTimeoutMs;
    const maxTimeoutRetries = Math.min(
      1,
      req.maxTimeoutRetries ?? this.defaults.maxTimeoutRetries,
    );
    const maxLengthContinuations =
      req.maxLengthContinuations ?? this.defaults.maxLengthContinuations;

    const hardController = new AbortController();
    const hardTimer = setTimeout(() => {
      hardController.abort(new Error(`Hard timeout exceeded (${hardTimeoutMs}ms)`));
    }, hardTimeoutMs);
    hardTimer.unref?.();

    const onExternalAbort = () => hardController.abort(req.signal?.reason);
    req.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const messages: ChatMessage[] = req.messages.map((m) => ({ ...m }));
    const toolTrace: ToolTraceEntry[] = [];
    const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let accumulatedText = "";
    let continuations = 0;
    let finishReason: AgentExecutionResult["finishReason"] = "stop";
    const maxTurns = Math.max(1, req.roleConfig.max_turns || 8);

    try {
      for (let turn = 0; turn < maxTurns; turn += 1) {
        const outcome = await this.streamWithRetry(
          creds,
          req,
          messages,
          idleTimeoutMs,
          maxTimeoutRetries,
          hardController.signal,
        );

        totalUsage.inputTokens += outcome.usage.inputTokens;
        totalUsage.outputTokens += outcome.usage.outputTokens;
        totalUsage.totalTokens += outcome.usage.totalTokens;

        if (outcome.text) {
          accumulatedText += outcome.text;
        }

        // Handle tool calls if tools are wired
        if (outcome.toolCalls.length > 0 && req.executeTool) {
          messages.push({ role: "assistant", content: outcome.text || "[tool_use]" });
          const toolResultParts: ContentPart[] = [];
          for (const call of outcome.toolCalls) {
            const t0 = Date.now();
            let output: string | ContentPart[];
            let isError = false;
            try {
              output = await req.executeTool(call.name, call.input);
            } catch (err) {
              isError = true;
              output = `Tool error (${call.name}): ${err instanceof Error ? err.message : String(err)}`;
            }
            const preview =
              typeof output === "string"
                ? output.slice(0, 400)
                : output
                    .map((p) => (p.type === "text" ? p.text.slice(0, 200) : `[image:${p.mediaType}]`))
                    .join(" ");
            const entry: ToolTraceEntry = {
              tool: call.name,
              input: call.input,
              outputPreview: preview,
              isError,
              timestamp: new Date().toISOString(),
              durationMs: Date.now() - t0,
            };
            toolTrace.push(entry);
            req.onToolTrace?.(entry);

            if (typeof output === "string") {
              toolResultParts.push({
                type: "text",
                text: `<tool_result name="${call.name}" id="${call.id}">\n${output}\n</tool_result>`,
              });
            } else {
              toolResultParts.push({
                type: "text",
                text: `<tool_result name="${call.name}" id="${call.id}">`,
              });
              toolResultParts.push(...output);
              toolResultParts.push({ type: "text", text: "</tool_result>" });
            }
          }
          messages.push({ role: "user", content: toolResultParts });
          finishReason = "tool_use";
          continue;
        }

        // Handle length truncation automatic continuation
        if (outcome.finishReason === "length" && continuations < maxLengthContinuations) {
          continuations += 1;
          messages.push({ role: "assistant", content: outcome.text });
          messages.push({
            role: "user",
            content:
              "输出因长度上限被截断。请紧接上文最后一个字符无缝续写剩余内容，不要重复已输出部分。",
          });
          finishReason = "length";
          continue;
        }

        finishReason = outcome.finishReason;
        break;
      }

      return {
        text: accumulatedText,
        backend: "direct_http",
        model: creds.model,
        finishReason,
        toolTrace,
        usage: totalUsage,
        durationMs: Date.now() - startedAt,
        continuations,
      };
    } finally {
      clearTimeout(hardTimer);
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private async streamWithRetry(
    creds: ProviderCredentials,
    req: AgentExecutionRequest,
    messages: ChatMessage[],
    idleTimeoutMs: number,
    maxTimeoutRetries: number,
    hardSignal: AbortSignal,
  ): Promise<SingleStreamOutcome> {
    let attempt = 0;
    while (true) {
      try {
        return await this.runSingleStream(
          creds,
          req,
          messages,
          idleTimeoutMs,
          hardSignal,
        );
      } catch (err) {
        const isTimeout = err instanceof StreamIdleTimeoutError;
        if (isTimeout && attempt < maxTimeoutRetries && !hardSignal.aborted) {
          attempt += 1;
          continue;
        }
        throw err;
      }
    }
  }

  private async runSingleStream(
    creds: ProviderCredentials,
    req: AgentExecutionRequest,
    messages: ChatMessage[],
    idleTimeoutMs: number,
    hardSignal: AbortSignal,
  ): Promise<SingleStreamOutcome> {
    const attemptController = new AbortController();
    let idleExpired = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleExpired = true;
        attemptController.abort(new StreamIdleTimeoutError(idleTimeoutMs));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onHardAbort = () => attemptController.abort(hardSignal.reason);
    if (hardSignal.aborted) {
      throw hardSignal.reason ?? new Error("Aborted");
    }
    hardSignal.addEventListener("abort", onHardAbort, { once: true });
    resetIdle();

    try {
      const { url, headers, body } =
        creds.protocol === "anthropic"
          ? buildAnthropicRequest(creds, req, messages)
          : buildOpenAIRequest(creds, req, messages);

      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: attemptController.signal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(
          `DirectHttp ${creds.protocol} HTTP ${response.status}: ${errBody.slice(0, 500)}`,
        );
      }

      if (!response.body) {
        throw new Error("DirectHttp response has no readable stream body");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let text = "";
      let finishReason: SingleStreamOutcome["finishReason"] = "stop";
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

      // Partial tool call accumulation
      const anthropicToolBlocks = new Map<
        number,
        { id: string; name: string; jsonBuf: string }
      >();
      const openaiToolBlocks = new Map<
        number,
        { id: string; name: string; jsonBuf: string }
      >();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        buffer += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;

          let evt: any;
          try {
            evt = JSON.parse(payload);
          } catch {
            continue;
          }

          if (creds.protocol === "anthropic") {
            if (evt.type === "message_start" && evt.message?.usage) {
              usage.inputTokens += Number(evt.message.usage.input_tokens || 0);
            } else if (
              evt.type === "content_block_start" &&
              evt.content_block?.type === "tool_use"
            ) {
              anthropicToolBlocks.set(Number(evt.index ?? 0), {
                id: String(evt.content_block.id || `tool_${Date.now()}`),
                name: String(evt.content_block.name || ""),
                jsonBuf: "",
              });
            } else if (evt.type === "content_block_delta") {
              if (evt.delta?.type === "text_delta" && evt.delta.text) {
                const delta = String(evt.delta.text);
                text += delta;
                req.onTextDelta?.(delta);
              } else if (
                evt.delta?.type === "input_json_delta" &&
                evt.delta.partial_json
              ) {
                const blk = anthropicToolBlocks.get(Number(evt.index ?? 0));
                if (blk) blk.jsonBuf += String(evt.delta.partial_json);
              }
            } else if (evt.type === "message_delta") {
              if (evt.usage?.output_tokens) {
                usage.outputTokens = Number(evt.usage.output_tokens);
              }
              if (evt.delta?.stop_reason === "max_tokens") {
                finishReason = "length";
              } else if (evt.delta?.stop_reason === "tool_use") {
                finishReason = "tool_use";
              }
            }
          } else {
            // OpenAI-compatible SSE
            const choice = evt.choices?.[0];
            if (choice?.delta?.content) {
              const delta = String(choice.delta.content);
              text += delta;
              req.onTextDelta?.(delta);
            }
            if (Array.isArray(choice?.delta?.tool_calls)) {
              for (const tc of choice.delta.tool_calls) {
                const idx = Number(tc.index ?? 0);
                const cur = openaiToolBlocks.get(idx) ?? {
                  id: String(tc.id || `call_${idx}`),
                  name: "",
                  jsonBuf: "",
                };
                if (tc.id) cur.id = String(tc.id);
                if (tc.function?.name) cur.name += String(tc.function.name);
                if (tc.function?.arguments) cur.jsonBuf += String(tc.function.arguments);
                openaiToolBlocks.set(idx, cur);
              }
            }
            if (choice?.finish_reason === "length") {
              finishReason = "length";
            } else if (choice?.finish_reason === "tool_calls") {
              finishReason = "tool_use";
            }
            if (evt.usage) {
              usage.inputTokens = Number(evt.usage.prompt_tokens || 0);
              usage.outputTokens = Number(evt.usage.completion_tokens || 0);
            }
          }
        }
      }

      usage.totalTokens = usage.inputTokens + usage.outputTokens;

      const rawToolMap =
        creds.protocol === "anthropic" ? anthropicToolBlocks : openaiToolBlocks;
      const toolCalls = Array.from(rawToolMap.values()).map((blk) => {
        let parsedInput: Record<string, unknown> = {};
        try {
          parsedInput = blk.jsonBuf ? JSON.parse(blk.jsonBuf) : {};
        } catch {
          parsedInput = { raw: blk.jsonBuf };
        }
        return { id: blk.id, name: blk.name, input: parsedInput };
      });

      return { text, finishReason, toolCalls, usage };
    } catch (err) {
      if (idleExpired) {
        throw new StreamIdleTimeoutError(idleTimeoutMs);
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      hardSignal.removeEventListener("abort", onHardAbort);
    }
  }
}

function buildAnthropicRequest(
  creds: ProviderCredentials,
  req: AgentExecutionRequest,
  messages: ChatMessage[],
) {
  const url = creds.baseUrl.endsWith("/v1/messages")
    ? creds.baseUrl
    : creds.baseUrl.endsWith("/v1")
      ? `${creds.baseUrl}/messages`
      : `${creds.baseUrl}/v1/messages`;

  const formattedMessages = messages.map((m) => {
    if (typeof m.content === "string") {
      return { role: m.role, content: m.content };
    }
    return {
      role: m.role,
      content: m.content.map((p) => {
        if (p.type === "text") return { type: "text", text: p.text };
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: p.mediaType,
            data: p.base64,
          },
        };
      }),
    };
  });

  const body: Record<string, unknown> = {
    model: creds.model,
    max_tokens: 8192,
    stream: true,
    system: req.systemPrompt,
    messages: formattedMessages,
  };

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
  }

  return {
    url,
    headers: {
      "content-type": "application/json",
      "x-api-key": creds.apiKey,
      authorization: `Bearer ${creds.apiKey}`,
      "anthropic-version": "2023-06-01",
    },
    body,
  };
}

function buildOpenAIRequest(
  creds: ProviderCredentials,
  req: AgentExecutionRequest,
  messages: ChatMessage[],
) {
  const url = creds.baseUrl.endsWith("/chat/completions")
    ? creds.baseUrl
    : creds.baseUrl.endsWith("/v1")
      ? `${creds.baseUrl}/chat/completions`
      : `${creds.baseUrl}/v1/chat/completions`;

  const formattedMessages: any[] = [
    { role: "system", content: req.systemPrompt },
    ...messages.map((m) => {
      if (typeof m.content === "string") {
        return { role: m.role, content: m.content };
      }
      return {
        role: m.role,
        content: m.content.map((p) => {
          if (p.type === "text") return { type: "text", text: p.text };
          return {
            type: "image_url",
            image_url: { url: `data:${p.mediaType};base64,${p.base64}` },
          };
        }),
      };
    }),
  ];

  const body: Record<string, unknown> = {
    model: creds.model,
    stream: true,
    messages: formattedMessages,
  };

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  return {
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${creds.apiKey}`,
    },
    body,
  };
}
