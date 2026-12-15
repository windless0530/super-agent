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

export interface CodexCliHarnessOptions {
  binaryPath?: string;
  spawnImpl?: typeof spawn;
  extraArgs?: string[];
}

const MAX_CODEX_LINE_BUF_CHARS = 16 * 1024 * 1024;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function buildCodexExecArgs(
  ctx: HarnessExecutionContext,
  prompt?: string,
  extraArgs: readonly string[] = [],
): string[] {
  const args: string[] = ["exec", "--json", "-C", ctx.workspaceRoot];

  if (ctx.model) {
    args.push("-m", ctx.model);
  }

  if (ctx.toolPolicy.allowWrite || ctx.toolPolicy.allowShell) {
    args.push("--full-auto");
  } else {
    args.push("--sandbox", "read-only");
  }

  if (extraArgs.length > 0) {
    args.push(...extraArgs);
  }

  // "-" instructs codex exec to read prompt from stdin (avoids Linux E2BIG)
  args.push(prompt || "-");
  return args;
}

interface CodexStreamAccumulator {
  usage: TokenUsage;
  toolTrace: ToolTraceEntry[];
  textParts: string[];
  rawFallbackParts: string[];
  harnessSessionId?: string;
  errorMessage?: string;
  parsedJsonEvents: number;
  itemStartedAt: Map<string, number>;
}

function createCodexAccumulator(): CodexStreamAccumulator {
  return {
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
    },
    toolTrace: [],
    textParts: [],
    rawFallbackParts: [],
    parsedJsonEvents: 0,
    itemStartedAt: new Map<string, number>(),
  };
}

function consumeCodexLine(
  acc: CodexStreamAccumulator,
  line: string,
  onToolTrace?: (entry: ToolTraceEntry) => void,
  onTextDelta?: (delta: string) => void,
): void {
  const l = line.trim();
  if (!l) return;
  if (!l.startsWith("{")) {
    if (acc.rawFallbackParts.length < 200) {
      acc.rawFallbackParts.push(l);
    }
    return;
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(l);
  } catch {
    return;
  }
  const evt = asRecord(parsedRaw);
  if (!evt) return;
  acc.parsedJsonEvents += 1;

  if (evt.thread_id) {
    acc.harnessSessionId = String(evt.thread_id);
  }

  const item = asRecord(evt.item);
  if (evt.type === "item.started" && item && typeof item.id === "string") {
    acc.itemStartedAt?.set(item.id, Date.now());
  } else if (evt.type === "item.completed" && item) {
    const startedMs =
      typeof item.id === "string" ? acc.itemStartedAt?.get(item.id) : undefined;
    if (typeof item.id === "string") acc.itemStartedAt?.delete(item.id);
    const computedDurationMs =
      typeof item.duration_ms === "number"
        ? Math.round(item.duration_ms)
        : startedMs !== undefined
          ? Math.max(1, Date.now() - startedMs)
          : undefined;
    if (
      (item.type === "agent_message" || item.type === "message") &&
      typeof item.text === "string"
    ) {
      acc.textParts.push(item.text);
      onTextDelta?.(item.text);
    } else if (item.type === "command_execution") {
      const entry: ToolTraceEntry = {
        tool: "command_execution",
        input: { command: item.command },
        outputPreview: String(item.aggregated_output ?? "").slice(0, 400),
        isError:
          typeof item.exit_code === "number"
            ? item.exit_code !== 0
            : item.status === "failed",
        timestamp: new Date().toISOString(),
        durationMs: computedDurationMs,
      };
      acc.toolTrace.push(entry);
      onToolTrace?.(entry);
    } else if (item.type === "mcp_tool_call") {
      const entry: ToolTraceEntry = {
        tool: String(item.tool || item.name || "mcp_tool_call"),
        input: item.arguments ?? item.input,
        outputPreview: String(item.result ?? item.output ?? "").slice(0, 400),
        isError: Boolean(item.error || item.status === "failed"),
        timestamp: new Date().toISOString(),
        durationMs: computedDurationMs,
      };
      acc.toolTrace.push(entry);
      onToolTrace?.(entry);
    } else if (item.type === "file_change") {
      const entry: ToolTraceEntry = {
        tool: "file_change",
        input: item.changes ?? item.path,
        outputPreview: String(item.status ?? "applied").slice(0, 400),
        isError: item.status === "failed",
        timestamp: new Date().toISOString(),
        durationMs: computedDurationMs,
      };
      acc.toolTrace.push(entry);
      onToolTrace?.(entry);
    }
  } else if (evt.type === "turn.completed") {
    const u = asRecord(evt.usage);
    if (u) {
      acc.usage.inputTokens += Number(u.input_tokens || 0);
      acc.usage.cacheReadTokens =
        (acc.usage.cacheReadTokens ?? 0) + Number(u.cached_input_tokens || 0);
      acc.usage.outputTokens += Number(u.output_tokens || 0);
      acc.usage.totalTokens = acc.usage.inputTokens + acc.usage.outputTokens;
    }
  } else if (evt.type === "turn.failed" || evt.type === "error") {
    const errObj = asRecord(evt.error);
    acc.errorMessage = String(errObj?.message || evt.message || "codex exec failed");
  }
}

