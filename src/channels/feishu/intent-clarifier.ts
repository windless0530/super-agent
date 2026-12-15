import fs from "node:fs";
import path from "node:path";
import type { AgentRegistry } from "../../agents/registry.js";
import { extractRepoHintFromText } from "../../collaboration/repo-provisioner.js";
import type { IntentCatalog } from "../../config/intents.js";
import type { InboxEventRow, WorkflowKind, WorkflowRunRow } from "../../store/sqlite-store.js";
import {
  GREETING_REPLY_HINT,
  isPureGreetingMessage,
  routeBoundThreadMessage,
  routeNewIntent,
  sanitizeSummarizedTitle,
} from "./intent-router.js";
import {
  describeAttachmentType,
  MULTIMODAL_OCR_RULES,
  readInlineTextPreview,
} from "./multimodal-intake.js";

export interface ClarificationQuestion {
  id: string;
  question: string;
  recommendedDefault: string;
  impact: "high" | "medium";
}

export interface ClarificationAssessment {
  needsClarification: boolean;
  reason: string;
  questions: ClarificationQuestion[];
  title?: string;
  intentId: string;
  intentName: string;
  intentReason?: string;
}

export interface UnifiedIntakeResult extends ClarificationAssessment {
  action: "greeting" | "start_workflow";
  replyHint?: string;
  workflowKind: WorkflowKind;
  repoHint?: string;
  localPaths: string[];
  attachmentSummaryMarkdown: string;
  enrichedPrompt: string;
}

export type ArbitrationOutcomeKind =
  | "approve_continue"
  | "revise_more"
  | "cancel_task";

export type BoundThreadActionKind =
  | "start_dev"
  | "status"
  | "cancel"
  | "resolve_arbitration"
  | "answer_clarification"
  | "supply_repo_setup"
  | "rework_task"
  | "edit_doc"
  | "new_task"
  | "contextual_qa";

export interface UnifiedBoundThreadResult {
  action: BoundThreadActionKind;
  stage?: "research" | "development";
  docType?: "research" | "spec";
  repoHint?: string;
  clarificationUseDefaults?: boolean;
  arbitrationOutcome?: ArbitrationOutcomeKind;
  qaAnswer?: string;
  localPaths: string[];
  attachmentSummaryMarkdown: string;
  enrichedText: string;
}

export const ATTACHMENT_CONTENT_DELIMITER = "=== ATTACHMENT_CONTENT ===";

const SKIP_CLARIFICATION_RE =
  /(?:直接开始|无需澄清|不用澄清|按默认开始|按默认|直接做|别问了|skip\s+clarif|use\s+defaults?)/i;

const VALID_WORKFLOW_KINDS = new Set<WorkflowKind>([
  "research",
  "development",
  "research_then_development",
]);

const VALID_BOUND_ACTIONS = new Set<BoundThreadActionKind>([
  "start_dev",
  "status",
  "cancel",
  "resolve_arbitration",
  "answer_clarification",
  "supply_repo_setup",
  "rework_task",
  "edit_doc",
  "new_task",
  "contextual_qa",
]);

const VALID_ARB_OUTCOMES = new Set<ArbitrationOutcomeKind>([
  "approve_continue",
  "revise_more",
  "cancel_task",
]);

export function isExplicitSkipClarification(text: string): boolean {
  return SKIP_CLARIFICATION_RE.test(text);
}

export function buildIntentContract(params: {
  prompt: string;
  kind: WorkflowKind;
  questions?: ClarificationQuestion[];
  userAnswers?: string;
  usedDefaults?: boolean;
  intentId?: string;
  intentName?: string;
  intentReason?: string;
  imageOcrContext?: string;
}): string {
  const lines: string[] = [
    "<intent-contract>",
    `  <workflow_kind>${params.kind}</workflow_kind>`,
  ];
  if (params.intentId || params.intentName) {
    lines.push(
      `  <intent_profile id="${escapeXml(params.intentId || "default")}" name="${escapeXml(params.intentName || "通用技术与方案调研")}">${escapeXml(params.intentReason || "")}</intent_profile>`,
    );
  }
  lines.push(`  <original_goal>${escapeXml(params.prompt.trim())}</original_goal>`);
  if (params.imageOcrContext && params.imageOcrContext.trim()) {
    lines.push(
      `  <image_ocr_context>${escapeXml(params.imageOcrContext.trim())}</image_ocr_context>`,
    );
  }
  if (params.questions && params.questions.length > 0) {
    lines.push("  <clarifications>");
    for (const q of params.questions) {
      lines.push(
        `    <item id="${q.id}" default="${escapeXml(q.recommendedDefault)}">${escapeXml(q.question)}</item>`,
      );
    }
    lines.push("  </clarifications>");
    lines.push(
      `  <resolution mode="${params.usedDefaults ? "defaults" : "user_confirmed"}">${escapeXml(
        params.userAnswers || "采用全部推荐默认值",
      )}</resolution>`,
    );
  } else {
    lines.push('  <resolution mode="clear_no_clarification">需求边界清晰，直接执行</resolution>');
  }
  lines.push("</intent-contract>");
  return lines.join("\n");
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function normalizeWorkflowKind(raw: unknown): WorkflowKind | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim() as WorkflowKind;
  return VALID_WORKFLOW_KINDS.has(trimmed) ? trimmed : null;
}

function normalizeBoundAction(raw: unknown): BoundThreadActionKind | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim() as BoundThreadActionKind;
  return VALID_BOUND_ACTIONS.has(trimmed) ? trimmed : null;
}

function normalizeArbitrationOutcome(raw: unknown): ArbitrationOutcomeKind | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim() as ArbitrationOutcomeKind;
  return VALID_ARB_OUTCOMES.has(trimmed) ? trimmed : null;
}

function normalizeRepoHint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim();
  if (!cleaned || /^(?:null|none|无|无仓库)$/i.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * Extracts the first balanced JSON object substring while respecting quoted strings & escapes.
 */
function extractFirstJsonObject(text: string): { jsonText: string; start: number; end: number } | null {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fenced && fenced[1]) {
    const inner = extractBalancedBraces(fenced[1]);
    if (inner) {
      return {
        jsonText: inner.jsonText,
        start: fenced.index,
        end: fenced.index + fenced[0].length,
      };
    }
  }
  return extractBalancedBraces(text);
}

