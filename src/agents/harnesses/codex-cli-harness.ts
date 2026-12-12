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

export function buildCodexExecArgs(
  ctx: HarnessExecutionContext,
  prompt: string,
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

  args.push(prompt);
  return args;
}

export function parseCodexExecOutput(rawStdout: string): {
  text: string;
  harnessSessionId?: string;
  toolTrace: ToolTraceEntry[];
  usage: TokenUsage;
  errorMessage?: string;
} {
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
  const toolTrace: ToolTraceEntry[] = [];
  const textParts: string[] = [];
  let harnessSessionId: string | undefined;
  let errorMessage: string | undefined;
  let parsedJsonEvents = 0;

  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { text: "", harnessSessionId, toolTrace, usage };
  }

  for (const line of trimmed.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    let evt: any;
    try {
      evt = JSON.parse(l);
    } catch {
      continue;
    }
    parsedJsonEvents += 1;

    if (evt.thread_id) {
      harnessSessionId = String(evt.thread_id);
    }

    if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      if (
        (item.type === "agent_message" || item.type === "message") &&
        typeof item.text === "string"
      ) {
        textParts.push(item.text);
      } else if (item.type === "command_execution") {
        toolTrace.push({
          tool: "command_execution",
          input: { command: item.command },
          outputPreview: String(item.aggregated_output ?? "").slice(0, 400),
          isError:
            typeof item.exit_code === "number"
              ? item.exit_code !== 0
              : item.status === "failed",
          timestamp: new Date().toISOString(),
        });
      } else if (item.type === "mcp_tool_call") {
        toolTrace.push({
          tool: String(item.tool || item.name || "mcp_tool_call"),
          input: item.arguments ?? item.input,
          outputPreview: String(item.result ?? item.output ?? "").slice(0, 400),
          isError: Boolean(item.error || item.status === "failed"),
          timestamp: new Date().toISOString(),
        });
      } else if (item.type === "file_change") {
        toolTrace.push({
          tool: "file_change",
          input: item.changes ?? item.path,
          outputPreview: String(item.status ?? "applied").slice(0, 400),
          isError: item.status === "failed",
          timestamp: new Date().toISOString(),
        });
      }
    } else if (evt.type === "turn.completed" && evt.usage) {
      usage.inputTokens += Number(evt.usage.input_tokens || 0);
      usage.cacheReadTokens =
        (usage.cacheReadTokens ?? 0) + Number(evt.usage.cached_input_tokens || 0);
      usage.outputTokens += Number(evt.usage.output_tokens || 0);
      usage.totalTokens = usage.inputTokens + usage.outputTokens;
    } else if (evt.type === "turn.failed" || evt.type === "error") {
      errorMessage = String(evt.error?.message || evt.message || "codex exec failed");
    }
  }

  const text =
    parsedJsonEvents > 0
      ? textParts.join("\n").trim()
      : trimmed;

  return { text, harnessSessionId, toolTrace, usage, errorMessage };
}

/**
 * OpenAI Codex CLI subprocess harness (`codex exec --json ...`).
 */
export class CodexCliHarness implements AgentHarness {
  readonly kind = "codex_cli" as const;
  private readonly binaryPath: string;
  private readonly spawnImpl: typeof spawn;
  private readonly extraArgs: readonly string[];

  constructor(
    private readonly cliSemaphore: Semaphore,
    options: CodexCliHarnessOptions = {},
  ) {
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
    const args = buildCodexExecArgs(ctx, prompt, this.extraArgs);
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
                : String(ctx.signal.reason || "codex_cli session aborted"),
            ),
          );
          return;
        }

        if (timedOut) {
          reject(new Error(`codex_cli timed out after ${Date.now() - startedAt}ms`));
          return;
        }

        const parsed = parseCodexExecOutput(stdoutText);
        for (const entry of parsed.toolTrace) {
          ctx.onToolTrace?.(entry);
        }
        if (parsed.text) {
          ctx.onTextDelta?.(parsed.text);
        }

        if (parsed.errorMessage && !parsed.text) {
          reject(new Error(`codex_cli error: ${parsed.errorMessage}`));
          return;
        }

        if (code !== 0 && !parsed.text) {
          reject(
            new Error(
              `codex_cli exited with code ${code}: ${stderrText.trim().slice(0, 500)}`,
            ),
          );
          return;
        }

        resolve({
          text: parsed.text,
          harness: "codex_cli",
          model: ctx.model || "codex-default",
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
