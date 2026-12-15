import { spawn } from "node:child_process";
import type { Semaphore } from "../../runtime/semaphore.js";
import { killProcessGroup, renderPromptFromContext } from "../harness.js";
import {
  AgentAbortError,
  type AgentHarness,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
  type TokenUsage,
  type ToolTraceEntry,
} from "../types.js";

const MAX_AGY_BUF_CHARS = 16 * 1024 * 1024;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

const NON_TOOL_STEP_TYPES = new Set([
  "user_input",
  "agent_response",
  "thought",
  "thinking",
  "checkpoint",
]);

interface AgyStreamState {
  streamedText: string;
  finalResponse: string;
  resultStatus: string;
  resultError: string;
  harnessSessionId?: string;
  toolTrace: ToolTraceEntry[];
  toolStepStartedAt: Map<string, number>;
  usage: TokenUsage;
}

function buildAgyCliArgs(ctx: HarnessExecutionContext, timeoutSec: number): {
  args: string[];
  model?: string;
} {
  const args: string[] = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--print-timeout",
    `${timeoutSec}s`,
  ];

  const model = ctx.model || ctx.roleConfig.model;
  if (model) {
    args.push("--model", model);
  }
  const modelEncodesEffort = Boolean(
    model && /-(?:none|low|medium|high|xhigh|max)$/i.test(model),
  );
  if (ctx.roleConfig.effort && !modelEncodesEffort) {
    args.push("--effort", ctx.roleConfig.effort);
  }
  if (ctx.jsonSchema) {
    args.push("--json-schema", JSON.stringify(ctx.jsonSchema));
  }
  if (ctx.addDirs && ctx.addDirs.length > 0) {
    for (const dir of ctx.addDirs) {
      args.push("--add-dir", dir);
    }
  }
  return { args, model };
}

function processAgyStepUpdate(
  su: Record<string, unknown>,
  ctx: HarnessExecutionContext,
  state: AgyStreamState,
): void {
  if (su.conversation_id) state.harnessSessionId = String(su.conversation_id);
  const stepType = typeof su.step_type === "string" ? su.step_type : "";

  if (stepType === "agent_response" && su.text_delta) {
    const delta = String(su.text_delta);
    if (state.streamedText.length < MAX_AGY_BUF_CHARS) {
      state.streamedText += delta;
    }
    ctx.onTextDelta?.(delta);
    return;
  }

  if (!stepType || NON_TOOL_STEP_TYPES.has(stepType)) return;

  const toolInfo = asRecord(su.tool_info);
  const rawToolName = String(
    toolInfo?.name || su.tool_name || su.tool || su.name || stepType,
  );
  const toolParams = asRecord(toolInfo?.parameters || su.arguments || su.input);
  const mcpToolName =
    rawToolName === "call_mcp_tool" && typeof toolParams?.ToolName === "string"
      ? toolParams.ToolName.replace(/^"|"$/g, "").trim()
      : "";
  const toolName = mcpToolName ? `mcp:${mcpToolName}` : rawToolName;
  const stepKey = String(
    su.step_index ?? su.step_id ?? su.id ?? `${toolName}:${state.toolTrace.length}`,
  );
  if (!state.toolStepStartedAt.has(stepKey)) {
    state.toolStepStartedAt.set(stepKey, Date.now());
  }
  if (su.state !== "DONE" && su.state !== "ERROR") return;

  const toolError = asRecord(toolInfo?.error);
  const startedStepMs = state.toolStepStartedAt.get(stepKey);
  state.toolStepStartedAt.delete(stepKey);
  const durationMs =
    typeof su.duration_seconds === "number"
      ? Math.round(su.duration_seconds * 1000)
      : typeof toolInfo?.duration_ms === "number"
        ? Math.round(toolInfo.duration_ms)
        : startedStepMs !== undefined
          ? Math.max(1, Date.now() - startedStepMs)
          : undefined;
  const entry: ToolTraceEntry = {
    tool: toolName,
    input: toolInfo?.parameters || su.input || su.arguments || su.command || su.query,
    outputPreview: String(
      toolInfo?.output ||
        toolError?.message ||
        su.output ||
        su.result ||
        su.text_delta ||
        su.summary ||
        "",
    ).slice(0, 400),
    isError: su.state === "ERROR" || Boolean(su.error) || Boolean(toolInfo?.error),
    timestamp: new Date().toISOString(),
    durationMs,
  };
  state.toolTrace.push(entry);
  ctx.onToolTrace?.(entry);
}

