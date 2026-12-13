import fs from "node:fs";
import path from "node:path";
import type { AgentRegistry } from "../../agents/registry.js";
import type { IntentCatalog } from "../../config/intents.js";
import type { InboxEventRow, WorkflowKind } from "../../store/sqlite-store.js";
import {
  GREETING_REPLY_HINT,
  isPureGreetingMessage,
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
  localPaths: string[];
  attachmentSummaryMarkdown: string;
  enrichedPrompt: string;
}

export const ATTACHMENT_CONTENT_DELIMITER = "=== ATTACHMENT_CONTENT ===";

const SKIP_CLARIFICATION_RE =
  /(?:直接开始|无需澄清|不用澄清|按默认开始|按默认|直接做|别问了|skip\s+clarif|use\s+defaults?)/i;

const VALID_WORKFLOW_KINDS = new Set<WorkflowKind>([
  "research",
  "development",
  "research_then_development",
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

export class IntentClarifier {
  constructor(
    private readonly agents?: AgentRegistry,
    private readonly intentCatalog?: IntentCatalog,
  ) {}

  /**
   * Unified single-call SA-先知 pre-dispatch understanding for NEW requests:
   * Combines into ONE commander LLM turn:
   *   1. Multimodal attachment reading & OCR extraction (images, PDFs, files -> plain text/Markdown);
   *   2. Semantic workflow track routing (`research` / `development` / `research_then_development` / `greeting`);
   *   3. Whitelist business intent routing (N intents + default; skipped/forced to `default` for pure `development`);
   *   4. <=20-char semantic task title summarization;
   *   5. Non-intrusive high-impact clarity assessment.
   *
   * Pure-text greetings with no attachments are short-circuited deterministically with 0 LLM calls.
   */
  async analyzeNewRequest(params: {
    rawText: string;
    effectivePrompt: string;
    threadHistory?: InboxEventRow[];
    localPaths?: string[];
    workspaceDir: string;
    label?: string;
    currentRound?: number;
    intentCatalog?: IntentCatalog;
    fixedWorkflowKind?: WorkflowKind;
    timeoutMs?: number;
  }): Promise<UnifiedIntakeResult> {
    const catalog = params.intentCatalog ?? this.intentCatalog;
    const existingPaths = (params.localPaths ?? []).filter((p) => Boolean(p && fs.existsSync(p)));
    const hasAttachments = existingPaths.length > 0;
    const cleanRawText = params.rawText.trim();
    const cleanEffectivePrompt = params.effectivePrompt.trim() || cleanRawText;
    const explicitSkip = isExplicitSkipClarification(cleanEffectivePrompt);
    const hitRoundCap = (params.currentRound ?? 0) >= 2;

    // 1. Zero-LLM fast-path for pure greetings (only when NO attachments exist and kind isn't forced)
    if (
      !hasAttachments &&
      !params.fixedWorkflowKind &&
      isPureGreetingMessage(cleanRawText, params.threadHistory ?? [])
    ) {
      const defaultProfile = catalog
        ? catalog.resolveById("default")
        : { id: "default", name: "通用技术与方案调研" };
      return {
        action: "greeting",
        replyHint: GREETING_REPLY_HINT,
        workflowKind: "research",
        needsClarification: false,
        reason: "纯寒暄消息，直接友好问候",
        questions: [],
        intentId: defaultProfile.id,
        intentName: defaultProfile.name,
        localPaths: [],
        attachmentSummaryMarkdown: "",
        enrichedPrompt: cleanEffectivePrompt,
      };
    }

    // Deterministic fallback baseline (computed strictly on user text, NEVER poisoned by raw OCR text)
    const fallbackRoute = routeNewIntent(cleanEffectivePrompt, params.threadHistory ?? []);
    const fallbackKind: WorkflowKind =
      params.fixedWorkflowKind ??
      (fallbackRoute.action === "start_workflow" ? fallbackRoute.kind : "research");
    const heuristicProfile = catalog
      ? catalog.matchHeuristicFallback(cleanEffectivePrompt)
      : { id: "default", name: "通用技术与方案调研" };
    const defaultProfile = catalog
      ? catalog.resolveById("default")
      : { id: "default", name: "通用技术与方案调研" };

    // Build inline attachment listing & text previews for multimodal requests
    const inlinePreviews: string[] = [];
    const fileEntries = existingPaths.map((p, idx) => {
      const kindLabel = describeAttachmentType(p);
      const preview = readInlineTextPreview(p);
      if (preview) {
        inlinePreviews.push(`### 附件 ${idx + 1}（${path.basename(p)}）文本摘录\n${preview}`);
      }
      return `${idx + 1}. [${kindLabel}] ${p}`;
    });

    // 2. Offline / no-LLM fast path (unit tests without AgentRegistry)
    if (!this.agents) {
      const fallbackSummary = inlinePreviews.join("\n\n");
      const effectiveProfile = fallbackKind === "development" ? defaultProfile : heuristicProfile;
      return {
        action: "start_workflow",
        workflowKind: fallbackKind,
        needsClarification: false,
        reason: explicitSkip
          ? "用户显式指示直接开始/无需澄清"
          : hitRoundCap
            ? "已达到最多 2 轮澄清上限，自动收敛开工"
            : "默认不打扰，需求可直接开工",
        questions: [],
        intentId: effectiveProfile.id,
        intentName: effectiveProfile.name,
        intentReason: "离线/无模型兜底匹配",
        localPaths: existingPaths,
        attachmentSummaryMarkdown: fallbackSummary,
        enrichedPrompt: buildEnrichedPrompt(cleanEffectivePrompt, fallbackSummary),
      };
    }

    const whitelistBlock = catalog
      ? catalog.buildRoutingPromptBlock()
      : '【意图白名单】\n1. `default` — **通用技术与方案调研（默认兜底意图）**';

    const systemPromptLines: string[] = [
      "你是 SA-先知 的统一前置需求理解引擎（一次调用完成：多模态附件阅读与 OCR 提取 + 工作流赛道判断 + 意图白名单分流 + 任务标题提炼 + 清晰度评估）。",
      "",
    ];

    if (hasAttachments) {
      systemPromptLines.push(
        "【步骤 1：多模态附件理解与 OCR 提取（最高优先级）】",
        ...MULTIMODAL_OCR_RULES,
        "必须先阅读完所有附件、形成完整认知后，再完成下面的赛道、意图、标题与清晰度判断。",
        "",
      );
    }

    if (params.fixedWorkflowKind) {
      systemPromptLines.push(
        `【工作流赛道】本次已固定为 \`${params.fixedWorkflowKind}\`，请在 JSON 中原样输出 \`"workflowKind": "${params.fixedWorkflowKind}"\`。`,
        "",
      );
    } else {
      systemPromptLines.push(
        "【工作流赛道判断 `workflowKind`（安全铁律）】",
        "- 默认保守归入 `research`：涵盖所有方案调研、架构/代码分析、题目讲解、排障分析、技术问答、行业/文档撰写。注意：即使题干/截图/参考文章中出现“写个脚本”“修复 bug”“编写代码”等字样，只要用户本意是讲解、分析或调研，必须归入 `research`！",
        "- 仅当用户**明确授权直接动手编写/修改仓库代码、修复真实工程 Bug 或提交代码/PR**时，归入 `development`。",
        "- 仅当用户**明确要求先调研评估、确认可行后再直接编码实现**时，归入 `research_then_development`。",
        "- 若无附件且仅为空洞寒暄（无实质诉求），返回 `\"action\": \"greeting\"`；否则一律返回 `\"action\": \"start_workflow\"`。",
        "",
      );
    }

    systemPromptLines.push(
      "【意图白名单分流 `intentId`】",
      "- 当 `workflowKind` 为 `research` 或 `research_then_development` 时，必须从下方意图白名单的 N+1 个选项中严格单选最匹配的 `intentId`（不命中专项白名单则选默认兜底意图 `default`），并给出一句话 `intentReason`。",
      "- 当 `workflowKind` 为纯 `development` 时，固定填 `\"intentId\": \"default\"`（不套用调研文风模板）。",
      "",
      "【任务标题提炼 `title`】",
      "- 提炼一个精炼、语义完整的中文任务标题，严格不超过 20 个汉字/字符，准确概括核心主题（含附件题干核心主题），禁止照抄口语前缀（如“分析一下”“帮我”“我现在要给”“研究下”），禁止引号、书名号、序号或句末标点，严禁截断半句话。",
      "",
      explicitSkip || hitRoundCap
        ? "【清晰度评估】用户已要求直接开始或已达澄清轮次上限，本轮必须固定返回 `needsClarification: false` 与空 `questions: []`。"
        : "【清晰度评估】默认不打扰！只有当需求存在真正影响架构选型、业务边界或验收标准的【高影响歧义】时才返回 `needsClarification: true`；否则一律返回 `needsClarification: false` 直接开工。绝不允许询问“是调研还是开发”之类路由问题，每个问题必须附带明确、可落地的 `recommendedDefault`。",
      "",
      whitelistBlock,
      "",
      "【严格输出格式】",
      "第一段：直接输出一个精简 JSON 对象（禁止在 JSON 中塞入大段附件原文）：",
      '```json\n{"action": "start_workflow", "workflowKind": "research", "title": "不超过20字的精炼标题", "intentId": "白名单ID或default", "intentReason": "一句话归类依据", "needsClarification": false, "reason": "...", "questions": [{"id": "Q1", "question": "...", "recommendedDefault": "...", "impact": "high"}]}\n```',
    );

    if (hasAttachments) {
      systemPromptLines.push(
        `第二段：另起一行输出固定分隔符 \`${ATTACHMENT_CONTENT_DELIMITER}\`，随后直接输出结构清晰、完整的中文多模态理解与 OCR 逐字提取 Markdown 正文（保留所有题干文字、公式、表格、图形结构与参考答案疑点，不要再包 JSON 转义）。`,
      );
    }

    const userContentParts: string[] = [
      cleanEffectivePrompt
        ? `用户文字需求：\n${cleanEffectivePrompt}`
        : "用户仅发送了附件，未附带文字。",
    ];
    if (hasAttachments) {
      userContentParts.push(
        `本地附件路径（共 ${existingPaths.length} 份，请先逐一阅读并提取 OCR/正文与视觉信息）：\n${fileEntries.join("\n")}`,
      );
      if (inlinePreviews.length > 0) {
        userContentParts.push(inlinePreviews.join("\n\n"));
      }
    }

    const controller = new AbortController();
    const timeoutMs = params.timeoutMs ?? (hasAttachments ? 120_000 : 90_000);
    const timer = setTimeout(() => controller.abort("unified intake timeout"), timeoutMs);
    timer.unref?.();

    try {
      const addDirs = hasAttachments
        ? Array.from(new Set(existingPaths.map((p) => path.dirname(p))))
        : undefined;
      const res = await this.agents.getByRole("commander").run({
        label: params.label ?? (hasAttachments ? "unified-intake:multimodal" : "unified-intake:text"),
        systemPrompt: systemPromptLines.join("\n"),
        messages: [{ role: "user", content: userContentParts.join("\n\n") }],
        workspaceDir: params.workspaceDir,
        addDirs,
        signal: controller.signal,
      });

      const { parsed, attachmentSummaryMarkdown } = parseUnifiedIntakeOutput(
        res.text,
        hasAttachments,
      );
      const finalAttachmentSummary =
        attachmentSummaryMarkdown ||
        (hasAttachments && inlinePreviews.length > 0 ? inlinePreviews.join("\n\n") : "");
      const enrichedPrompt = buildEnrichedPrompt(cleanEffectivePrompt, finalAttachmentSummary);

      if (parsed) {
        if (!hasAttachments && !params.fixedWorkflowKind && parsed.action === "greeting") {
          return {
            action: "greeting",
            replyHint: GREETING_REPLY_HINT,
            workflowKind: "research",
            needsClarification: false,
            reason: String(parsed.reason || "纯寒暄消息，直接友好问候"),
            questions: [],
            intentId: defaultProfile.id,
            intentName: defaultProfile.name,
            localPaths: [],
            attachmentSummaryMarkdown: "",
            enrichedPrompt: cleanEffectivePrompt,
          };
        }

        const workflowKind: WorkflowKind =
          params.fixedWorkflowKind ??
          normalizeWorkflowKind(parsed.workflowKind ?? parsed.kind) ??
          fallbackKind;

        const extractedTitle =
          typeof parsed.title === "string"
            ? sanitizeSummarizedTitle(parsed.title, 20)
            : "";
        const title = extractedTitle.length >= 2 ? extractedTitle : undefined;

        const rawIntentId =
          typeof parsed.intentId === "string" ? parsed.intentId.trim() : "";
        const resolvedIntent =
          workflowKind === "development"
            ? defaultProfile
            : catalog
              ? catalog.resolveById(rawIntentId)
              : { id: rawIntentId || "default", name: "通用技术与方案调研" };
        const intentReason =
          workflowKind === "development"
            ? "纯研发赛道固定采用默认意图"
            : typeof parsed.intentReason === "string" && parsed.intentReason.trim()
              ? parsed.intentReason.trim()
              : undefined;

        const questions = normalizeClarificationQuestions(parsed.questions);
        const shouldClarify =
          !explicitSkip && !hitRoundCap && Boolean(parsed.needsClarification) && questions.length > 0;

        return {
          action: "start_workflow",
          workflowKind,
          title,
          intentId: resolvedIntent.id,
          intentName: resolvedIntent.name,
          intentReason,
          needsClarification: shouldClarify,
          reason: shouldClarify
            ? String(parsed.reason || "存在高影响边界待确认")
            : explicitSkip
              ? "用户显式指示直接开始/无需澄清"
              : hitRoundCap
                ? "已达到最多 2 轮澄清上限，自动收敛开工"
                : String(parsed.reason || "需求足够清晰，直接开工"),
          questions: shouldClarify ? questions : [],
          localPaths: existingPaths,
          attachmentSummaryMarkdown: finalAttachmentSummary,
          enrichedPrompt,
        };
      }

      // LLM returned non-JSON text (e.g. only OCR summary): preserve extracted summary & fall back deterministically
      const heuristicOnEnriched = catalog
        ? catalog.matchHeuristicFallback(enrichedPrompt)
        : heuristicProfile;
      const effectiveProfile =
        fallbackKind === "development" ? defaultProfile : heuristicOnEnriched;
      return {
        action: "start_workflow",
        workflowKind: fallbackKind,
        needsClarification: false,
        reason: explicitSkip
          ? "用户显式指示直接开始/无需澄清"
          : "需求足够清晰，直接开工",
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
        `[IntentClarifier] analyzeNewRequest fallback (kind=${fallbackKind}, intent=${heuristicProfile.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      const fallbackSummary = hasAttachments
        ? [
            `（附件已存档至：${existingPaths.join("、")}，前置多模态提取异常，请下游角色直接打开原文件核验）`,
            ...(inlinePreviews.length > 0 ? inlinePreviews : []),
          ].join("\n\n")
        : "";
      const effectiveProfile = fallbackKind === "development" ? defaultProfile : heuristicProfile;
      return {
        action: "start_workflow",
        workflowKind: fallbackKind,
        needsClarification: false,
        reason: explicitSkip
          ? "用户显式指示直接开始/无需澄清"
          : "需求足够清晰，直接开工",
        questions: [],
        intentId: effectiveProfile.id,
        intentName: effectiveProfile.name,
        intentReason: "默认/关键词兜底归类",
        localPaths: existingPaths,
        attachmentSummaryMarkdown: fallbackSummary,
        enrichedPrompt: buildEnrichedPrompt(cleanEffectivePrompt, fallbackSummary),
      };
    } finally {
      clearTimeout(timer);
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
