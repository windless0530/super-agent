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

export interface ClaudeCodeHarnessOptions {
  binaryPath?: string;
  spawnImpl?: typeof spawn;
  dangerouslySkipPermissions?: boolean;
}

const MAX_CLI_STDOUT_CHARS = 16 * 1024 * 1024;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function buildClaudeCodeArgs(
  ctx: HarnessExecutionContext,
  prompt?: string,
  opts?: { dangerouslySkipPermissions?: boolean },
): string[] {
  const args: string[] = [];
  if (ctx.roleConfig.settings_file) {
    args.push("--settings", ctx.roleConfig.settings_file);
  }
  if (ctx.model) {
    args.push("--model", ctx.model);
  }
  if (prompt) {
    args.push("-p", prompt);
  } else {
    args.push("-p");
  }
  args.push("--output-format", "json");
  if (opts?.dangerouslySkipPermissions !== false) {
    args.push("--dangerously-skip-permissions");
  }
  if (ctx.budgets.maxTurns > 0) {
    args.push("--max-turns", String(ctx.budgets.maxTurns));
  }
  if (ctx.addDirs && ctx.addDirs.length > 0) {
    for (const dir of ctx.addDirs) {
      args.push("--add-dir", dir);
    }
  }
  return args;
}

export function parseClaudeCodeJsonOutput(rawStdout: string): {
  text: string;
  harnessSessionId?: string;
  toolTrace: ToolTraceEntry[];
  usage: TokenUsage;
  isError: boolean;
  errorMessage?: string;
} {
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
  const toolTrace: ToolTraceEntry[] = [];
  const toolById = new Map<string, ToolTraceEntry>();
  let text = "";
  let harnessSessionId: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;

  const consumeEvent = (evtRaw: unknown) => {
    const evt = asRecord(evtRaw);
    if (!evt) return;
    if (evt.session_id) harnessSessionId = String(evt.session_id);

    const msg = asRecord(evt.message);
    if (evt.type === "assistant" && Array.isArray(msg?.content)) {
      for (const blkRaw of msg.content) {
        const blk = asRecord(blkRaw);
        if (!blk) continue;
        if (blk.type === "text" && blk.text) {
          text = String(blk.text);
        } else if (blk.type === "tool_use") {
          const entry: ToolTraceEntry = {
            tool: String(blk.name || "unknown"),
            input: blk.input,
            timestamp: new Date().toISOString(),
          };
          toolTrace.push(entry);
          if (typeof blk.id === "string" && blk.id) {
            toolById.set(blk.id, entry);
          }
        }
      }
    } else if (evt.type === "user" && Array.isArray(msg?.content)) {
      for (const blkRaw of msg.content) {
        const blk = asRecord(blkRaw);
        if (!blk || blk.type !== "tool_result") continue;
        const toolUseId = typeof blk.tool_use_id === "string" ? blk.tool_use_id : "";
        const target =
          (toolUseId ? toolById.get(toolUseId) : undefined) ??
          [...toolTrace].reverse().find((t) => !t.outputPreview);
        if (target && !target.outputPreview) {
          const rawOut =
            typeof blk.content === "string"
              ? blk.content
              : JSON.stringify(blk.content ?? "");
          target.outputPreview = rawOut.slice(0, 400);
          target.isError = Boolean(blk.is_error);
        }
      }
    } else if (evt.type === "result" || "result" in evt) {
      if (typeof evt.result === "string") {
        text = evt.result;
      }
      if (evt.is_error) {
        isError = true;
        errorMessage =
          typeof evt.result === "string" && evt.result
            ? evt.result
            : String(evt.error || "claude_code returned error result");
      }
      const u = asRecord(evt.usage);
      if (u) {
        usage.inputTokens = Number(u.input_tokens || 0);
        usage.outputTokens = Number(u.output_tokens || 0);
        usage.cacheReadTokens = Number(u.cache_read_input_tokens || 0);
        usage.totalTokens = usage.inputTokens + usage.outputTokens;
      }
    }
  };

  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { text: "", harnessSessionId, toolTrace, usage, isError, errorMessage };
  }

  // Try single JSON payload (object or array from `--output-format json`)
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) consumeEvent(item);
    } else if (parsed && typeof parsed === "object") {
      consumeEvent(parsed);
    } else {
      text = String(parsed);
    }
    return { text: text.trim(), harnessSessionId, toolTrace, usage, isError, errorMessage };
  } catch {
    // Fall back to line-delimited JSON (NDJSON) or plain text
  }

  let parsedAnyJsonLine = false;
  for (const line of trimmed.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    try {
      consumeEvent(JSON.parse(l));
      parsedAnyJsonLine = true;
    } catch {
      // ignore malformed line
    }
  }

  if (!parsedAnyJsonLine) {
    text = trimmed;
  }

  return { text: text.trim(), harnessSessionId, toolTrace, usage, isError, errorMessage };
}