function processAgyResultEvent(res: Record<string, unknown>, state: AgyStreamState): void {
  if (res.conversation_id) state.harnessSessionId = String(res.conversation_id);
  if (typeof res.response === "string") state.finalResponse = res.response;
  if (typeof res.status === "string") state.resultStatus = res.status;
  if (typeof res.error === "string" && res.error.trim()) {
    state.resultError = res.error.trim();
  }
  const u = asRecord(res.usage);
  if (!u) return;

  state.usage.inputTokens = Number(u.input_tokens || 0);
  state.usage.outputTokens = Number(u.output_tokens || 0);
  state.usage.thinkingTokens = Number(u.thinking_tokens || 0);
  state.usage.cacheReadTokens = Number(u.cache_read_tokens || 0);
  state.usage.totalTokens = Number(
    u.total_tokens || state.usage.inputTokens + state.usage.outputTokens,
  );
}

function processAgyStreamLine(
  line: string,
  ctx: HarnessExecutionContext,
  state: AgyStreamState,
): void {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch {
    return;
  }
  const evt = asRecord(parsedRaw);
  if (!evt) return;

  if (evt.conversation_id) {
    state.harnessSessionId = String(evt.conversation_id);
  }
  const su = asRecord(evt.step_update);
  if (evt.event === "step_update" && su) {
    processAgyStepUpdate(su, ctx, state);
    return;
  }
  if (evt.event === "result") {
    const res = asRecord(evt.result);
    if (res) processAgyResultEvent(res, state);
  }
}

export interface AgyCliHarnessOptions {
  binaryPath?: string;
  spawnImpl?: typeof spawn;
}

/**
 * Antigravity CLI subprocess harness (`agy --input-format stream-json --output-format stream-json`).
 * Always streams the prompt over stdin NDJSON (`{"event":"user","message":{"content":...}}`)
 * to avoid argv size limits (E2BIG) and prevent prompts from leaking into process listings.
 */
export class AgyCliHarness implements AgentHarness {
  readonly kind = "agy_cli" as const;
  private readonly binaryPath: string;
  private readonly cliSemaphore: Semaphore;
  private readonly spawnImpl: typeof spawn;

