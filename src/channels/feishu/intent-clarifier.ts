import type { AgentRegistry } from "../../agents/registry.js";
import type { WorkflowKind } from "../../store/sqlite-store.js";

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
}): string {
  const lines: string[] = [
    "<intent-contract>",
    `  <workflow_kind>${params.kind}</workflow_kind>`,
    `  <original_goal>${params.prompt.trim()}</original_goal>`,
  ];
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
  constructor(private readonly agents?: AgentRegistry) {}

  /**
   * Non-intrusive clarity assessment:
   * - Defaults to NOT interrupting (clear -> start immediately).
   * - Honors explicit skip phrases immediately.
   * - Only asks when genuine high-impact architecture/boundary/acceptance ambiguity exists (<= 3 questions, each with a recommended default).
   */
  async assess(params: {
    prompt: string;
    kind: WorkflowKind;
    workspaceDir: string;
    currentRound?: number;
  }): Promise<ClarificationAssessment> {
    if (isExplicitSkipClarification(params.prompt)) {
      return {
        needsClarification: false,
        reason: "用户显式指示直接开始/无需澄清",
        questions: [],
      };
    }

    if ((params.currentRound ?? 0) >= 2) {
      return {
        needsClarification: false,
        reason: "已达到最多 2 轮澄清上限，自动收敛开工",
        questions: [],
      };
    }

    // Fast heuristic: detailed prompts (> 80 chars) or prompts with clear scope don't bother LLM unless needed
    if (!this.agents) {
      return {
        needsClarification: false,
        reason: "默认不打扰，需求可直接开工",
        questions: [],
      };
    }

    try {
      const res = await this.agents.getByRole("commander").run({
        label: `clarify:${params.kind}`,
        systemPrompt: [
          "你是 SA-先知 的前置需求清晰度评估器（非强制澄清）。",
          "原则：默认不打扰！只有当需求存在真正影响架构选型、业务边界或验收标准的【高影响歧义】时才返回 needsClarification=true；否则一律返回 needsClarification=false 直接开工。",
          "绝不允许询问“是调研还是开发”之类路由问题。",
          "每个问题必须附带明确、可落地的 recommendedDefault。",
          '只输出 JSON：{"needsClarification": false, "reason": "...", "questions": [{"id": "Q1", "question": "...", "recommendedDefault": "...", "impact": "high"}]}',
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: `工作流类型：${params.kind}\n用户输入：\n${params.prompt}`,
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

        if (parsed.needsClarification && questions.length > 0) {
          return {
            needsClarification: true,
            reason: String(parsed.reason || "存在高影响边界待确认"),
            questions,
          };
        }
      }
    } catch {
      // Never block task startup if clarifier fails
    }

    return {
      needsClarification: false,
      reason: "需求足够清晰，直接开工",
      questions: [],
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
