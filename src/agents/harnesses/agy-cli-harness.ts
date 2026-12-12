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

export interface AgyCliHarnessOptions {
  binaryPath?: string;
  spawnImpl?: typeof spawn;
}

/**
 * Antigravity CLI subprocess harness (`agy -p ... --output-format stream-json`).
 */
export class AgyCliHarness implements AgentHarness {
  readonly kind = "agy_cli" as const;
  private readonly binaryPath: string;
  private readonly spawnImpl: typeof spawn;

  constructor(
    private readonly cliSemaphore: Semaphore,
    options: AgyCliHarnessOptions = {},
  ) {
    this.binaryPath = options.binaryPath ?? "agy";
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    return this.cliSemaphore.run(() => this.runOnce(ctx), ctx.signal);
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

    const args: string[] = [
      "-p",
      prompt,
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

      let stdoutBuf = "";
      let stderrText = "";
      let streamedText = "";
      let finalResponse = "";
      let harnessSessionId: string | undefined;
      let timedOut = false;
      let aborted = false;
      const toolTrace: ToolTraceEntry[] = [];
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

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
      }, hardTimeoutMs + 10_000);
      hardTimer.unref?.();

      const onAbort = () => {
        aborted = true;
        killProcessGroup(child.pid);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let evt: any;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (evt.conversation_id) {
          harnessSessionId = String(evt.conversation_id);
        }

        if (evt.event === "step_update" && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id) harnessSessionId = String(su.conversation_id);
          if (su.step_type === "agent_response" && su.text_delta) {
            const delta = String(su.text_delta);
            streamedText += delta;
            ctx.onTextDelta?.(delta);
          } else if (
            su.step_type &&
            su.step_type !== "user_input" &&
            su.step_type !== "agent_response" &&
            su.step_type !== "thought" &&
            su.step_type !== "thinking"
          ) {
            const toolName = String(
              su.tool_name || su.tool || su.name || su.step_type,
            );
            if (su.state === "DONE" || su.state === "ERROR") {
              const entry: ToolTraceEntry = {
                tool: toolName,
                input: su.input || su.arguments || su.command || su.query,
                outputPreview: String(
                  su.output || su.result || su.text_delta || su.summary || "",
                ).slice(0, 400),
                isError: su.state === "ERROR" || Boolean(su.error),
                timestamp: new Date().toISOString(),
                durationMs:
                  typeof su.duration_seconds === "number"
                    ? Math.round(su.duration_seconds * 1000)
                    : undefined,
              };
              toolTrace.push(entry);
              ctx.onToolTrace?.(entry);
            }
          }
        } else if (evt.event === "result" && evt.result) {
          const res = evt.result;
          if (res.conversation_id) harnessSessionId = String(res.conversation_id);
          if (typeof res.response === "string") {
            finalResponse = res.response;
          }
          if (res.usage) {
            usage.inputTokens = Number(res.usage.input_tokens || 0);
            usage.outputTokens = Number(res.usage.output_tokens || 0);
            usage.thinkingTokens = Number(res.usage.thinking_tokens || 0);
            usage.cacheReadTokens = Number(res.usage.cache_read_tokens || 0);
            usage.totalTokens = Number(
              res.usage.total_tokens || usage.inputTokens + usage.outputTokens,
            );
          }
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdle();
        stdoutBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          processLine(stdoutBuf.slice(0, idx));
          stdoutBuf = stdoutBuf.slice(idx + 1);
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
        ctx.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        ctx.signal.removeEventListener("abort", onAbort);
        if (stdoutBuf.trim()) processLine(stdoutBuf);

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

        const text = (finalResponse || streamedText).trim();
        if (timedOut) {
          reject(new Error(`agy_cli timed out after ${Date.now() - startedAt}ms`));
          return;
        }
        if (code !== 0 && !text) {
          reject(
            new Error(
              `agy_cli exited with code ${code}: ${stderrText.trim().slice(0, 500)}`,
            ),
          );
          return;
        }

        resolve({
          text,
          harness: "agy_cli",
          backend: "agy_cli",
          model: model || "agy-default",
          finishReason: code === 0 ? "stop" : "error",
          toolTrace,
          usage,
          durationMs: Date.now() - startedAt,
          sessionId: ctx.sessionId,
          harnessSessionId,
        });
      });
    });
  }
}