function extractBalancedBraces(text: string): { jsonText: string; start: number; end: number } | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { jsonText: text.slice(start, i + 1), start, end: i + 1 };
      }
    }
  }
  return null;
}

/**
 * Splits two-section unified commander output into:
 * 1) JSON metadata section (above `=== ATTACHMENT_CONTENT ===`)
 * 2) Raw attachment OCR / visual understanding Markdown section (below delimiter)
 */
export function parseUnifiedIntakeOutput(
  rawOutput: string,
  hasAttachments: boolean,
): { parsed: Record<string, unknown> | null; attachmentSummaryMarkdown: string } {
  const delimiterRe = /^[ \t]*={3,}[ \t]*ATTACHMENT_CONTENT[ \t]*={3,}[ \t]*$/im;
  const delimMatch = delimiterRe.exec(rawOutput);

  let metaPart = rawOutput;
  let attachmentSummaryMarkdown = "";

  if (delimMatch) {
    metaPart = rawOutput.slice(0, delimMatch.index).trim();
    attachmentSummaryMarkdown = rawOutput
      .slice(delimMatch.index + delimMatch[0].length)
      .trim();
  } else {
    const inlineIdx = rawOutput.indexOf(ATTACHMENT_CONTENT_DELIMITER);
    if (inlineIdx !== -1) {
      metaPart = rawOutput.slice(0, inlineIdx).trim();
      attachmentSummaryMarkdown = rawOutput
        .slice(inlineIdx + ATTACHMENT_CONTENT_DELIMITER.length)
        .trim();
    }
  }

  let parsed: Record<string, unknown> | null = null;
  let jsonSpan: { start: number; end: number } | null = null;
  const extracted = extractFirstJsonObject(metaPart);
  if (extracted) {
    try {
      const candidate: unknown = JSON.parse(extracted.jsonText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
        jsonSpan = { start: extracted.start, end: extracted.end };
      }
    } catch {
      parsed = null;
    }
  }

  // Fallback recovery if model forgot delimiter on an attachment request
  if (hasAttachments && !attachmentSummaryMarkdown) {
    const fromJson =
      (typeof parsed?.attachmentSummary === "string" && parsed.attachmentSummary.trim()) ||
      (typeof parsed?.ocrSummary === "string" && parsed.ocrSummary.trim()) ||
      (typeof parsed?.attachmentContent === "string" && parsed.attachmentContent.trim()) ||
      "";
    if (fromJson) {
      attachmentSummaryMarkdown = fromJson;
    } else if (jsonSpan) {
      const outside = `${metaPart.slice(0, jsonSpan.start)}\n${metaPart.slice(jsonSpan.end)}`.trim();
      if (outside.length >= 8) {
        attachmentSummaryMarkdown = outside;
      }
    } else if (!parsed && rawOutput.trim()) {
      attachmentSummaryMarkdown = rawOutput.trim();
    }
  }

  return { parsed, attachmentSummaryMarkdown };
}

function buildEnrichedPrompt(basePrompt: string, attachmentSummaryMarkdown: string): string {
  const cleanBase = basePrompt.trim();
  const cleanSummary = attachmentSummaryMarkdown.trim();
  if (!cleanSummary) {
    return cleanBase || "请理解并处理附件中的内容";
  }
  if (cleanBase.includes("[附件理解与 OCR 提取内容]")) {
    return cleanBase;
  }
  return [
    cleanBase || "请理解并处理附件中的内容",
    `[附件理解与 OCR 提取内容]\n${cleanSummary}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function normalizeClarificationQuestions(raw: unknown): ClarificationQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (q): q is Record<string, unknown> =>
        Boolean(
          q &&
            typeof q === "object" &&
            !Array.isArray(q) &&
            (q as Record<string, unknown>).question &&
            (q as Record<string, unknown>).recommendedDefault,
        ),
    )
    .slice(0, 3)
    .map((q, idx) => ({
      id: String(q.id || `Q${idx + 1}`),
      question: String(q.question),
      recommendedDefault: String(q.recommendedDefault),
      impact: q.impact === "medium" ? "medium" : "high",
    }));
}

function buildAttachmentListing(existingPaths: string[]): {
  fileEntries: string[];
  inlinePreviews: string[];
} {
  const inlinePreviews: string[] = [];
  const fileEntries = existingPaths.map((p, idx) => {
    const kindLabel = describeAttachmentType(p);
    const preview = readInlineTextPreview(p);
    if (preview) {
      inlinePreviews.push(`### 附件 ${idx + 1}（${path.basename(p)}）文本摘录\n${preview}`);
    }
    return `${idx + 1}. [${kindLabel}] ${p}`;
  });
  return { fileEntries, inlinePreviews };
}

function mapFallbackBoundRoute(params: {
  rawText: string;
  enrichedText: string;
  localPaths: string[];
  attachmentSummaryMarkdown: string;
  run: WorkflowRunRow;
  pendingArbitrationId?: string;
  pendingClarificationId?: string;
  hasPendingDevSetup?: boolean;
  awaitingReworkInput?: boolean;
  reworkStage?: "research" | "development";
}): UnifiedBoundThreadResult {
  const route = routeBoundThreadMessage({
    rawText: params.enrichedText || params.rawText,
    run: params.run,
    pendingArbitrationId: params.pendingArbitrationId,
    pendingClarificationId: params.pendingClarificationId,
    hasPendingDevSetup: params.hasPendingDevSetup,
    awaitingReworkInput: params.awaitingReworkInput,
    reworkStage: params.reworkStage,
    hasAttachments: params.localPaths.length > 0,
  });
  const base = {
    localPaths: params.localPaths,
    attachmentSummaryMarkdown: params.attachmentSummaryMarkdown,
    enrichedText: params.enrichedText,
  };
  switch (route.action) {
    case "explicit_command":
      return {
        ...base,
        action: route.command,
        repoHint:
          route.command === "start_dev"
            ? (extractRepoHintFromText(route.text) ?? undefined)
            : undefined,
      };
    case "resolve_arbitration": {
      const outcome: ArbitrationOutcomeKind = /取消|终止|cancel|fail/i.test(route.decisionText)
        ? "cancel_task"
        : /批准|进入开发|通过/i.test(route.decisionText)
          ? "approve_continue"
          : "revise_more";
      return {
        ...base,
        action: "resolve_arbitration",
        arbitrationOutcome: outcome,
      };
    }
    case "answer_clarification":
      return {
        ...base,
        action: "answer_clarification",
        clarificationUseDefaults: isExplicitSkipClarification(route.answerText),
      };
    case "supply_repo_setup":
      return {
        ...base,
        action: "supply_repo_setup",
        repoHint: extractRepoHintFromText(route.repoHint) || route.repoHint.trim() || undefined,
      };
    case "rework_task":
      return {
        ...base,
        action: "rework_task",
        stage: route.stage,
      };
    case "contextual_qa":
      return {
        ...base,
        action: "contextual_qa",
      };
  }
}