export function parseCodexExecOutput(rawStdout: string): {
  text: string;
  harnessSessionId?: string;
  toolTrace: ToolTraceEntry[];
  usage: TokenUsage;
  errorMessage?: string;
} {
  const acc = createCodexAccumulator();
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return {
      text: "",
      harnessSessionId: acc.harnessSessionId,
      toolTrace: acc.toolTrace,
      usage: acc.usage,
    };
  }
  for (const line of trimmed.split("\n")) {
    consumeCodexLine(acc, line);
  }
  const text =
    acc.parsedJsonEvents > 0
      ? acc.textParts.join("\n").trim()
      : trimmed;

  return {
    text,
    harnessSessionId: acc.harnessSessionId,
    toolTrace: acc.toolTrace,
    usage: acc.usage,
    errorMessage: acc.errorMessage,
  };
}

/**
 * OpenAI Codex CLI subprocess harness (`codex exec --json ...`).
 */
export class CodexCliHarness implements AgentHarness {
  readonly kind = "codex_cli" as const;
  private readonly binaryPath: string;
  private readonly spawnImpl: typeof spawn;
  private readonly cliSemaphore: Semaphore;
  private readonly extraArgs: readonly string[];

  constructor(
    cliSemaphore: Semaphore,
    options: CodexCliHarnessOptions = {},
  ) {
    this.cliSemaphore = cliSemaphore;
    this.binaryPath = options.binaryPath ?? "codex";
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.extraArgs = options.extraArgs ?? [];
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    return this.cliSemaphore.run(() => this.runOnce(ctx), ctx.signal);
  }

  private async runOnce(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    if (ctx.signal.aborted) {
      throw new AgentAbortError(
        ctx.signal.reason instanceof Error
          ? ctx.signal.reason.message
          : String(ctx.signal.reason || "codex_cli session aborted"),
      );
    }

    const startedAt = Date.now();
    const prompt = renderPromptFromContext(ctx.systemPrompt, ctx.messages);
    const args = buildCodexExecArgs(ctx, "-", this.extraArgs);
    const hardTimeoutMs = ctx.budgets.hardTimeoutMs || 1_800_000;
    const idleTimeoutMs = ctx.budgets.idleTimeoutMs || 300_000;

    return new Promise<HarnessExecutionResult>((resolve, reject) => {
      const child = this.spawnImpl(this.binaryPath, args, {
        cwd: ctx.workspaceRoot,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          NO_COLOR: "1",
        },
      });

      if (child.stdin) {
        child.stdin.on("error", () => {
          // ignore EPIPE if child exits early
        });
        child.stdin.end(prompt, "utf8");
      }

      const acc = createCodexAccumulator();
      let stdoutBuf = "";
      let stderrText = "";
      let timedOut = false;
      let aborted = false;
      let cancelKillTimer: (() => void) | undefined;

      const triggerKill = () => {
        cancelKillTimer?.();
        cancelKillTimer = killProcessGroup(child.pid);
      };

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOut = true;
          triggerKill();
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdle();

      const hardTimer = setTimeout(() => {
        timedOut = true;
        triggerKill();
      }, hardTimeoutMs);
      hardTimer.unref?.();

      const onAbort = () => {
        aborted = true;
        triggerKill();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdle();
        stdoutBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          consumeCodexLine(acc, stdoutBuf.slice(0, idx), ctx.onToolTrace, ctx.onTextDelta);
          stdoutBuf = stdoutBuf.slice(idx + 1);
        }
        if (stdoutBuf.length > MAX_CODEX_LINE_BUF_CHARS) {
          stdoutBuf = stdoutBuf.slice(-MAX_CODEX_LINE_BUF_CHARS);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        resetIdle();
        stderrText += chunk.toString("utf8");
        if (stderrText.length > 8192) stderrText = stderrText.slice(-8192);
      });

      child.on("error", (err) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        cancelKillTimer?.();
        ctx.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        cancelKillTimer?.();
        ctx.signal.removeEventListener("abort", onAbort);

        if (stdoutBuf.trim()) {
          consumeCodexLine(acc, stdoutBuf, ctx.onToolTrace, ctx.onTextDelta);
        }

        if (aborted || ctx.signal.aborted) {
          reject(
            new AgentAbortError(
              ctx.signal.reason instanceof Error
                ? ctx.signal.reason.message
                : String(ctx.signal.reason || "codex_cli session aborted"),
            ),
          );
          return;
        }

        if (timedOut) {
          reject(new Error(`codex_cli timed out after ${Date.now() - startedAt}ms`));
          return;
        }

        const text =
          acc.parsedJsonEvents > 0
            ? acc.textParts.join("\n").trim()
            : acc.rawFallbackParts.join("\n").trim();

        if (acc.errorMessage && !text) {
          reject(new Error(`codex_cli error: ${acc.errorMessage}`));
          return;
        }

        if (code !== 0 && !text) {
          reject(
            new Error(
              `codex_cli exited with code ${code}: ${stderrText.trim().slice(0, 500)}`,
            ),
          );
          return;
        }

        resolve({
          text,
          harness: "codex_cli",
          model: ctx.model || "codex-default",
          finishReason: code === 0 ? "stop" : "error",
          toolTrace: acc.toolTrace,
          usage: acc.usage,
          durationMs: Date.now() - startedAt,
          sessionId: ctx.sessionId,
          harnessSessionId: acc.harnessSessionId,
        });
      });
    });
  }
}
