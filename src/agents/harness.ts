import type { AgentHarness, ChatMessage, HarnessKind } from "./types.js";

/**
 * Registry of pluggable AgentHarness backends keyed by HarnessKind.
 */
export class HarnessRegistry {
  private readonly harnesses = new Map<HarnessKind, AgentHarness>();

  register(harness: AgentHarness): this {
    this.harnesses.set(harness.kind, harness);
    return this;
  }

  has(kind: HarnessKind): boolean {
    return this.harnesses.has(kind);
  }

  get(kind: HarnessKind): AgentHarness {
    const found = this.harnesses.get(kind);
    if (!found) {
      throw new Error(`No AgentHarness registered for kind="${kind}"`);
    }
    return found;
  }

  listKinds(): HarnessKind[] {
    return Array.from(this.harnesses.keys());
  }
}

export function renderPromptFromContext(
  systemPrompt: string,
  messages: readonly ChatMessage[],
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

export function killProcessGroup(pid: number | undefined): () => void {
  if (!pid) return () => {};
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 3000);
  timer.unref?.();
  return () => clearTimeout(timer);
}
