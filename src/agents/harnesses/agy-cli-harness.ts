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
        const ndjsonPayload = JSON.stringify({
          event: "user",
          message: { content: prompt },
        });
        child.stdin.end(`${ndjsonPayload}\n`, "utf8");
      }

      let stdoutBuf = "";
      let stderrText = "";
      let streamedText = "";
      let finalResponse = "";
      let resultStatus = "";
      let resultError = "";
      let harnessSessionId: string | undefined;
      let timedOut = false;
      let aborted = false;
      let cancelKillTimer: (() => void) | undefined;
      const toolTrace: ToolTraceEntry[] = [];
      const toolStepStartedAt = new Map<string, number>();
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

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
      }, hardTimeoutMs + 10_000);
      hardTimer.unref?.();

      const onAbort = () => {
        aborted = true;
        triggerKill();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const processLine = (line: string) => {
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
          harnessSessionId = String(evt.conversation_id);
        }

        const su = asRecord(evt.step_update);
        if (evt.event === "step_update" && su) {
          if (su.conversation_id) harnessSessionId = String(su.conversation_id);
          if (su.step_type === "agent_response" && su.text_delta) {
            const delta = String(su.text_delta);
            if (streamedText.length < MAX_AGY_BUF_CHARS) {
              streamedText += delta;
            }
            ctx.onTextDelta?.(delta);
          } else if (
            su.step_type &&
            su.step_type !== "user_input" &&
            su.step_type !== "agent_response" &&
            su.step_type !== "thought" &&
            su.step_type !== "thinking" &&
            su.step_type !== "checkpoint"
          ) {
            const toolInfo = asRecord(su.tool_info);
            const rawToolName = String(
              toolInfo?.name || su.tool_name || su.tool || su.name || su.step_type,
            );
            const toolParams = asRecord(toolInfo?.parameters || su.arguments || su.input);
            const mcpToolName =
              rawToolName === "call_mcp_tool" && typeof toolParams?.ToolName === "string"
                ? toolParams.ToolName.replace(/^"|"$/g, "").trim()
                : "";
            const toolName = mcpToolName ? `mcp:${mcpToolName}` : rawToolName;
            const stepKey = String(
              su.step_index ?? su.step_id ?? su.id ?? `${toolName}:${toolTrace.length}`,
            );
            if (!toolStepStartedAt.has(stepKey)) {
              toolStepStartedAt.set(stepKey, Date.now());
            }
            if (su.state === "DONE" || su.state === "ERROR") {
              const toolError = asRecord(toolInfo?.error);
              const startedStepMs = toolStepStartedAt.get(stepKey);
              toolStepStartedAt.delete(stepKey);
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
                input:
                  toolInfo?.parameters || su.input || su.arguments || su.command || su.query,
                outputPreview: String(
                  toolInfo?.output ||
                    toolError?.message ||
                    su.output ||
                    su.result ||
                    su.text_delta ||
                    su.summary ||
                    "",
                ).slice(0, 400),
                isError:
                  su.state === "ERROR" || Boolean(su.error) || Boolean(toolInfo?.error),
                timestamp: new Date().toISOString(),
                durationMs,
              };
              toolTrace.push(entry);
              ctx.onToolTrace?.(entry);
            }
          }
        } else if (evt.event === "result") {
          const res = asRecord(evt.result);
          if (res) {
            if (res.conversation_id) harnessSessionId = String(res.conversation_id);
            if (typeof res.response === "string") {
              finalResponse = res.response;
            }
            if (typeof res.status === "string") {
              resultStatus = res.status;
            }
            if (typeof res.error === "string" && res.error.trim()) {
              resultError = res.error.trim();
            }
            const u = asRecord(res.usage);
            if (u) {
              usage.inputTokens = Number(u.input_tokens || 0);
              usage.outputTokens = Number(u.output_tokens || 0);
              usage.thinkingTokens = Number(u.thinking_tokens || 0);
              usage.cacheReadTokens = Number(u.cache_read_tokens || 0);
              usage.totalTokens = Number(
                u.total_tokens || usage.inputTokens + usage.outputTokens,
              );
            }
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
        if ((code !== 0 || resultStatus === "ERROR") && !text) {
          const detail = resultError || stderrText.trim().slice(0, 500);
          reject(
            new Error(
              `agy_cli exited with code ${code}${resultStatus ? ` (${resultStatus})` : ""}: ${detail}`,
            ),
          );
          return;
        }

        resolve({
          text,
          harness: "agy_cli",
          backend: "agy_cli",
          model: model || "agy-default",
          finishReason: code === 0 && resultStatus !== "ERROR" ? "stop" : "error",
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