export interface AnalyzeNewRequestParams {
  rawText: string;
  effectivePrompt: string;
  threadHistory?: InboxEventRow[];
  localPaths?: string[];
  workspaceDir: string;
  label?: string;
  correlationId?: string;
  currentRound?: number;
  intentCatalog?: IntentCatalog;
  fixedWorkflowKind?: WorkflowKind;
  timeoutMs?: number;
}

export interface AnalyzeBoundThreadParams {
  rawText: string;
  run: WorkflowRunRow;
  localPaths?: string[];
  pendingArbitration?: { id: string; phase: string; summary: string } | null;
  pendingClarification?: { id: string; round: number; questions: ClarificationQuestion[] } | null;
  hasPendingDevSetup?: boolean;
  awaitingReworkInput?: boolean;
  reworkStage?: "research" | "development";
  /** True when the user sent an unbound message referencing an existing task ID or bound doc URL. */
  isImplicitReference?: boolean;
  workspaceDir: string;
  label?: string;
  timeoutMs?: number;
}

interface NewRequestContext {
  params: AnalyzeNewRequestParams;
  catalog?: IntentCatalog;
  existingPaths: string[];
  hasAttachments: boolean;
  cleanRawText: string;
  cleanEffectivePrompt: string;
  hitRoundCap: boolean;
  defaultProfile: { id: string; name: string };
  fileEntries: string[];
  inlinePreviews: string[];
  fallbackRoute: ReturnType<typeof routeNewIntent>;
  fallbackKind: WorkflowKind;
  heuristicProfile: { id: string; name: string };
}

interface BoundThreadContext {
  params: AnalyzeBoundThreadParams;
  existingPaths: string[];
  hasAttachments: boolean;
  cleanRawText: string;
  fileEntries: string[];
  inlinePreviews: string[];
  defaultStage: "research" | "development";
  hasPublishedDoc: boolean;
  defaultDocType: "research" | "spec";
}

function buildGreetingResult(
  ctx: NewRequestContext,
  reason: string,
  replyHint = GREETING_REPLY_HINT,
): UnifiedIntakeResult {
  return {
    action: "greeting",
    replyHint,
    workflowKind: "research",
    needsClarification: false,
    reason,
    questions: [],
    intentId: ctx.defaultProfile.id,
    intentName: ctx.defaultProfile.name,
    localPaths: [],
    attachmentSummaryMarkdown: "",
    enrichedPrompt: ctx.cleanEffectivePrompt,
  };
}

function buildAttachmentFallbackSummary(existingPaths: string[], inlinePreviews: string[]): string {
  if (existingPaths.length === 0) return "";
  return [
    `（附件已存档至：${existingPaths.join("、")}，前置多模态提取异常，请下游角色直接打开原文件核验）`,
    ...(inlinePreviews.length > 0 ? inlinePreviews : []),
  ].join("\n\n");
}

function buildNewRequestOfflineFallback(ctx: NewRequestContext): UnifiedIntakeResult {
  if (
    !ctx.hasAttachments &&
    !ctx.params.fixedWorkflowKind &&
    isPureGreetingMessage(ctx.cleanRawText, ctx.params.threadHistory ?? [])
  ) {
    return buildGreetingResult(ctx, "纯寒暄消息，直接友好问候");
  }
  const explicitSkip = isExplicitSkipClarification(ctx.cleanEffectivePrompt);
  const fallbackSummary = ctx.inlinePreviews.join("\n\n");
  const effectiveProfile =
    ctx.fallbackKind === "development" ? ctx.defaultProfile : ctx.heuristicProfile;
  return {
    action: "start_workflow",
    workflowKind: ctx.fallbackKind,
    repoHint: extractRepoHintFromText(ctx.cleanEffectivePrompt) ?? undefined,
    needsClarification: false,
    reason: explicitSkip
      ? "用户显式指示直接开始/无需澄清"
      : ctx.hitRoundCap
        ? "已达到最多 2 轮澄清上限，自动收敛开工"
        : "默认不打扰，需求可直接开工",
    questions: [],
    intentId: effectiveProfile.id,
    intentName: effectiveProfile.name,
    intentReason: "离线/无模型兜底匹配",
    localPaths: ctx.existingPaths,
    attachmentSummaryMarkdown: fallbackSummary,
    enrichedPrompt: buildEnrichedPrompt(ctx.cleanEffectivePrompt, fallbackSummary),
  };
}

