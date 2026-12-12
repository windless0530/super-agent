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

export function buildClaudeCodeArgs(
  ctx: HarnessExecutionContext,
  prompt: string,
  opts?: { dangerouslySkipPermissions?: boolean },
): string[] {
  const args: string[] = [];
  if (ctx.roleConfig.settings_file) {
    args.push("--settings", ctx.roleConfig.settings_file);
  }
  if (ctx.model) {
    args.push("--model", ctx.model);
  }
  args.push("-p", prompt, "--output-format", "json");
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
  let text = "";
  let harnessSessionId: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;

  const consumeEvent = (evt: any) => {
    if (!evt || typeof evt !== "object") return;
    if (evt.session_id) harnessSessionId = String(evt.session_id);

    if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
      for (const blk of evt.message.content) {
        if (blk.type === "text" && blk.text) {
          text = String(blk.text);
        } else if (blk.type === "tool_use") {
          toolTrace.push({
            tool: String(blk.name || "unknown"),
            input: blk.input,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } else if (evt.type === "user" && Array.isArray(evt.message?.content)) {
      for (const blk of evt.message.content) {
        if (blk.type === "tool_result") {
          const last = toolTrace[toolTrace.length - 1];
          if (last && !last.outputPreview) {
            const rawOut =
              typeof blk.content === "string"
                ? blk.content
                : JSON.stringify(blk.content ?? "");
            last.outputPreview = rawOut.slice(0, 400);
            last.isError = Boolean(blk.is_error);
          }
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
      if (evt.usage) {
        usage.inputTokens = Number(evt.usage.input_tokens || 0);
        usage.outputTokens = Number(evt.usage.output_tokens || 0);
        usage.cacheReadTokens = Number(evt.usage.cache_read_input_tokens || 0);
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
  private readonly dangerouslySkipPermissions: boolean;

  constructor(
    private readonly cliSemaphore: Semaphore,
    options: ClaudeCodeHarnessOptions = {},
  ) {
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
    const args = buildClaudeCodeArgs(ctx, prompt, {
      dangerouslySkipPermissions: this.dangerouslySkipPermissions,
    });
    const hardTimeoutMs = ctx.budgets.hardTimeoutMs || 1_800_000;
    const idleTimeoutMs = ctx.budgets.idleTimeoutMs || 300_000;

    return new Promise<HarnessExecutionResult>((resolve, reject) => {
      const child = this.spawnImpl(this.binaryPath, args, {
        cwd: ctx.workspaceRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          NO_COLOR: "1",
        },
      });

      let stdoutText = "";
      let stderrText = "";
      let timedOut = false;
      let aborted = false;

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOut = true;
          killProcessGroup(child.pid);
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdle();

      const hardTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid);
      }, hardTimeoutMs);
      hardTimer.unref?.();

      const onAbort = () => {
        aborted = true;
        killProcessGroup(child.pid);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdle();
        stdoutText += chunk.toString("utf8");
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        resetIdle();
        stderrText += chunk.toString("utf8");
        if (stderrText.length > 8192) stderrText = stderrText.slice(-8192);
      });

      child.on("error", (err) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        ctx.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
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
