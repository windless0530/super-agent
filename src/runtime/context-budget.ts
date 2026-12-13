import type { ChatMessage, ContentPart } from "./model-types.js";

/**
 * Conservative token estimator (~3.2 chars/token for mixed Chinese + English + code).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk * 1.1 + nonCjk / 3.5);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  if (typeof msg.content === "string") {
    return estimateTextTokens(msg.content) + 8;
  }
  let sum = 8;
  for (const part of msg.content) {
    sum += estimateContentPartTokens(part);
  }
  return sum;
}

function estimateContentPartTokens(part: ContentPart): number {
  if (part.type === "text") return estimateTextTokens(part.text);
  if (part.type === "image") return 1600; // typical multimodal tile budget
  return 16;
}

export interface TrimHistoryResult {
  messages: ChatMessage[];
  estimatedTokens: number;
  droppedCount: number;
}

/**
 * Sliding-window client-side history trimmer.
 * Preserves:
 * 1. First user message (task prompt / intent contract)
 * 2. Any message marked pinned (e.g. early retrieval evidence summary)
 * 3. Most recent messages up to contextBudgetTokens
 */
export function trimConversationHistory(
  messages: ChatMessage[],
  contextBudgetTokens: number,
  systemPromptTokens = 0,
): TrimHistoryResult {
  const available = Math.max(4000, contextBudgetTokens - systemPromptTokens);
  const costs = messages.map((m) => estimateMessageTokens(m));
  const total = costs.reduce((a, b) => a + b, 0);

  if (total <= available || messages.length <= 2) {
    return {
      messages: [...messages],
      estimatedTokens: total + systemPromptTokens,
      droppedCount: 0,
    };
  }

  const keep = new Set<number>();
  let used = 0;

  // Always preserve message 0 (initial task / intent contract) and pinned items.
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (i === 0 || msg.pinned) {
      keep.add(i);
      used += costs[i] ?? 0;
    }
  }

  // Fill from most recent backwards.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (keep.has(i)) continue;
    const cost = costs[i] ?? 0;
    if (used + cost <= available) {
      keep.add(i);
      used += cost;
    }
  }

  const kept: ChatMessage[] = [];
  let droppedCount = 0;
  let omissionInserted = false;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (keep.has(i)) {
      kept.push(msg);
    } else {
      droppedCount += 1;
      if (!omissionInserted) {
        omissionInserted = true;
        kept.push({
          role: "user",
          content:
            "[System Note: Earlier intermediate turns were trimmed to stay within client context budget; pinned evidence and original contract are preserved.]",
        });
      }
    }
  }

  return {
    messages: kept,
    estimatedTokens: used + systemPromptTokens,
    droppedCount,
  };
}