function buildNewRequestPrompts(ctx: NewRequestContext): {
  systemPrompt: string;
  userContent: string;
} {
  const whitelistBlock = ctx.catalog
    ? ctx.catalog.buildRoutingPromptBlock()
    : '【意图白名单】\n1. `default` — **通用技术与方案调研（默认兜底意图）**';

  const systemPromptLines: string[] = [
    "你是 SA-先知 的统一前置需求理解引擎（一次调用完成：多模态附件阅读与 OCR 提取 + 寒暄/工作流赛道判断 + 意图白名单分流 + 任务标题提炼 + 仓库地址提取 + 清晰度评估）。",
    "",
  ];

  if (ctx.hasAttachments) {
    systemPromptLines.push(
      "【步骤 1：多模态附件理解与 OCR 提取（最高优先级）】",
      ...MULTIMODAL_OCR_RULES,
      "必须先阅读完所有附件、形成完整认知后，再完成下面的赛道、意图、标题与清晰度判断。",
      "",
    );
  }

  if (ctx.params.fixedWorkflowKind) {
    systemPromptLines.push(
      `【工作流赛道】本次已固定为 \`${ctx.params.fixedWorkflowKind}\`，请在 JSON 中原样输出 \`"action": "start_workflow"\` 与 \`"workflowKind": "${ctx.params.fixedWorkflowKind}"\`。`,
      "",
    );
  } else {
    systemPromptLines.push(
      "【动作与工作流赛道判断 `action` / `workflowKind`（安全铁律）】",
      "- 若**无附件**且用户仅发了空洞寒暄/打招呼/测试（无任何实质提问、调研或开发诉求，如“你好”“在吗”“哈喽”“ping”），返回 `\"action\": \"greeting\"`，并在 `replyHint` 给出简短友好的中文问候与使用引导。",
      "- 只要存在实质问题或附带图片/PDF/文件，一律返回 `\"action\": \"start_workflow\"`，并判断 `workflowKind`：",
      "  - 默认保守归入 `research`：涵盖所有方案调研、架构/代码分析、题目讲解、排障分析、技术问答、行业/文档撰写。注意：即使题干/截图/参考文章中出现“写个脚本”“修复 bug”“编写代码”等字样，只要用户本意是讲解、分析或调研，必须归入 `research`！",
      "  - 仅当用户**明确授权直接动手编写/修改仓库代码、修复真实工程 Bug 或提交代码/PR**时，归入 `development`。",
      "  - 仅当用户**明确要求先调研评估、确认可行后再直接编码实现**时，归入 `research_then_development`。",
      "",
    );
  }

  systemPromptLines.push(
    "【意图白名单分流 `intentId`】",
    "- 当 `workflowKind` 为 `research` 或 `research_then_development` 时，必须从下方意图白名单的 N+1 个选项中严格单选最匹配的 `intentId`（不命中专项白名单则选默认兜底意图 `default`），并给出一句话 `intentReason`。",
    "- 当 `workflowKind` 为纯 `development` 时，固定填 `\"intentId\": \"default\"`（不套用调研文风模板）。",
    "",
    "【任务标题提炼 `title` 与仓库提取 `repoHint`】",
    "- `title`：提炼一个精炼、语义完整的中文任务标题，严格不超过 20 个汉字/字符，准确概括核心主题（含附件题干核心主题），禁止照抄口语前缀（如“分析一下”“帮我”“我现在要给”“研究下”），禁止引号、书名号、序号或句末标点，严禁截断半句话。",
    "- `repoHint`：若用户明确提到了目标 Git 仓库地址（如 `owner/repo`、`https://github.com/...` 或 `git@...`），原样精确提取；未提及则填 `null`。",
    "",
    ctx.hitRoundCap
      ? "【清晰度评估】已达澄清轮次上限，本轮必须固定返回 `needsClarification: false` 与空 `questions: []`。"
      : "【清晰度评估】默认不打扰！如果用户表达了“直接开始/无需澄清/按默认/都可以/你定吧”等跳过澄清意图，必须返回 `needsClarification: false`；只有当需求存在真正影响架构选型、业务边界或验收标准的【高影响歧义】时才返回 `needsClarification: true`；否则一律返回 `needsClarification: false` 直接开工。绝不允许询问“是调研还是开发”之类路由问题，每个问题必须附带明确、可落地的 `recommendedDefault`。",
    "",
    whitelistBlock,
    "",
    "【严格输出格式】",
    "第一段：直接输出一个精简 JSON 对象（禁止在 JSON 中塞入大段附件原文）：",
    '```json\n{"action": "start_workflow", "replyHint": null, "workflowKind": "research", "title": "不超过20字的精炼标题", "repoHint": null, "intentId": "白名单ID或default", "intentReason": "一句话归类依据", "needsClarification": false, "reason": "...", "questions": [{"id": "Q1", "question": "...", "recommendedDefault": "...", "impact": "high"}]}\n```',
  );

  if (ctx.hasAttachments) {
    systemPromptLines.push(
      `第二段：另起一行输出固定分隔符 \`${ATTACHMENT_CONTENT_DELIMITER}\`，随后直接输出结构清晰、完整的中文多模态理解与 OCR 逐字提取 Markdown 正文（保留所有题干文字、公式、表格、图形结构与参考答案疑点，不要再包 JSON 转义）。`,
    );
  }

  const userContentParts: string[] = [
    ctx.cleanEffectivePrompt
      ? `用户文字需求：\n${ctx.cleanEffectivePrompt}`
      : "用户仅发送了附件，未附带文字。",
  ];
  if (ctx.hasAttachments) {
    userContentParts.push(
      `本地附件路径（共 ${ctx.existingPaths.length} 份，请先逐一阅读并提取 OCR/正文与视觉信息）：\n${ctx.fileEntries.join("\n")}`,
    );
    if (ctx.inlinePreviews.length > 0) {
      userContentParts.push(ctx.inlinePreviews.join("\n\n"));
    }
  }

  return {
    systemPrompt: systemPromptLines.join("\n"),
    userContent: userContentParts.join("\n\n"),
  };
}

