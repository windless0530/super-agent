import type { AgentRegistry } from "../../agents/registry.js";
import type { IntentCatalog } from "../../config/intents.js";
import type { WorkflowKind } from "../../store/sqlite-store.js";
import { sanitizeSummarizedTitle } from "./intent-router.js";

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

const SKIP_CLARIFICATION_RE =
  /(?:直接开始|无需澄清|不用澄清|按默认开始|按默认|直接做|别问了|skip\s+clarif|use\s+defaults?)/i;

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

export class IntentClarifier {
  constructor(
    private readonly agents?: AgentRegistry,
    private readonly intentCatalog?: IntentCatalog,
  ) {}

  /**
   * Unified SA-先知 pre-dispatch understanding (runs AFTER inbound image Vision/OCR):
   * 1. Classifies the enriched request strictly into one of N whitelisted intents or the N+1 default intent;
   * 2. Summarizes a complete, <=20-char Chinese task title;
   * 3. Performs non-intrusive clarity assessment (defaults to NOT interrupting; honors explicit skip phrases).
   */
  async assess(params: {
    prompt: string;
    kind: WorkflowKind;
    workspaceDir: string;
    currentRound?: number;
    intentCatalog?: IntentCatalog;
  }): Promise<ClarificationAssessment> {
    const catalog = params.intentCatalog ?? this.intentCatalog;
    const explicitSkip = isExplicitSkipClarification(params.prompt);
    const hitRoundCap = (params.currentRound ?? 0) >= 2;
    const heuristicProfile = catalog
      ? catalog.matchHeuristicFallback(params.prompt)
      : { id: "default", name: "通用技术与方案调研" };

    // Fast path when no LLM agent registry is attached (e.g. unit tests)
    if (!this.agents) {
      return {
        needsClarification: false,
        reason: explicitSkip
          ? "用户显式指示直接开始/无需澄清"
          : hitRoundCap
            ? "已达到最多 2 轮澄清上限，自动收敛开工"
            : "默认不打扰，需求可直接开工",
        questions: [],
        intentId: heuristicProfile.id,
        intentName: heuristicProfile.name,
        intentReason: "离线/无模型兜底匹配",
      };
    }

    const whitelistBlock = catalog
      ? catalog.buildRoutingPromptBlock()
      : '【意图白名单】\n1. `default` — **通用技术与方案调研（默认兜底意图）**';

    try {
      const res = await this.agents.getByRole("commander").run({
        label: `clarify:${params.kind}`,
        systemPrompt: [
          "你是 SA-先知 的前置需求理解、意图分流与清晰度评估器（非强制澄清）。",
          "你必须基于用户完整需求（含已提取的附图 OCR 与图像理解信息）同时完成三件事：",
          "1. **意图识别与白名单分流**：仔细分析核心诉求，必须从下方意图白名单的 N+1 个选项中严格单选最匹配的 `intentId`（不命中专项白名单则选默认兜底意图 `default`），并给出一句话 `intentReason`。",
          "2. **提炼任务标题 `title`**：提炼一个精炼、语义完整的中文任务标题，严格不超过 20 个汉字/字符，准确概括核心主题（含图中题干主题），禁止照抄用户原话前缀（如“分析一下”“我现在要给”“研究下”），禁止引号、书名号或句末标点，严禁截断半句话。",
          explicitSkip || hitRoundCap
            ? "3. **清晰度评估**：用户已要求直接开始或已达澄清轮次上限，本轮必须固定返回 `needsClarification: false` 与空 `questions: []`。"
            : "3. **清晰度评估**：默认不打扰！只有当需求存在真正影响架构选型、业务边界或验收标准的【高影响歧义】时才返回 `needsClarification: true`；否则一律返回 `needsClarification: false` 直接开工。绝不允许询问“是调研还是开发”之类路由问题，每个问题必须附带明确、可落地的 `recommendedDefault`。",
          "",
          whitelistBlock,
          "",
          '只输出 JSON：{"title": "不超过20字的精炼标题", "intentId": "白名单ID或default", "intentReason": "一句话归类依据", "needsClarification": false, "reason": "...", "questions": [{"id": "Q1", "question": "...", "recommendedDefault": "...", "impact": "high"}]}',
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: `工作流类型：${params.kind}\n完整需求内容：\n${params.prompt}`,
          },
        ],
        workspaceDir: params.workspaceDir,
      });

      const match = res.text.match(/\{[\s\S]*\}/);
      if (match) {
        const parsedRaw: unknown = JSON.parse(match[0]);
        const parsed =
          parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
            ? (parsedRaw as Record<string, unknown>)
            : {};
        const extractedTitle =
          typeof parsed.title === "string"
            ? sanitizeSummarizedTitle(parsed.title, 20)
            : "";
        const title = extractedTitle.length >= 2 ? extractedTitle : undefined;

        const rawIntentId =
          typeof parsed.intentId === "string" ? parsed.intentId.trim() : "";
        const resolvedIntent = catalog
          ? catalog.resolveById(rawIntentId)
          : { id: rawIntentId || "default", name: "通用技术与方案调研" };
        const intentReason =
          typeof parsed.intentReason === "string" && parsed.intentReason.trim()
            ? parsed.intentReason.trim()
            : undefined;

        const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : [];
        const questions: ClarificationQuestion[] = rawQuestions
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

        if (!explicitSkip && !hitRoundCap && parsed.needsClarification && questions.length > 0) {
          return {
            needsClarification: true,
            reason: String(parsed.reason || "存在高影响边界待确认"),
            questions,
            title,
            intentId: resolvedIntent.id,
            intentName: resolvedIntent.name,
            intentReason,
          };
        }

        return {
          needsClarification: false,
          reason: explicitSkip
            ? "用户显式指示直接开始/无需澄清"
            : hitRoundCap
              ? "已达到最多 2 轮澄清上限，自动收敛开工"
              : String(parsed.reason || "需求足够清晰，直接开工"),
          questions: [],
          title,
          intentId: resolvedIntent.id,
          intentName: resolvedIntent.name,
          intentReason,
        };
      }
    } catch (err) {
      console.warn(
        `[IntentClarifier] assess fallback to heuristic intent=${heuristicProfile.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      needsClarification: false,
      reason: explicitSkip
        ? "用户显式指示直接开始/无需澄清"
        : "需求足够清晰，直接开工",
      questions: [],
      intentId: heuristicProfile.id,
      intentName: heuristicProfile.name,
      intentReason: "默认/关键词兜底归类",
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
