import { spawn } from "node:child_process";
import type { Semaphore } from "../runtime/semaphore.js";
import type {
  AgentBackend,
  AgentExecutionRequest,
  AgentExecutionResult,
  ChatMessage,
  TokenUsage,
  ToolTraceEntry,
} from "./types.js";

export function renderPromptFromMessages(
  systemPrompt: string,
  messages: ChatMessage[],
): string {
  const parts: string[] = [];
  if (systemPrompt.trim()) {
    parts.push(`<system_instructions>\n${systemPrompt.trim()}\n</system_instructions>`);
  }
  for (const msg of messages) {
    const label = msg.role === "user" ? "USER" : "ASSISTANT";
    const text =
      typeof msg.content === "string"
        ? msg.content
        : msg.content
            .map((p) =>
              p.type === "text"
                ? p.text
                : `[Attached image: ${p.mediaType}, ${p.base64.length} base64 chars]`,
            )
            .join("\n");
    parts.push(`[${label}]\n${text}`);
  }
  return parts.join("\n\n");
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 3000).unref?.();
}

export class ClaudeCliBackend implements AgentBackend {
  readonly kind = "claude_cli" as const;

  constructor(
    private readonly cliSemaphore: Semaphore,
    private readonly binaryPath = "claude",
  ) {}

  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    return this.cliSemaphore.run(() => this.runOnce(req));
  }

  private async runOnce(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    const prompt = renderPromptFromMessages(req.systemPrompt, req.messages);
    const args: string[] = [];

    if (req.roleConfig.settings_file) {
      args.push("--settings", req.roleConfig.settings_file);
    }
    if (req.roleConfig.model) {
      args.push("--model", req.roleConfig.model);
    }
    args.push(
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
    );
    if (req.roleConfig.max_turns > 0) {
      args.push("--max-turns", String(req.roleConfig.max_turns));
    }

    const hardTimeoutMs = req.hardTimeoutMs ?? 1_800_000;
    const idleTimeoutMs = req.idleTimeoutMs ?? 300_000;

    return new Promise<AgentExecutionResult>((resolve, reject) => {
      const child = spawn(this.binaryPath, args, {
        cwd: req.cwd || process.cwd(),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          NO_COLOR: "1",
        },
      });

      let stdoutBuf = "";
      let stderrText = "";
      let finalText = "";
      let sessionId: string | undefined;
      let timedOut = false;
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
      }, hardTimeoutMs);
      hardTimer.unref?.();

      const onAbort = () => killProcessGroup(child.pid);
      req.signal?.addEventListener("abort", onAbort, { once: true });

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let evt: any;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (evt.session_id) sessionId = String(evt.session_id);

        if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
          for (const blk of evt.message.content) {
            if (blk.type === "text" && blk.text) {
              const delta = String(blk.text);
              finalText = delta;
              req.onTextDelta?.(delta);
            } else if (blk.type === "tool_use") {
              const entry: ToolTraceEntry = {
                tool: String(blk.name || "unknown"),
                input: blk.input,
                timestamp: new Date().toISOString(),
              };
              toolTrace.push(entry);
              req.onToolTrace?.(entry);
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
        } else if (evt.type === "result") {
          if (typeof evt.result === "string" && evt.result.length > 0) {
            finalText = evt.result;
          }
          if (evt.usage) {
            usage.inputTokens = Number(evt.usage.input_tokens || 0);
            usage.outputTokens = Number(evt.usage.output_tokens || 0);
            usage.cacheReadTokens = Number(evt.usage.cache_read_input_tokens || 0);
            usage.totalTokens = usage.inputTokens + usage.outputTokens;
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        resetIdle();
        stdoutBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          processLine(stdoutBuf.slice(0, idx));
          stdoutBuf = stdoutBuf.slice(idx + 1);
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        resetIdle();
        stderrText += chunk.toString("utf8");
        if (stderrText.length > 8192) stderrText = stderrText.slice(-8192);
      });

      child.on("error", (err) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        req.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(hardTimer);
        if (idleTimer) clearTimeout(idleTimer);
        req.signal?.removeEventListener("abort", onAbort);
        if (stdoutBuf.trim()) processLine(stdoutBuf);

        if (timedOut) {
          reject(new Error(`claude_cli timed out after ${Date.now() - startedAt}ms`));
          return;
        }
        if (code !== 0 && !finalText) {
          reject(
            new Error(
              `claude_cli exited with code ${code}: ${stderrText.trim().slice(0, 500)}`,
            ),
          );
          return;
        }

        resolve({
          text: finalText.trim(),
          backend: "claude_cli",
          model: req.roleConfig.model || "claude-settings-default",
          finishReason: code === 0 ? "stop" : "error",
          toolTrace,
          usage,
          durationMs: Date.now() - startedAt,
          sessionId,
        });
      });
    });
  }
}