function buildNewRequestResultFromParsed(
  ctx: NewRequestContext,
  parsed: Record<string, unknown>,
  finalAttachmentSummary: string,
  enrichedPrompt: string,
): UnifiedIntakeResult {
  if (!ctx.hasAttachments && !ctx.params.fixedWorkflowKind && parsed.action === "greeting") {
    const replyHint =
      typeof parsed.replyHint === "string" && parsed.replyHint.trim()
        ? parsed.replyHint.trim()
        : GREETING_REPLY_HINT;
    return buildGreetingResult(
      ctx,
      String(parsed.reason || "纯寒暄消息，直接友好问候"),
      replyHint,
    );
  }

  const workflowKind: WorkflowKind =
    ctx.params.fixedWorkflowKind ??
    normalizeWorkflowKind(parsed.workflowKind ?? parsed.kind) ??
    ctx.fallbackKind;

  const extractedTitle =
    typeof parsed.title === "string" ? sanitizeSummarizedTitle(parsed.title, 20) : "";
  const title = extractedTitle.length >= 2 ? extractedTitle : undefined;
  const repoHint = normalizeRepoHint(parsed.repoHint);

  const rawIntentId = typeof parsed.intentId === "string" ? parsed.intentId.trim() : "";
  const resolvedIntent =
    workflowKind === "development"
      ? ctx.defaultProfile
      : ctx.catalog
        ? ctx.catalog.resolveById(rawIntentId)
        : { id: rawIntentId || "default", name: "通用技术与方案调研" };
  const intentReason =
    workflowKind === "development"
      ? "纯研发赛道固定采用默认意图"
      : typeof parsed.intentReason === "string" && parsed.intentReason.trim()
        ? parsed.intentReason.trim()
        : undefined;

  const questions = normalizeClarificationQuestions(parsed.questions);
  const shouldClarify =
    !ctx.hitRoundCap && Boolean(parsed.needsClarification) && questions.length > 0;

  return {
    action: "start_workflow",
    workflowKind,
    title,
    repoHint,
    intentId: resolvedIntent.id,
    intentName: resolvedIntent.name,
    intentReason,
    needsClarification: shouldClarify,
    reason: shouldClarify
      ? String(parsed.reason || "存在高影响边界待确认")
      : ctx.hitRoundCap
        ? "已达到最多 2 轮澄清上限，自动收敛开工"
        : String(parsed.reason || "需求足够清晰，直接开工"),
    questions: shouldClarify ? questions : [],
    localPaths: ctx.existingPaths,
    attachmentSummaryMarkdown: finalAttachmentSummary,
    enrichedPrompt,
  };
}

function buildBoundThreadPrompts(ctx: BoundThreadContext): {
  systemPrompt: string;
  userContent: string;
} {
  const { params } = ctx;
  const pendingContextLines: string[] = [];
  if (params.pendingArbitration) {
    pendingContextLines.push(
      `- **当前正等待人工仲裁**（arbitrationId=${params.pendingArbitration.id}，阶段=${params.pendingArbitration.phase}）：${params.pendingArbitration.summary.slice(0, 300)}`,
      "  → 若用户是在给出裁决意见，请选 `resolve_arbitration` 并严格按语义判断 `arbitrationOutcome`：",
      "    - `approve_continue`：批准当前版本继续（如 Phase 1 批准进入编码）",
      "    - `revise_more`：要求继续修改/不批准当前版本（注意：“不要通过，先改 Spec” 必须是 `revise_more` 而非 `approve_continue`！）",
      "    - `cancel_task`：明确要求取消/放弃/终止任务",
    );
  }
  if (params.pendingClarification) {
    pendingContextLines.push(
      `- **当前正等待需求澄清回复**（clarificationId=${params.pendingClarification.id}，第 ${params.pendingClarification.round} 轮）：`,
      ...params.pendingClarification.questions.map(
        (q) => `  - ${q.id}: ${q.question}（推荐默认：${q.recommendedDefault}）`,
      ),
      "  → 若用户是在回答澄清问题或表示按默认/都可以/直接开始，请选 `answer_clarification`；若用户表达“按默认/都可以/你定吧/直接跑”等跳过偏好，则 `clarificationUseDefaults: true`，否则 `false`。",
    );
  }
  if (params.hasPendingDevSetup) {
    pendingContextLines.push(
      "- **当前正等待用户提供目标代码仓库**：若用户回复了仓库地址或 `owner/repo`，请选 `supply_repo_setup` 并在 `repoHint` 中精确提取。",
    );
  }
  if (params.awaitingReworkInput) {
    pendingContextLines.push(
      `- **用户刚刚点击了「打回返工 / 重开」按钮，当前正等待用户的返工修改指令**（目标阶段：\`${ctx.defaultStage}\`）。除非用户明确表示取消任务（\`cancel\`）或仅查询进度（\`status\`），否则应归类为 \`rework_task\`，\`stage\` 填 \`"${ctx.defaultStage}"\`。`,
    );
  }

  const showEditDoc = ctx.hasPublishedDoc && !params.awaitingReworkInput;
  const systemPromptLines: string[] = [
    "你是 SA-先知 的已绑定任务话题统一语义路由与答疑引擎（一次调用完成：多模态附件阅读与 OCR + 用户意图动作判别 + 参数提取 + 必要时直接答疑）。",
    "",
    "【当前任务上下文】",
    `- 任务编号：${params.run.run_id}`,
    `- 任务标题：${params.run.project_name}`,
    `- 工作流类型：${params.run.kind}｜当前状态：${params.run.status}（phase=${params.run.phase}，第 ${params.run.current_round} 轮）`,
    params.run.repo_url ? `- 已绑定仓库：${params.run.repo_url}` : "",
    params.run.branch_name ? `- 开发分支：${params.run.branch_name}` : "",
    params.run.research_doc_url ? `- 方案文档：${params.run.research_doc_url}` : "",
    params.run.spec_doc_url ? `- Spec 文档：${params.run.spec_doc_url}` : "",
    params.run.acceptance_doc_url ? `- 验收文档：${params.run.acceptance_doc_url}` : "",
    `- 原始需求摘要：${params.run.prompt.slice(0, 600)}`,
    "",
    ...(pendingContextLines.length > 0
      ? ["【当前待处理状态（高优先级）】", ...pendingContextLines, ""]
      : []),
    ...(ctx.hasAttachments
      ? [
          "【多模态附件理解与 OCR 提取】",
          ...MULTIMODAL_OCR_RULES,
          "先阅读全部附件后再做下方动作判断，并将完整 OCR/视觉提取结果原样输出在 `=== ATTACHMENT_CONTENT ===` 之后。",
          "",
        ]
      : []),
    "【可选动作 `action` 判别准则】",
    "1. `start_dev`：用户明确指令启动/转入研发写代码（如“开工写代码吧”“进入研发”“按方案开始开发”），若提及仓库则在 `repoHint` 提取。",
    "2. `status`：用户单纯询问当前进度、状态、做到哪一步了。",
    "3. `cancel`：用户明确要求取消、终止、放弃或停掉当前任务（如“不做了关掉吧”“算了取消”）。",
    "4. `resolve_arbitration`：仅当存在待处理人工仲裁且用户给出裁决意见时使用，同时准确填写 `arbitrationOutcome`（`approve_continue` | `revise_more` | `cancel_task`）。",
    "5. `answer_clarification`：仅当存在待处理澄清且用户回复澄清偏好或指示按默认开始时使用，同时填写 `clarificationUseDefaults`（true/false）。",
    "6. `supply_repo_setup`：仅当存在待确认代码仓且用户提供仓库地址时使用，同时填写 `repoHint`。",
    ...(showEditDoc
      ? [
          `7. \`edit_doc\`（**优先用于已发布文档的对话修改，与飞书文档评论改稿同源**）：当前任务已有在线发布文档（${params.run.research_doc_url ? "方案文档" : ""}${params.run.research_doc_url && params.run.spec_doc_url ? "/" : ""}${params.run.spec_doc_url ? "Spec 文档" : ""}），用户通过对话要求对文档进行整体或局部修改（如调整整体结构、增删章节、重写段落、润色、补图、修正事实/数据/排版错误等），且**未**要求推翻重做整套圣裁评审或改写代码仓库；此时选 \`edit_doc\`，\`docType\` 填 \`"research"\` 或 \`"spec"\`（默认 \`"${ctx.defaultDocType}"\`）。`,
        ]
      : []),
    `${showEditDoc ? "8" : "7"}. \`rework_task\`：用户点击了「打回返工/重开」按钮正提供返工意见，或处于研发编码阶段要求修改代码/修复 bug，或文档尚未产出，或明确要求推翻重做完整调研并重新走圣裁评审；\`stage\` 填 \`"research"\` 或 \`"development"\`（默认 \`"${ctx.defaultStage}"\`）。`,
    `${showEditDoc ? "9" : "8"}. \`contextual_qa\`：用户仅就当前任务、文档细节、实现原理或历史变更进行提问咨询（例如“你为什么修改了第二段？”“这个指标怎么算的？”），并未要求修改文档或返工；此时必须在 \`qaAnswer\` 字段直接给出简明、准确、基于任务事实的中文回复！**严禁调用 \`lark-cli docs +create\` 另建文档！**`,
    ...(params.isImplicitReference
      ? [
          `${showEditDoc ? "10" : "9"}. \`new_task\`：本消息并非在原任务话题内回复，而是仅在文本中引用了该历史任务编号/文档作为参考，实际上用户是在发起一个**全新的独立课题/任务**（例如“参考 SA-xxx 的格式，帮我新调研 YYY”）；此时选 \`new_task\`，交由新任务接入流程立项。`,
        ]
      : []),
    "",
    "【严格输出格式】",
    "第一段：直接输出一个精简 JSON 对象：",
    '```json\n{"action": "contextual_qa", "stage": "research", "docType": "research", "repoHint": null, "clarificationUseDefaults": false, "arbitrationOutcome": null, "qaAnswer": "仅当 action 为 contextual_qa 时填写回复，否则 null"}\n```',
    ...(ctx.hasAttachments
      ? [
          `第二段：另起一行输出固定分隔符 \`${ATTACHMENT_CONTENT_DELIMITER}\`，随后直接输出完整的中文多模态理解与 OCR 提取 Markdown 正文。`,
        ]
      : []),
  ].filter((line) => line !== "");

  const userContentParts: string[] = [
    ctx.cleanRawText ? `用户本轮发言：\n${ctx.cleanRawText}` : "用户仅发送了附件，未附带文字。",
  ];
  if (ctx.hasAttachments) {
    userContentParts.push(
      `本轮附带本地附件（共 ${ctx.existingPaths.length} 份）：\n${ctx.fileEntries.join("\n")}`,
    );
    if (ctx.inlinePreviews.length > 0) {
      userContentParts.push(ctx.inlinePreviews.join("\n\n"));
    }
  }

  return {
    systemPrompt: systemPromptLines.join("\n"),
    userContent: userContentParts.join("\n\n"),
  };
}

