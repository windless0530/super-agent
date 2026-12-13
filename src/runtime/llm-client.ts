import {
  loadProviderCredentials,
  type ChatMessage,
  type ProviderCredentials,
  type TokenUsage,
  type ToolDefinition,
} from "./model-types.js";
import type { RoleModelConfig, RoleName } from "../config/schema.js";

export interface LLMToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface LLMTurnRequest {
  role: RoleName;
  roleConfig: RoleModelConfig;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  idleTimeoutMs: number;
  maxTimeoutRetries: number;
  signal: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface LLMTurnOutcome {
  text: string;
  model: string;
  finishReason: "stop" | "length" | "tool_use";
  toolCalls: LLMToolCall[];
  usage: TokenUsage;
}

/**
 * Pluggable single-turn streaming LLM client used by the in-process AgentLoop.
 */
export interface LLMClient {
  completeTurn(req: LLMTurnRequest): Promise<LLMTurnOutcome>;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

class StreamIdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`SSE stream idle timeout after ${ms}ms`);
    this.name = "StreamIdleTimeoutError";
  }
}

export class DirectHttpLLMClient implements LLMClient {
  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch) {}

  async completeTurn(req: LLMTurnRequest): Promise<LLMTurnOutcome> {
    if (!req.roleConfig.settings_file) {
      throw new Error(
        `builtin_loop LLMClient for role=${req.role} requires settings_file`,
      );
    }

    const creds = loadProviderCredentials(
      req.roleConfig.settings_file,
      req.model || req.roleConfig.model,
      req.roleConfig.protocol,
    );

    const maxRetries = Math.min(1, Math.max(0, req.maxTimeoutRetries));
    let attempt = 0;

    while (true) {
      try {
        return await this.runSingleStream(creds, req);
      } catch (err) {
        const isTimeout = err instanceof StreamIdleTimeoutError;
        if (isTimeout && attempt < maxRetries && !req.signal.aborted) {
          attempt += 1;
          continue;
        }
        throw err;
      }
    }
  }

  private async runSingleStream(
    creds: ProviderCredentials,
    req: LLMTurnRequest,
  ): Promise<LLMTurnOutcome> {
    const attemptController = new AbortController();
    let idleExpired = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleExpired = true;
        attemptController.abort(new StreamIdleTimeoutError(req.idleTimeoutMs));
      }, req.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onExternalAbort = () => attemptController.abort(req.signal.reason);
    if (req.signal.aborted) {
      const err = new Error(
        req.signal.reason instanceof Error
          ? req.signal.reason.message
          : String(req.signal.reason || "Aborted"),
      );
      err.name = "AbortError";
      throw err;
    }
    req.signal.addEventListener("abort", onExternalAbort, { once: true });
    resetIdle();

    try {
      const { url, headers, body } =
        creds.protocol === "anthropic"
          ? buildAnthropicPayload(creds, req)
          : buildOpenAIPayload(creds, req);

      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: attemptController.signal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(
          `DirectHttpLLMClient ${creds.protocol} HTTP ${response.status}: ${errBody.slice(0, 500)}`,
        );
      }

      if (!response.body) {
        throw new Error("DirectHttpLLMClient response has no readable stream body");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let text = "";
      let finishReason: LLMTurnOutcome["finishReason"] = "stop";
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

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

          let parsedEvt: unknown;
          try {
            parsedEvt = JSON.parse(payload);
          } catch {
            continue;
          }
          const evt = asRecord(parsedEvt);
          if (!evt) continue;

          if (creds.protocol === "anthropic") {
            const msgObj = asRecord(evt.message);
            const msgUsage = asRecord(msgObj?.usage);
            const contentBlk = asRecord(evt.content_block);
            const deltaObj = asRecord(evt.delta);
            const evtUsage = asRecord(evt.usage);

            if (evt.type === "message_start" && msgUsage) {
              usage.inputTokens += Number(msgUsage.input_tokens || 0);
            } else if (
              evt.type === "content_block_start" &&
              contentBlk?.type === "tool_use"
            ) {
              anthropicToolBlocks.set(Number(evt.index ?? 0), {
                id: String(contentBlk.id || `tool_${Date.now()}`),
                name: String(contentBlk.name || ""),
                jsonBuf: "",
              });
            } else if (evt.type === "content_block_delta") {
              if (deltaObj?.type === "text_delta" && deltaObj.text) {
                const delta = String(deltaObj.text);
                text += delta;
                req.onTextDelta?.(delta);
              } else if (
                deltaObj?.type === "input_json_delta" &&
                deltaObj.partial_json
              ) {
                const blk = anthropicToolBlocks.get(Number(evt.index ?? 0));
                if (blk) blk.jsonBuf += String(deltaObj.partial_json);
              }
            } else if (evt.type === "message_delta") {
              if (evtUsage?.output_tokens) {
                usage.outputTokens = Number(evtUsage.output_tokens);
              }
              if (deltaObj?.stop_reason === "max_tokens") {
                finishReason = "length";
              } else if (deltaObj?.stop_reason === "tool_use") {
                finishReason = "tool_use";
              }
            }
          } else {
            const choices = Array.isArray(evt.choices) ? evt.choices : [];
            const choice = asRecord(choices[0]);
            const choiceDelta = asRecord(choice?.delta);
            if (choiceDelta?.content) {
              const delta = String(choiceDelta.content);
              text += delta;
              req.onTextDelta?.(delta);
            }
            if (Array.isArray(choiceDelta?.tool_calls)) {
              for (const tcRaw of choiceDelta.tool_calls) {
                const tc = asRecord(tcRaw);
                if (!tc) continue;
                const fnObj = asRecord(tc.function);
                const idx = Number(tc.index ?? 0);
                const cur = openaiToolBlocks.get(idx) ?? {
                  id: String(tc.id || `call_${idx}`),
                  name: "",
                  jsonBuf: "",
                };
                if (tc.id) cur.id = String(tc.id);
                if (fnObj?.name) cur.name += String(fnObj.name);
                if (fnObj?.arguments) {
                  cur.jsonBuf += String(fnObj.arguments);
                }
                openaiToolBlocks.set(idx, cur);
              }
            }
            if (choice?.finish_reason === "length") {
              finishReason = "length";
            } else if (choice?.finish_reason === "tool_calls") {
              finishReason = "tool_use";
            }
            const evtUsage = asRecord(evt.usage);
            if (evtUsage) {
              usage.inputTokens = Number(evtUsage.prompt_tokens || 0);
              usage.outputTokens = Number(evtUsage.completion_tokens || 0);
            }
          }
        }
      }

      usage.totalTokens = usage.inputTokens + usage.outputTokens;
      const rawToolMap =
        creds.protocol === "anthropic" ? anthropicToolBlocks : openaiToolBlocks;
      const toolCalls: LLMToolCall[] = Array.from(rawToolMap.values()).map((blk) => {
        let parsedInput: Record<string, unknown> = {};
        try {
          parsedInput = blk.jsonBuf ? JSON.parse(blk.jsonBuf) : {};
        } catch {
          parsedInput = { raw: blk.jsonBuf };
        }
        return { id: blk.id, name: blk.name, input: parsedInput };
      });

      return {
        text,
        model: creds.model,
        finishReason,
        toolCalls,
        usage,
      };
    } catch (err) {
      if (idleExpired) {
        throw new StreamIdleTimeoutError(req.idleTimeoutMs);
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      req.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function buildAnthropicPayload(creds: ProviderCredentials, req: LLMTurnRequest) {
  const url = creds.baseUrl.endsWith("/v1/messages")
    ? creds.baseUrl
    : creds.baseUrl.endsWith("/v1")
      ? `${creds.baseUrl}/messages`
      : `${creds.baseUrl}/v1/messages`;

  const formattedMessages = req.messages.map((m) => {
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

function buildOpenAIPayload(creds: ProviderCredentials, req: LLMTurnRequest) {
  const url = creds.baseUrl.endsWith("/chat/completions")
    ? creds.baseUrl
    : creds.baseUrl.endsWith("/v1")
      ? `${creds.baseUrl}/chat/completions`
      : `${creds.baseUrl}/v1/chat/completions`;

  const formattedMessages: Array<Record<string, unknown>> = [
    { role: "system", content: req.systemPrompt },
    ...req.messages.map((m) => {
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
