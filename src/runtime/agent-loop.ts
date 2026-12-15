import {
  AgentAbortError,
  type ChatMessage,
  type ContentPart,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
  type TokenUsage,
  type ToolTraceEntry,
} from "../agents/types.js";
import { estimateTextTokens, trimConversationHistory } from "./context-budget.js";
import type { LLMClient, LLMToolCall } from "./llm-client.js";

function buildToolOutputPreview(output: string | ContentPart[]): string {
  if (typeof output === "string") return output.slice(0, 400);
  return output
    .map((p) => (p.type === "text" ? p.text.slice(0, 200) : `[image:${p.mediaType}]`))
    .join(" ");
}

function appendToolResultParts(
  target: ContentPart[],
  call: LLMToolCall,
  output: string | ContentPart[],
): void {
  if (typeof output === "string") {
    target.push({
      type: "text",
      text: `<tool_result name="${call.name}" id="${call.id}">\n${output}\n</tool_result>`,
    });
    return;
  }
  target.push({ type: "text", text: `<tool_result name="${call.name}" id="${call.id}">` });
  target.push(...output);
  target.push({ type: "text", text: "</tool_result>" });
}

/**
 * In-process multi-turn agentic execution loop driven by a pluggable LLMClient
 * and the session's isolated ToolRegistry + AbortSignal.
 */
export class AgentLoop {
  private readonly llmClient: LLMClient;

  constructor(llmClient: LLMClient) {
    this.llmClient = llmClient;
  }

  private async executeToolBatch(
    ctx: HarnessExecutionContext,
    toolCalls: LLMToolCall[],
    hardSignal: AbortSignal,
    toolTrace: ToolTraceEntry[],
  ): Promise<ContentPart[]> {
    const toolResultParts: ContentPart[] = [];

    for (const call of toolCalls) {
      if (hardSignal.aborted) {
        throw ctx.signal.aborted
          ? new AgentAbortError(String(ctx.signal.reason || "Session aborted"))
          : new Error("Hard timeout exceeded during tool execution");
      }

      const t0 = Date.now();
      let output: string | ContentPart[];
      let isError = false;
      try {
        output = await ctx.toolRegistry.execute(call.name, call.input, ctx.toolScope, hardSignal);
      } catch (err) {
        isError = true;
        output = `Tool error (${call.name}): ${err instanceof Error ? err.message : String(err)}`;
      }

      const entry: ToolTraceEntry = {
        tool: call.name,
        input: call.input,
        outputPreview: buildToolOutputPreview(output),
        isError,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - t0,
      };
      toolTrace.push(entry);
      ctx.onToolTrace?.(entry);
      appendToolResultParts(toolResultParts, call, output);
    }

    return toolResultParts;
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    const startedAt = Date.now();
    const systemTokens = estimateTextTokens(ctx.systemPrompt);
    const initialTrimmed = trimConversationHistory(
      [...ctx.messages],
      ctx.budgets.contextBudgetTokens,
      systemTokens,
    );

    const messages: ChatMessage[] = initialTrimmed.messages.map((m) => ({ ...m }));
    const availableTools = ctx.toolRegistry.listForScope(ctx.toolScope);
    const toolTrace: ToolTraceEntry[] = [];
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
    };

    const hardController = new AbortController();
    const hardTimer = setTimeout(() => {
      hardController.abort(
        new Error(`Hard timeout exceeded (${ctx.budgets.hardTimeoutMs}ms)`),
      );
    }, ctx.budgets.hardTimeoutMs);
    hardTimer.unref?.();

    const onExternalAbort = () => hardController.abort(ctx.signal.reason);
    if (ctx.signal.aborted) {
      clearTimeout(hardTimer);
      throw new AgentAbortError(
        ctx.signal.reason instanceof Error
          ? ctx.signal.reason.message
          : String(ctx.signal.reason || "Session aborted"),
      );
    }
    ctx.signal.addEventListener("abort", onExternalAbort, { once: true });

    let accumulatedText = "";
    let resolvedModel = ctx.model;
    let continuations = 0;
    let finishReason: HarnessExecutionResult["finishReason"] = "stop";
    const maxTurns = Math.max(1, ctx.budgets.maxTurns || 8);

    try {
      for (let turn = 0; turn < maxTurns; turn += 1) {
        if (hardController.signal.aborted) {
          throw ctx.signal.aborted
            ? new AgentAbortError(String(ctx.signal.reason || "Session aborted"))
            : hardController.signal.reason instanceof Error
              ? hardController.signal.reason
              : new Error("Execution aborted");
        }

        const trimmed = trimConversationHistory(
          messages,
          ctx.budgets.contextBudgetTokens,
          systemTokens,
        );

        const outcome = await this.llmClient.completeTurn({
          role: ctx.role,
          roleConfig: ctx.roleConfig,
          model: ctx.model,
          systemPrompt: ctx.systemPrompt,
          messages: trimmed.messages,
          tools: availableTools,
          idleTimeoutMs: ctx.budgets.idleTimeoutMs,
          maxTimeoutRetries: ctx.budgets.maxTimeoutRetries,
          signal: hardController.signal,
          onTextDelta: ctx.onTextDelta,
        });

        resolvedModel = outcome.model || resolvedModel;
        totalUsage.inputTokens += outcome.usage.inputTokens;
        totalUsage.outputTokens += outcome.usage.outputTokens;
        totalUsage.thinkingTokens =
          (totalUsage.thinkingTokens ?? 0) + (outcome.usage.thinkingTokens ?? 0);
        totalUsage.cacheReadTokens =
          (totalUsage.cacheReadTokens ?? 0) + (outcome.usage.cacheReadTokens ?? 0);
        totalUsage.totalTokens += outcome.usage.totalTokens;

        if (outcome.text) {
          accumulatedText += outcome.text;
        }

        if (outcome.toolCalls.length > 0) {
          messages.push({ role: "assistant", content: outcome.text || "[tool_use]" });
          const toolResultParts = await this.executeToolBatch(
            ctx,
            outcome.toolCalls,
            hardController.signal,
            toolTrace,
          );
          messages.push({ role: "user", content: toolResultParts });
          finishReason = "tool_use";
          continue;
        }

        if (
          outcome.finishReason === "length" &&
          continuations < ctx.budgets.maxLengthContinuations
        ) {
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
        harness: "builtin_loop",
        backend: "direct_http",
        model: resolvedModel,
        finishReason,
        toolTrace,
        usage: totalUsage,
        durationMs: Date.now() - startedAt,
        sessionId: ctx.sessionId,
        continuations,
      };
    } finally {
      clearTimeout(hardTimer);
      ctx.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
