import type { InboxEventRow, WorkflowKind, WorkflowRunRow } from "../../store/sqlite-store.js";

export type NewIntentRoute =
  | { action: "greeting"; replyHint: string }
  | { action: "start_workflow"; kind: WorkflowKind; effectivePrompt: string; projectName: string };

export type BoundThreadRoute =
  | { action: "explicit_command"; command: "start_dev" | "status" | "cancel"; text: string }
  | { action: "resolve_arbitration"; arbitrationId: string; decisionText: string }
  | { action: "answer_clarification"; clarificationId: string; answerText: string }
  | { action: "supply_repo_setup"; repoHint: string }
  | { action: "rework_task"; stage: "research" | "development"; instruction: string }
  | { action: "contextual_qa"; question: string };

const PURE_GREETING_RE =
  /^(?:你好|您好|hi|hello|hey|哈喽|在吗|在不在|有人吗|早上好|下午好|晚上好|早安|晚安|ping|测试|test)[!！?？。\s~]*$/i;

export const GREETING_REPLY_HINT =
  "你好！我是 **SA-先知**。请直接告诉我你想调研的主题、要写的方案/文档，或需要开发/修复的具体需求与仓库地址，我会立即安排团队接单。";

export function isPureGreetingMessage(
  rawText: string,
  threadHistory: InboxEventRow[] = [],
): boolean {
  const cleanedCurrent = stripUrlsAndMentions(rawText);
  const effectivePrompt = buildEffectivePromptFromHistory(rawText, threadHistory);
  const cleanedEffective = stripUrlsAndMentions(effectivePrompt);
  return !cleanedEffective || (PURE_GREETING_RE.test(cleanedCurrent) && threadHistory.length <= 1);
}

const EXPLICIT_START_DEV_RE =
  /^(?:启动研发|开始研发|开工|进入研发|转研发|开始开发|启动开发)(?:\s+.*)?$/i;
const EXPLICIT_STATUS_RE =
  /^(?:查看进度|进度|状态|查看状态|status|progress)[?？!！。\s]*$/i;
const EXPLICIT_CANCEL_RE =
  /^(?:取消|取消任务|终止|终止任务|停止任务|cancel|abort)[!！。\s]*$/i;

// Explicit coding / write-authorization verbs (checked ONLY after stripping URLs)
const EXPLICIT_DEV_VERB_RE =
  /(?:写代码|编写代码|编码实现|开发实现|代码实现|动手实现|直接实现|修复\s*bug|修\s*bug|改代码|重构代码|提交\s*pr|提交代码|写个脚本|写一个脚本|做一个系统|开发一个|搭建一个|实现这个功能|帮我写一个.*?(?:服务|接口|脚本|程序|插件|前端|后端|页面|工具|bot|cli)|implement\s+|fix\s+the\s+bug|write\s+code|build\s+an?\s+(?:app|service|api|cli|tool))/i;

const CONDITIONAL_COMBO_RE =
  /(?:先调研|先研究|先分析|先评估|先看下)[\s\S]{1,120}(?:如果可行|可行的话|若可行|没问题的话|确认可行后|如果合适|可以的话)[\s\S]{0,40}(?:直接实现|直接开发|就实现|就开发|就开始写|转研发|启动研发)/i;

const REVISION_INSTRUCTION_RE =
  /(?:补充|修改|调整|加上|去掉|增加|细化|重写|重做|返工|更新一下|改一下|改下|再改|再查一下|再调研|重新评估|展开说说|补全|加上对比|增加风险|重新回答|重新生成|另写一版|再写一版|重新整理|重新写|更新文档|更新飞书文档|生成.{0,8}飞书文档|修复|补图|配图|加.{0,4}图)/i;