function buildBoundThreadResultFromParsed(
  ctx: BoundThreadContext,
  parsed: Record<string, unknown>,
  finalAttachmentSummary: string,
  enrichedText: string,
): UnifiedBoundThreadResult | null {
  let action = normalizeBoundAction(parsed.action);
  // State guardrails: disallow pending-only actions when that pending record does not exist
  if (action === "resolve_arbitration" && !ctx.params.pendingArbitration) {
    action = "rework_task";
  }
  if (action === "answer_clarification" && !ctx.params.pendingClarification) {
    action = "contextual_qa";
  }
  if (action === "supply_repo_setup" && !ctx.params.hasPendingDevSetup) {
    action = normalizeRepoHint(parsed.repoHint) ? "start_dev" : "contextual_qa";
  }
  if (action === "edit_doc" && (!ctx.hasPublishedDoc || ctx.params.awaitingReworkInput)) {
    action = "rework_task";
  }
  if (action === "new_task" && !ctx.params.isImplicitReference) {
    action = "contextual_qa";
  }
  if (!action) return null;

  const stage: "research" | "development" =
    parsed.stage === "development"
      ? "development"
      : parsed.stage === "research"
        ? "research"
        : ctx.defaultStage;
  const docType: "research" | "spec" =
    parsed.docType === "spec"
      ? "spec"
      : parsed.docType === "research"
        ? "research"
        : ctx.defaultDocType;

  return {
    action,
    stage,
    docType,
    repoHint: normalizeRepoHint(parsed.repoHint),
    clarificationUseDefaults: Boolean(parsed.clarificationUseDefaults),
    arbitrationOutcome: normalizeArbitrationOutcome(parsed.arbitrationOutcome) ?? undefined,
    qaAnswer:
      typeof parsed.qaAnswer === "string" && parsed.qaAnswer.trim()
        ? parsed.qaAnswer.trim()
        : undefined,
    localPaths: ctx.existingPaths,
    attachmentSummaryMarkdown: finalAttachmentSummary,
    enrichedText,
  };
}