/**
 * Claude Code CLI subprocess harness (`claude -p <prompt> --output-format json`).
 */
export class ClaudeCodeHarness implements AgentHarness {
  readonly kind = "claude_code" as const;
  private readonly binaryPath: string;
  private readonly spawnImpl: typeof spawn;
  private readonly cliSemaphore: Semaphore;
  private readonly dangerouslySkipPermissions: boolean;

  constructor(
    cliSemaphore: Semaphore,
    options: ClaudeCodeHarnessOptions = {},
  ) {
    this.cliSemaphore = cliSemaphore;
    this.binaryPath = options.binaryPath ?? "claude";
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.dangerouslySkipPermissions = options.dangerouslySkipPermissions ?? true;
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    return this.cliSemaphore.run(() => this.runOnce(ctx), ctx.signal);
  }

  private async runOnce(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    if (ctx.signal.aborted) {
      throw new AgentAbortError(
        ctx.signal.reason instanceof Error
          ? ctx.signal.reason.message
          : String(ctx.signal.reason || "claude_code session aborted"),
      );
    }

    const startedAt = Date.now();
    const prompt = renderPromptFromContext(ctx.systemPrompt, ctx.messages);
    // Pass prompt via stdin to avoid Linux MAX_ARG_STRLEN (128 KB) E2BIG crashes on large contexts
    const args = buildClaudeCodeArgs(ctx, undefined, {
      dangerouslySkipPermissions: this.dangerouslySkipPermissions,
    });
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
          // ignore EPIPE if child exits before consuming stdin
        });
        child.stdin.end(prompt, "utf8");
      }

      let stdoutText = "";
      let stdoutTruncated = false;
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
        const textChunk = chunk.toString("utf8");
        if (stdoutText.length + textChunk.length <= MAX_CLI_STDOUT_CHARS) {
          stdoutText += textChunk;
        } else {
          stdoutTruncated = true;
          stdoutText = (stdoutText + textChunk).slice(-MAX_CLI_STDOUT_CHARS);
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

        if (aborted || ctx.signal.aborted) {
          reject(
            new AgentAbortError(
              ctx.signal.reason instanceof Error
                ? ctx.signal.reason.message
                : String(ctx.signal.reason || "claude_code session aborted"),
            ),
          );
          return;
        }

        if (timedOut) {
          reject(new Error(`claude_code timed out after ${Date.now() - startedAt}ms`));
          return;
        }

        const parsed = parseClaudeCodeJsonOutput(stdoutText);
        if (stdoutTruncated && !parsed.text) {
          reject(new Error("claude_code stdout exceeded 16MB buffer limit"));
          return;
        }
        for (const entry of parsed.toolTrace) {
          ctx.onToolTrace?.(entry);
        }
        if (parsed.text) {
          ctx.onTextDelta?.(parsed.text);
        }

        if (parsed.isError) {
          reject(new Error(parsed.errorMessage || "claude_code execution error"));
          return;
        }

        if (code !== 0 && !parsed.text) {
          reject(
            new Error(
              `claude_code exited with code ${code}: ${stderrText.trim().slice(0, 500)}`,
            ),
          );
          return;
        }

        resolve({
          text: parsed.text,
          harness: "claude_code",
          backend: "claude_cli",
          model: ctx.model || "claude-settings-default",
          finishReason: code === 0 ? "stop" : "error",
          toolTrace: parsed.toolTrace,
          usage: parsed.usage,
          durationMs: Date.now() - startedAt,
          sessionId: ctx.sessionId,
          harnessSessionId: parsed.harnessSessionId,
        });
      });
    });
  }
}