export function stripUrlsAndMentions(text: string): string {
  return text
    .replace(/<at\s+user_id="[^"]*">[^<]*<\/at>/gi, " ")
    .replace(/@_user_\d+/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/git@[^\s]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitizes an LLM-generated task title into a concise, complete summary strictly <= 20 chars.
 * Strips quotes, brackets, markdown markers, leading labels ("标题："), and trailing punctuation.
 */
export function sanitizeSummarizedTitle(raw: string, maxChars = 20): string {
  const firstLine =
    raw
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";

  let cleaned = firstLine
    .replace(/^[-*#>\d.\s、)）]+/, "")
    .replace(/^(?:任务标题|项目标题|标题|摘要|主题|任务)\s*[:：]\s*/i, "")
    .replace(/[`*"“”'‘’《》【】「」『』[\]（）()]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[，。、：；！？,.;:!?…·—-]+$/g, "")
    .trim();

  if (cleaned.length > maxChars) {
    cleaned = cleaned.slice(0, maxChars).replace(/[，。、：；！？,.;:!?…·—\s-]+$/g, "").trim();
  }
  return cleaned;
}

export function deriveProjectName(prompt: string): string {
  const cleaned = stripUrlsAndMentions(prompt)
    .replace(/^(?:请|帮我|麻烦|帮忙|先|直接|立即|请你|我现在要给|我现在想|研究下|分析一下|调研一下)/, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (!cleaned) return "未命名任务";
  const firstClause = cleaned.split(/[。！？!?\n]/)[0]?.trim() || cleaned;
  return sanitizeSummarizedTitle(firstClause, 20) || "未命名任务";
}

/**
 * Backfills unbound thread root message + follow-ups from inbox_events so context is never lost.
 */
export function buildEffectivePromptFromHistory(
  currentText: string,
  threadHistory: InboxEventRow[],
): string {
  if (threadHistory.length <= 1) return currentText.trim();
  const uniqueTexts: string[] = [];
  for (const row of threadHistory) {
    const t = row.text_content.trim();
    if (!t) continue;
    if (uniqueTexts[uniqueTexts.length - 1] !== t) {
      uniqueTexts.push(t);
    }
  }
  const cur = currentText.trim();
  if (cur && uniqueTexts[uniqueTexts.length - 1] !== cur) {
    uniqueTexts.push(cur);
  }
  if (uniqueTexts.length <= 1) return cur;
  return [
    "【原始主诉】",
    uniqueTexts[0],
    "",
    "【同话题补充信息】",
    ...uniqueTexts.slice(1).map((t, i) => `${i + 1}. ${t}`),
  ].join("\n");
}

/**
 * Routes a message not yet bound to an existing workflow run.
 * Security & UX invariants:
 * 1. Only pure greetings trigger a greeting prompt.
 * 2. URLs never trigger development write authorization.
 * 3. Any substantive non-coding request defaults safely into Stage 1 `research`
 *    (NEVER asks "是方案调研还是开发实现").
 */
export function routeNewIntent(
  rawText: string,
  threadHistory: InboxEventRow[] = [],
): NewIntentRoute {
  const effectivePrompt = buildEffectivePromptFromHistory(rawText, threadHistory);
  const cleanedEffective = stripUrlsAndMentions(effectivePrompt);

  if (isPureGreetingMessage(rawText, threadHistory)) {
    return {
      action: "greeting",
      replyHint: GREETING_REPLY_HINT,
    };
  }

  const projectName = deriveProjectName(effectivePrompt);

  if (CONDITIONAL_COMBO_RE.test(cleanedEffective)) {
    return {
      action: "start_workflow",
      kind: "research_then_development",
      effectivePrompt,
      projectName,
    };
  }

  if (EXPLICIT_DEV_VERB_RE.test(cleanedEffective)) {
    return {
      action: "start_workflow",
      kind: "development",
      effectivePrompt,
      projectName,
    };
  }

  // Safe default: enter Stage 1 research directly without asking "research or dev?"
  return {
    action: "start_workflow",
    kind: "research",
    effectivePrompt,
    projectName,
  };
}

/**
 * Phase-aware router inside an already-bound task thread (Thread A or Worker Group).
 * Priority order:
 * 1. Explicit commands (启动研发/开工/查看进度/取消) — NEVER hijacked by guards
 * 2. Pending arbitration — text decision fallback
 * 3. Pending clarification — answers
 * 4. Pending dev setup — repo URL supply
 * 5. Explicit awaiting-rework state (after clicking "打回返工" on a Feishu card) -> unconditional rework_task
 * 6. Implicit revision/rework instruction or attachment follow-up on research/development stage -> rework_task
 * 7. Contextual Q&A
 */
export function routeBoundThreadMessage(params: {
  rawText: string;
  run: Pick<WorkflowRunRow, "status" | "phase">;
  pendingArbitrationId?: string;
  pendingClarificationId?: string;
  hasPendingDevSetup?: boolean;
  awaitingReworkInput?: boolean;
  reworkStage?: "research" | "development";
  hasAttachments?: boolean;
}): BoundThreadRoute {
  const cleaned = stripUrlsAndMentions(params.rawText);

  // 1. Explicit commands always have highest priority
  if (EXPLICIT_START_DEV_RE.test(cleaned)) {
    return { action: "explicit_command", command: "start_dev", text: params.rawText.trim() };
  }
  if (EXPLICIT_STATUS_RE.test(cleaned)) {
    return { action: "explicit_command", command: "status", text: params.rawText.trim() };
  }
  if (EXPLICIT_CANCEL_RE.test(cleaned)) {
    return { action: "explicit_command", command: "cancel", text: params.rawText.trim() };
  }

  // 2. Pending arbitration text fallback
  if (params.pendingArbitrationId) {
    return {
      action: "resolve_arbitration",
      arbitrationId: params.pendingArbitrationId,
      decisionText: cleaned || params.rawText.trim(),
    };
  }

  // 3. Pending clarification
  if (params.pendingClarificationId) {
    return {
      action: "answer_clarification",
      clarificationId: params.pendingClarificationId,
      answerText: params.rawText.trim(),
    };
  }

  // 4. Pending dev setup (waiting for Git repo URL)
  if (params.hasPendingDevSetup) {
    return {
      action: "supply_repo_setup",
      repoHint: params.rawText.trim(),
    };
  }

  const isDevStage =
    params.run.status.startsWith("研发") || params.run.phase.startsWith("dev_");
  const inferredStage: "research" | "development" =
    params.reworkStage ?? (isDevStage ? "development" : "research");

  // 5. Explicit awaiting-rework state (e.g. user clicked "打回返工" on a Feishu card and is now providing prompt/attachments)
  if (params.awaitingReworkInput) {
    return {
      action: "rework_task",
      stage: inferredStage,
      instruction: params.rawText.trim() || "请按最新附件与上下文进行返工修订",
    };
  }

  // 6. Research or Development stage revision/rework instruction (or attachment-bearing follow-up)
  const isResearchReworkable =
    params.run.status === "调研待验收" ||
    params.run.status === "调研成功" ||
    params.run.status === "调研中" ||
    params.run.status === "调研失败";
  const isDevReworkable =
    params.run.status === "研发待验收" ||
    params.run.status === "研发成功" ||
    params.run.status === "研发中" ||
    params.run.status === "研发失败";

  if (
    (isResearchReworkable || isDevReworkable) &&
    (REVISION_INSTRUCTION_RE.test(cleaned) || Boolean(params.hasAttachments))
  ) {
    return {
      action: "rework_task",
      stage: isDevReworkable ? "development" : "research",
      instruction: params.rawText.trim() || "请按最新附件与上下文进行返工修订",
    };
  }

  // 7. Contextual Q&A
  return {
    action: "contextual_qa",
    question: params.rawText.trim(),
  };
}