  constructor(
    cliSemaphore: Semaphore,
    options: AgyCliHarnessOptions = {},
  ) {
    this.cliSemaphore = cliSemaphore;
    this.binaryPath = options.binaryPath ?? "agy";
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    const maxRetries = Math.max(0, Math.floor(ctx.budgets.maxTimeoutRetries ?? 0));
    const hardTimeoutMs = ctx.budgets.hardTimeoutMs || 1_800_000;
    const overallStart = Date.now();

    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.cliSemaphore.run(() => this.runOnce(ctx), ctx.signal);
      } catch (err) {
        const isIdleTimeout =
          err instanceof Error &&
          (err as Error & { timeoutKind?: string }).timeoutKind === "idle";
        const elapsed = Date.now() - overallStart;
        if (
          !isIdleTimeout ||
          attempt >= maxRetries ||
          ctx.signal.aborted ||
          elapsed >= hardTimeoutMs
        ) {
          throw err;
        }
        // Brief backoff before retrying an idle-stalled CLI turn
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  private async runOnce(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    if (ctx.signal.aborted) {
      throw new AgentAbortError(
        ctx.signal.reason instanceof Error
          ? ctx.signal.reason.message
          : String(ctx.signal.reason || "agy_cli session aborted"),
      );
    }

    const startedAt = Date.now();
    const prompt = renderPromptFromContext(ctx.systemPrompt, ctx.messages);
    const hardTimeoutMs = ctx.budgets.hardTimeoutMs || 1_800_000;
    const idleTimeoutMs = ctx.budgets.idleTimeoutMs || 300_000;
    const timeoutSec = Math.max(30, Math.ceil(hardTimeoutMs / 1000));
    const { args, model } = buildAgyCliArgs(ctx, timeoutSec);

    return new Promise<HarnessExecutionResult>((resolve, reject) => {
      const child = this.spawnImpl(this.binaryPath, args, {
        cwd: ctx.workspaceRoot,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });

      if (child.stdin) {
        child.stdin.on("error", () => {
          // ignore EPIPE if child exits early
        });
        const ndjsonPayload = JSON.stringify({ event: "user", message: { content: prompt } });
        child.stdin.end(`${ndjsonPayload}\n`, "utf8");
      }

      let stdoutBuf = "";
      let stderrText = "";
      let timeoutKind: "idle" | "hard" | null = null;
      let aborted = false;
      let cancelKillTimer: (() => void) | undefined;
      const state: AgyStreamState = {
        streamedText: "",
        finalResponse: "",
        resultStatus: "",
        resultError: "",
        toolTrace: [],
        toolStepStartedAt: new Map<string, number>(),
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      };

      const triggerKill = () => {
        cancelKillTimer?.();
        cancelKillTimer = killProcessGroup(child.pid);
      };

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timeoutKind = "idle";
          triggerKill();
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdle();

      const hardTimer = setTimeout(() => {
        timeoutKind = "hard";
        triggerKill();
      }, hardTimeoutMs + 10_000);
      hardTimer.unref?.();

      const onAbort = () => {
        aborted = true;
        triggerKill();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        cancelKillTimer?.();
        ctx.signal.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdle();
        stdoutBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          processAgyStreamLine(stdoutBuf.slice(0, idx), ctx, state);
          stdoutBuf = stdoutBuf.slice(idx + 1);
        }
        if (stdoutBuf.length > MAX_AGY_BUF_CHARS) {
          stdoutBuf = stdoutBuf.slice(-MAX_AGY_BUF_CHARS);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        resetIdle();
        stderrText += chunk.toString("utf8");
        if (stderrText.length > 8192) stderrText = stderrText.slice(-8192);
      });

      child.on("error", (err) => {
        cleanup();
        reject(err);
      });

      child.on("close", (code) => {
        cleanup();
        if (stdoutBuf.trim()) processAgyStreamLine(stdoutBuf, ctx, state);

        if (aborted || ctx.signal.aborted) {
          reject(
            new AgentAbortError(
              ctx.signal.reason instanceof Error
                ? ctx.signal.reason.message
                : String(ctx.signal.reason || "agy_cli session aborted"),
            ),
          );
          return;
        }

        const text = (state.finalResponse || state.streamedText).trim();
        if (timeoutKind) {
          const elapsedMs = Date.now() - startedAt;
          const msg =
            timeoutKind === "idle"
              ? `agy_cli idle-timed out after ${elapsedMs}ms (no output for ${idleTimeoutMs}ms)`
              : `agy_cli hard-timed out after ${elapsedMs}ms`;
          const err = new Error(msg) as Error & {
            timeoutKind?: "idle" | "hard";
            toolTrace?: ToolTraceEntry[];
          };
          err.timeoutKind = timeoutKind;
          if (state.toolTrace.length > 0) err.toolTrace = state.toolTrace;
          reject(err);
          return;
        }
        if ((code !== 0 || state.resultStatus === "ERROR") && !text) {
          const detail = state.resultError || stderrText.trim().slice(0, 500);
          const err = new Error(
            `agy_cli exited with code ${code}${state.resultStatus ? ` (${state.resultStatus})` : ""}: ${detail}`,
          ) as Error & { toolTrace?: ToolTraceEntry[] };
          if (state.toolTrace.length > 0) err.toolTrace = state.toolTrace;
          reject(err);
          return;
        }

        resolve({
          text,
          harness: "agy_cli",
          backend: "agy_cli",
          model: model || "agy-default",
          finishReason: code === 0 && state.resultStatus !== "ERROR" ? "stop" : "error",
          toolTrace: state.toolTrace,
          usage: state.usage,
          durationMs: Date.now() - startedAt,
          sessionId: ctx.sessionId,
          harnessSessionId: state.harnessSessionId,
        });
      });
    });
  }
}