export class IntentClarifier {
  private readonly agents?: AgentRegistry;
  private readonly intentCatalog?: IntentCatalog;

  constructor(agents?: AgentRegistry, intentCatalog?: IntentCatalog) {
    this.agents = agents;
    this.intentCatalog = intentCatalog;
  }

  private async runTimedCommander(req: {
    label: string;
    runId?: string;
    correlationId?: string;
    systemPrompt: string;
    userContent: string;
    workspaceDir: string;
    existingPaths: string[];
    timeoutMs: number;
    timeoutReason: string;
  }): Promise<string> {
    if (!this.agents) {
      throw new Error("AgentRegistry is not configured");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(req.timeoutReason), req.timeoutMs);
    timer.unref?.();
    try {
      const addDirs =
        req.existingPaths.length > 0
          ? Array.from(new Set(req.existingPaths.map((p) => path.dirname(p))))
          : undefined;
      const res = await this.agents.getByRole("commander").run({
        label: req.label,
        runId: req.runId,
        stage: "intake",
        correlationId: req.correlationId,
        systemPrompt: req.systemPrompt,
        messages: [{ role: "user", content: req.userContent }],
        workspaceDir: req.workspaceDir,
        addDirs,
        signal: controller.signal,
      });
      return res.text;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Unified single-call SA-先知 pre-dispatch understanding for NEW requests:
   * Strictly ONE commander LLM turn per new user interaction performs ALL of:
   *   1. Multimodal attachment reading & OCR extraction (images, PDFs, files -> plain text/Markdown);
   *   2. Semantic greeting vs workflow track routing (`greeting` / `research` / `development` / `research_then_development`);
   *   3. Whitelist business intent routing (N intents + default; forced to `default` for pure `development`);
   *   4. <=20-char semantic task title summarization;
   *   5. Git repo hint extraction (`repoHint`);
   *   6. Non-intrusive high-impact clarity assessment (semantically honoring skip/default phrasing).
   *
   * Zero natural-language regex pre-filtering runs on the live LLM path.
   */
  async analyzeNewRequest(params: AnalyzeNewRequestParams): Promise<UnifiedIntakeResult> {
    const catalog = params.intentCatalog ?? this.intentCatalog;
    const existingPaths = (params.localPaths ?? []).filter((p) => Boolean(p && fs.existsSync(p)));
    const cleanRawText = params.rawText.trim();
    const cleanEffectivePrompt = params.effectivePrompt.trim() || cleanRawText;
    const defaultProfile = catalog
      ? catalog.resolveById("default")
      : { id: "default", name: "通用技术与方案调研" };
    const { fileEntries, inlinePreviews } = buildAttachmentListing(existingPaths);
    const fallbackRoute = routeNewIntent(cleanEffectivePrompt, params.threadHistory ?? []);
    const fallbackKind: WorkflowKind =
      params.fixedWorkflowKind ??
      (fallbackRoute.action === "start_workflow" ? fallbackRoute.kind : "research");

    const ctx: NewRequestContext = {
      params,
      catalog,
      existingPaths,
      hasAttachments: existingPaths.length > 0,
      cleanRawText,
      cleanEffectivePrompt,
      hitRoundCap: (params.currentRound ?? 0) >= 2,
      defaultProfile,
      fileEntries,
      inlinePreviews,
      fallbackRoute,
      fallbackKind,
      heuristicProfile: catalog ? catalog.matchHeuristicFallback(cleanEffectivePrompt) : defaultProfile,
    };

    if (!this.agents) {
      return buildNewRequestOfflineFallback(ctx);
    }

    const { systemPrompt, userContent } = buildNewRequestPrompts(ctx);
    try {
      const rawOutput = await this.runTimedCommander({
        label: params.label ?? (ctx.hasAttachments ? "unified-intake:multimodal" : "unified-intake:text"),
        correlationId: params.correlationId,
        systemPrompt,
        userContent,
        workspaceDir: params.workspaceDir,
        existingPaths,
        timeoutMs: params.timeoutMs ?? (ctx.hasAttachments ? 120_000 : 90_000),
        timeoutReason: "unified intake timeout",
      });

      const { parsed, attachmentSummaryMarkdown } = parseUnifiedIntakeOutput(
        rawOutput,
        ctx.hasAttachments,
      );
      const finalAttachmentSummary =
        attachmentSummaryMarkdown ||
        (ctx.hasAttachments && inlinePreviews.length > 0 ? inlinePreviews.join("\n\n") : "");
      const enrichedPrompt = buildEnrichedPrompt(cleanEffectivePrompt, finalAttachmentSummary);

      if (parsed) {
        return buildNewRequestResultFromParsed(ctx, parsed, finalAttachmentSummary, enrichedPrompt);
      }

      const heuristicOnEnriched = catalog
        ? catalog.matchHeuristicFallback(enrichedPrompt)
        : ctx.heuristicProfile;
      const effectiveProfile =
        fallbackKind === "development" ? defaultProfile : heuristicOnEnriched;
      return {
        action: "start_workflow",
        workflowKind: fallbackKind,
        repoHint: extractRepoHintFromText(cleanEffectivePrompt) ?? undefined,
        needsClarification: false,
        reason: "需求足够清晰，直接开工",
        questions: [],
        intentId: effectiveProfile.id,
        intentName: effectiveProfile.name,
        intentReason: "默认/关键词兜底归类",
        localPaths: existingPaths,
        attachmentSummaryMarkdown: finalAttachmentSummary,
        enrichedPrompt,
      };
    } catch (err) {
      console.warn(
        `[IntentClarifier] analyzeNewRequest fallback (kind=${fallbackKind}, intent=${ctx.heuristicProfile.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!ctx.hasAttachments && !params.fixedWorkflowKind && fallbackRoute.action === "greeting") {
        return buildGreetingResult(ctx, "异常降级寒暄匹配");
      }
      const fallbackSummary = buildAttachmentFallbackSummary(existingPaths, inlinePreviews);
      const effectiveProfile =
        fallbackKind === "development" ? defaultProfile : ctx.heuristicProfile;
      return {
        action: "start_workflow",
        workflowKind: fallbackKind,
        repoHint: extractRepoHintFromText(cleanEffectivePrompt) ?? undefined,
        needsClarification: false,
        reason: "需求足够清晰，直接开工",
        questions: [],
        intentId: effectiveProfile.id,
        intentName: effectiveProfile.name,
        intentReason: "默认/关键词兜底归类",
        localPaths: existingPaths,
        attachmentSummaryMarkdown: fallbackSummary,
        enrichedPrompt: buildEnrichedPrompt(cleanEffectivePrompt, fallbackSummary),
      };
    }
  }

  /**
   * Unified single-call SA-先知 semantic router for BOUND-THREAD user messages:
   * Strictly ONE commander LLM turn performs ALL of:
   *   1. Multimodal attachment reading & OCR extraction (if the message carries images/PDFs/files);
   *   2. Semantic action routing (`start_dev` / `status` / `cancel` / `resolve_arbitration` /
   *      `answer_clarification` / `supply_repo_setup` / `rework_task` / `contextual_qa`);
   *   3. Structured slot extraction (`stage`, `repoHint`, `clarificationUseDefaults`, `arbitrationOutcome`);
   *   4. Direct `qaAnswer` generation when `action === "contextual_qa"` (eliminating a second LLM call!).
   */
  async analyzeBoundThreadMessage(
    params: AnalyzeBoundThreadParams,
  ): Promise<UnifiedBoundThreadResult> {
    const existingPaths = (params.localPaths ?? []).filter((p) => Boolean(p && fs.existsSync(p)));
    const cleanRawText = params.rawText.trim();
    const { fileEntries, inlinePreviews } = buildAttachmentListing(existingPaths);
    const isDevPhase =
      params.run.status.startsWith("研发") || params.run.phase.startsWith("dev_");
    const ctx: BoundThreadContext = {
      params,
      existingPaths,
      hasAttachments: existingPaths.length > 0,
      cleanRawText,
      fileEntries,
      inlinePreviews,
      defaultStage: params.reworkStage ?? (isDevPhase ? "development" : "research"),
      hasPublishedDoc: Boolean(params.run.research_doc_url || params.run.spec_doc_url),
      defaultDocType:
        params.run.spec_doc_url && isDevPhase
          ? "spec"
          : params.run.research_doc_url
            ? "research"
            : "spec",
    };

    const buildFallback = (attachmentSummaryMarkdown: string): UnifiedBoundThreadResult =>
      mapFallbackBoundRoute({
        rawText: cleanRawText,
        enrichedText: buildEnrichedPrompt(cleanRawText, attachmentSummaryMarkdown),
        localPaths: existingPaths,
        attachmentSummaryMarkdown,
        run: params.run,
        pendingArbitrationId: params.pendingArbitration?.id,
        pendingClarificationId: params.pendingClarification?.id,
        hasPendingDevSetup: params.hasPendingDevSetup,
        awaitingReworkInput: params.awaitingReworkInput,
        reworkStage: params.reworkStage,
      });

    if (!this.agents) {
      return buildFallback(inlinePreviews.join("\n\n"));
    }

    const { systemPrompt, userContent } = buildBoundThreadPrompts(ctx);
    try {
      const rawOutput = await this.runTimedCommander({
        label: params.label ?? `bound-route:${params.run.run_id}`,
        runId: params.run.run_id,
        systemPrompt,
        userContent,
        workspaceDir: params.workspaceDir,
        existingPaths,
        timeoutMs: params.timeoutMs ?? (ctx.hasAttachments ? 120_000 : 75_000),
        timeoutReason: "bound-thread routing timeout",
      });

      const { parsed, attachmentSummaryMarkdown } = parseUnifiedIntakeOutput(
        rawOutput,
        ctx.hasAttachments,
      );
      const finalAttachmentSummary =
        attachmentSummaryMarkdown ||
        (ctx.hasAttachments && inlinePreviews.length > 0 ? inlinePreviews.join("\n\n") : "");
      const enrichedText = buildEnrichedPrompt(cleanRawText, finalAttachmentSummary);

      if (parsed) {
        const result = buildBoundThreadResultFromParsed(
          ctx,
          parsed,
          finalAttachmentSummary,
          enrichedText,
        );
        if (result) return result;
      }

      return buildFallback(finalAttachmentSummary);
    } catch (err) {
      console.warn(
        `[IntentClarifier] analyzeBoundThreadMessage fallback (${params.run.run_id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return buildFallback(buildAttachmentFallbackSummary(existingPaths, inlinePreviews));
    }
  }

  /**
   * Backward-compatible wrapper delegating to `analyzeNewRequest` with a fixed workflow kind.
   */
  async assess(params: {
    prompt: string;
    kind: WorkflowKind;
    workspaceDir: string;
    currentRound?: number;
    intentCatalog?: IntentCatalog;
  }): Promise<ClarificationAssessment> {
    const res = await this.analyzeNewRequest({
      rawText: params.prompt,
      effectivePrompt: params.prompt,
      workspaceDir: params.workspaceDir,
      label: `clarify:${params.kind}`,
      currentRound: params.currentRound,
      intentCatalog: params.intentCatalog,
      fixedWorkflowKind: params.kind,
    });
    return {
      needsClarification: res.needsClarification,
      reason: res.reason,
      questions: res.questions,
      title: res.title,
      intentId: res.intentId,
      intentName: res.intentName,
      intentReason: res.intentReason,
    };
  }

  formatClarificationMessage(
    runId: string,
    round: number,
    questions: ClarificationQuestion[],
  ): string {
    return [
      `🧭 **开工前快速澄清（${runId} · 第 ${round}/2 轮）**`,
      "为避免方向返工，以下高影响边界请确认（每项均已附推荐默认值）：",
      "",
      ...questions.map(
        (q, i) => `${i + 1}. **${q.question}**\n   - 推荐默认：${q.recommendedDefault}`,
      ),
      "",
      "💡 您可以直接回复具体偏好，或回复 **「按默认开始」** 立即按推荐默认值开工。",
    ].join("\n");
  }
}
