import fs from "node:fs";
import path from "node:path";
import type { AgentRegistry } from "../agents/registry.js";
import type { ToolTraceEntry } from "../agents/types.js";
import {
  buildFeishuDocStyleGuidance,
  escapeXmlText,
  extractReadableDocExcerpt,
  isFeishuXmlDocument,
} from "../channels/feishu/feishu-doc-style.js";
import { formatTaskDocTitle } from "../channels/feishu/lark-cli-client.js";
import type { IntentCatalog } from "../config/intents.js";
import type { RuntimeConfig } from "../config/schema.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import type { SqliteStore } from "../store/sqlite-store.js";

export interface OpenQuestion {
  id: string;
  blocking: boolean;
  text: string;
}

export interface ResearchReviewVerdict {
  approved: boolean;
  summary: string;
  issues: string[];
  evidenceAuditPassed: boolean;
}

export interface ResearchCheckpoint {
  runId: string;
  round: number;
  maxRounds: number;
  draftMarkdown: string;
  plannerToolTrace: ToolTraceEntry[];
  /** Set right after planner succeeds for a round; cleared once reviewer completes that round. */
  pendingReviewRound?: number | null;
  pendingRoundToolTrace?: ToolTraceEntry[];
  reviewVerdicts: Array<{ round: number; verdict: ResearchReviewVerdict }>;
  openQuestions: OpenQuestion[];
  consensusReached: boolean;
  updatedAt: string;
}

export interface ResearchWorkflowResult {
  runId: string;
  finalMarkdown: string;
  roundsExecuted: number;
  consensusReached: boolean;
  openQuestions: OpenQuestion[];
  hasBlockingOpenQuestions: boolean;
  unresolvedDisagreement: boolean;
  plannerToolTrace: ToolTraceEntry[];
  checkpointPath: string;
}

export function extractOpenQuestions(markdown: string): OpenQuestion[] {
  const results: OpenQuestion[] = [];
  const seen = new Set<string>();
  const plain = markdown
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const regex = /\b(OPEN-\d{2,3})\b\s*[:：-]?\s*(\[BLOCKING\])?\s*(.+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(plain)) !== null) {
    const rawId = match[1];
    const rawText = match[3];
    if (!rawId || !rawText) continue;
    const id = rawId.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const rawLine = rawText.trim();
    const blocking =
      Boolean(match[2]) || /\[BLOCKING\]/i.test(rawLine) || /阻塞/.test(rawLine);
    results.push({
      id,
      blocking,
      text: rawLine.replace(/\[BLOCKING\]/gi, "").trim(),
    });
  }
  return results;
}

export function parseReviewVerdict(rawText: string): ResearchReviewVerdict {
  const jsonMatch = rawText.match(/```json\s*([\s\S]*?)```/i) || rawText.match(/(\{[\s\S]*\})/);
  if (jsonMatch?.[1]) {
    try {
      const obj = JSON.parse(jsonMatch[1]);
      return {
        approved: Boolean(obj.approved),
        summary: String(obj.summary || rawText.slice(0, 400)),
        issues: Array.isArray(obj.issues) ? obj.issues.map(String) : [],
        evidenceAuditPassed:
          obj.evidenceAuditPassed !== undefined ? Boolean(obj.evidenceAuditPassed) : true,
      };
    } catch {
      // fall through
    }
  }
  const approved =
    /\bAPPROVED\b/i.test(rawText) &&
    !/\bREJECT(ED)?\b/i.test(rawText) &&
    !/不通过|驳回/.test(rawText);
  return {
    approved,
    summary: rawText.slice(0, 600),
    issues: approved ? [] : [rawText.slice(0, 400)],
    evidenceAuditPassed: !/零检索|无检索证据|ZERO_RETRIEVAL/i.test(rawText),
  };
}

export function formatToolTraceForAuditor(trace: ToolTraceEntry[]): string {
  if (trace.length === 0) {
    return "[AUDIT_ALERT: ZERO_RETRIEVAL_EVIDENCE — Planner executed 0 tool/retrieval calls in this round.]";
  }
  return trace
    .map(
      (t, i) =>
        `${i + 1}. tool=${t.tool} error=${Boolean(t.isError)} input=${JSON.stringify(t.input ?? {}).slice(0, 200)} output=${(t.outputPreview ?? "").slice(0, 240)}`,
    )
    .join("\n");
}

export interface ResearchRunParams {
  runId: string;
  projectName?: string;
  prompt: string;
  intentContract?: string | null;
  intentId?: string | null;
  inboundAttachmentPaths?: string[];
  inboundImagePaths?: string[];
  workspaceDir: string;
  humanRevisionInstruction?: string;
  onProgress?: (msg: string) => Promise<void> | void;
  onRoleMessage?: (
    role: "planner" | "plan_reviewer",
    msg: string,
  ) => Promise<void> | void;
}

interface ResearchRunContext {
  params: ResearchRunParams;
  maxRounds: number;
  requireEvidence: boolean;
  researchDir: string;
  checkpointPath: string;
  docSkillsBlock: string;
  matchedIntent?: { id: string; name: string };
  intentStyleBlock: string;
  inboundAttachments: string[];
  startRound: number;
}

function appendDisagreementNotice(
  finalMarkdown: string,
  lastVerdict?: ResearchReviewVerdict,
): string {
  if (isFeishuXmlDocument(finalMarkdown)) {
    if (finalMarkdown.includes("未决分歧（满 3 轮未达成一致")) return finalMarkdown;
    const xmlDisagreement = [
      "",
      "<hr/>",
      '<h1 seq="auto">未决分歧（满 3 轮未达成一致，待人工拍板）</h1>',
      '<callout emoji="⚖️" background-color="light-orange" border-color="orange">',
      `  <p><b>SA-方案-圣裁最终意见</b>：${escapeXmlText(lastVerdict?.summary || "仍有未解决分歧")}</p>`,
      ...(lastVerdict?.issues && lastVerdict.issues.length > 0
        ? [
            "  <ul>",
            ...lastVerdict.issues.map((iss) => `    <li>${escapeXmlText(iss)}</li>`),
            "  </ul>",
          ]
        : []),
      "  <p><b>决策建议</b>：请在飞书主串、看板或文档评论中指示采纳当前方案或给出修订方向。</p>",
      "</callout>",
    ].join("\n");
    return finalMarkdown + xmlDisagreement;
  }

  if (finalMarkdown.includes("## 未决分歧")) return finalMarkdown;
  const disagreementSection = [
    "",
    "---",
    "## 未决分歧（满 3 轮未达成一致，待人工拍板）",
    "",
    `- **SA-方案-圣裁最终意见**：${lastVerdict?.summary || "仍有未解决分歧"}`,
    ...(lastVerdict?.issues ?? []).map((iss) => `  - ${iss}`),
    "- **决策建议**：请在飞书主串、看板或文档评论中指示采纳当前方案或给出修订方向。",
    "",
  ].join("\n");
  return finalMarkdown + disagreementSection;
}

export class ResearchWorkflow {
  private readonly config: RuntimeConfig;
  private readonly store: SqliteStore;
  private readonly agents: AgentRegistry;
  private readonly skillCatalog?: HostSkillCatalog;
  private readonly options: {
    maxRounds?: number;
    requireRetrievalEvidence?: boolean;
    intentCatalog?: IntentCatalog;
  };

  constructor(
    config: RuntimeConfig,
    store: SqliteStore,
    agents: AgentRegistry,
    skillCatalog?: HostSkillCatalog,
    options: {
      maxRounds?: number;
      requireRetrievalEvidence?: boolean;
      intentCatalog?: IntentCatalog;
    } = {},
  ) {
    this.config = config;
    this.store = store;
    this.agents = agents;
    this.skillCatalog = skillCatalog;
    this.options = options;
  }

  async run(params: ResearchRunParams): Promise<ResearchWorkflowResult> {
    const maxRounds = this.options.maxRounds ?? 3;
    const wsRoot = params.workspaceDir || this.config.server.workspace_root;
    const researchDir = path.join(wsRoot, "research");
    fs.mkdirSync(researchDir, { recursive: true });
    const checkpointPath = path.join(researchDir, "research-state.json");

    let checkpoint: ResearchCheckpoint = this.loadCheckpoint(checkpointPath) ?? {
      runId: params.runId,
      round: 0,
      maxRounds,
      draftMarkdown: "",
      plannerToolTrace: [],
      reviewVerdicts: [],
      openQuestions: [],
      consensusReached: false,
      updatedAt: new Date().toISOString(),
    };

    // If continuing with human revision instructions, allow up to maxRounds new rounds from current draft
    const startRound = params.humanRevisionInstruction
      ? 1
      : checkpoint.pendingReviewRound && checkpoint.draftMarkdown
        ? Math.min(maxRounds, checkpoint.pendingReviewRound)
        : Math.min(maxRounds, checkpoint.round + 1);
    if (params.humanRevisionInstruction) {
      checkpoint.consensusReached = false;
      checkpoint.pendingReviewRound = null;
      checkpoint.pendingRoundToolTrace = undefined;
    }

    const ctx: ResearchRunContext = {
      params,
      maxRounds,
      requireEvidence: this.options.requireRetrievalEvidence ?? true,
      researchDir,
      checkpointPath,
      docSkillsBlock: this.skillCatalog?.buildDefaultDocSkillsPrompt() ?? "",
      matchedIntent: this.options.intentCatalog?.resolveById(params.intentId),
      intentStyleBlock: this.options.intentCatalog
        ? this.options.intentCatalog.buildDocStylePromptForIntent(params.intentId)
        : "",
      inboundAttachments: Array.from(
        new Set([...(params.inboundAttachmentPaths ?? []), ...(params.inboundImagePaths ?? [])]),
      ).filter((p) => Boolean(p && p.trim())),
      startRound,
    };

    let lastFeedback = params.humanRevisionInstruction
      ? `【人类修订指令】\n${params.humanRevisionInstruction}`
      : checkpoint.reviewVerdicts[checkpoint.reviewVerdicts.length - 1]?.verdict.summary ?? "";
    let roundsExecuted = checkpoint.round;

    for (let round = startRound; round <= maxRounds; round += 1) {
      roundsExecuted = round;
      this.store.updateWorkflowRun(params.runId, {
        status: "调研中",
        phase: `research_round_${round}`,
        current_round: round,
      });

      const roundDraft = await this.executeOrResumePlannerRound(ctx, checkpoint, round, lastFeedback);
      checkpoint = roundDraft.checkpoint;

      const verdict = await this.runReviewerRound(
        ctx,
        round,
        roundDraft.draft,
        roundDraft.roundToolTrace,
      );

      checkpoint = {
        runId: params.runId,
        round,
        maxRounds,
        draftMarkdown: roundDraft.draft,
        plannerToolTrace: [...checkpoint.plannerToolTrace, ...roundDraft.roundToolTrace],
        pendingReviewRound: null,
        pendingRoundToolTrace: undefined,
        reviewVerdicts: [...checkpoint.reviewVerdicts, { round, verdict }],
        openQuestions: extractOpenQuestions(roundDraft.draft),
        consensusReached: verdict.approved,
        updatedAt: new Date().toISOString(),
      };
      this.saveCheckpoint(checkpointPath, checkpoint);

      if (verdict.approved) {
        break;
      }

      lastFeedback = [
        `审裁结论：${verdict.summary}`,
        verdict.issues.length > 0 ? `需修复问题：\n- ${verdict.issues.join("\n- ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }

    const unresolvedDisagreement = !checkpoint.consensusReached;
    const finalMarkdown = unresolvedDisagreement
      ? appendDisagreementNotice(
          checkpoint.draftMarkdown,
          checkpoint.reviewVerdicts[checkpoint.reviewVerdicts.length - 1]?.verdict,
        )
      : checkpoint.draftMarkdown;

    fs.writeFileSync(path.join(researchDir, "final-plan.md"), finalMarkdown, "utf8");

    const openQuestions = extractOpenQuestions(finalMarkdown);
    this.store.updateWorkflowRun(params.runId, {
      open_questions_json: JSON.stringify(openQuestions),
      current_round: roundsExecuted,
    });

    return {
      runId: params.runId,
      finalMarkdown,
      roundsExecuted,
      consensusReached: checkpoint.consensusReached,
      openQuestions,
      hasBlockingOpenQuestions: openQuestions.some((q) => q.blocking),
      unresolvedDisagreement,
      plannerToolTrace: checkpoint.plannerToolTrace,
      checkpointPath,
    };
  }

  private async executeOrResumePlannerRound(
    ctx: ResearchRunContext,
    checkpoint: ResearchCheckpoint,
    round: number,
    lastFeedback: string,
  ): Promise<{
    draft: string;
    roundToolTrace: ToolTraceEntry[];
    checkpoint: ResearchCheckpoint;
  }> {
    const { params, maxRounds } = ctx;
    const resumingPendingReview =
      !params.humanRevisionInstruction &&
      checkpoint.pendingReviewRound === round &&
      Boolean(checkpoint.draftMarkdown?.trim());

    if (resumingPendingReview) {
      const draft = checkpoint.draftMarkdown.trim();
      const roundToolTrace = checkpoint.pendingRoundToolTrace ?? [];
      const resumeMsg = [
        `🔄 恢复第 ${round}/${maxRounds} 轮方案评审（${params.runId}）`,
        `- **任务编号**：\`${params.runId}\``,
        `- **复用草稿**：已复用本轮已完成的方案正文与 **${roundToolTrace.length}** 条检索轨迹，直接请圣裁重新评审。`,
      ].join("\n");
      await params.onRoleMessage?.("planner", resumeMsg);
      await params.onProgress?.(resumeMsg);
      return { draft, roundToolTrace, checkpoint };
    }

    const startMsg =
      round === ctx.startRound
        ? [
            `🧭 接单开始调研｜第 ${round}/${maxRounds} 轮（${params.runId}）`,
            `- **任务标题**：${params.projectName || "技术调研方案"}`,
            `- **任务编号**：\`${params.runId}\``,
            ...(ctx.matchedIntent
              ? [`- **命中意图**：\`${ctx.matchedIntent.name}\`（\`${ctx.matchedIntent.id}\`）`]
              : []),
            ...(ctx.inboundAttachments.length > 0
              ? [`- **附件输入**：已解析并存档 **${ctx.inboundAttachments.length}** 份原始附件（图片/PDF/文件）`]
              : []),
            `- **当前状态**：第 ${round}/${maxRounds} 轮深度调研与方案撰写中...`,
            "",
            "#### 任务目标",
            params.prompt.slice(0, 320),
            ...(params.humanRevisionInstruction
              ? ["", "#### 本次修订要求", params.humanRevisionInstruction.slice(0, 320)]
              : []),
          ].join("\n")
        : [
            `🔄 收到第 ${round - 1} 轮审裁意见｜启动第 ${round}/${maxRounds} 轮修订`,
            `- **任务编号**：\`${params.runId}\``,
            "",
            "#### 本轮重点整改项",
            lastFeedback.slice(0, 500),
          ].join("\n");
    await params.onRoleMessage?.("planner", startMsg);
    await params.onProgress?.(startMsg);

    const canonicalResearchDocTitle = formatTaskDocTitle(
      params.runId,
      "research",
      params.projectName || params.runId,
    );
    const plannerSystem = [
      "你是 SA-方案-导师（planner）。你负责深度调研并撰写高质量、可落地的技术方案文档。",
      "严格约束：",
      "1. 严禁零检索纯脑补：必须通过真实工具/文件/搜索检索收集硬证据并在方案中标注依据。",
      "2. 如有待决或阻塞问题，使用 `OPEN-01: [BLOCKING] ...` 或 `OPEN-02: ...` 格式列出，便于下游 Spec 消费。",
      "3. 输出直接可发布的飞书原生 Docx XML 文档，严格遵循以下视觉与排版规范（禁止文档前输出过程寒暄，禁止自行调用 `lark-cli docs +create` 另建重复文档）。",
      ...(ctx.intentStyleBlock ? ["", ctx.intentStyleBlock] : []),
      "",
      buildFeishuDocStyleGuidance("research", canonicalResearchDocTitle),
      ctx.docSkillsBlock ? `\n已预加载宿主机文档规范 Skill：\n${ctx.docSkillsBlock}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const plannerPromptParts = [
      `任务编号：${params.runId}`,
      ctx.matchedIntent ? `命中意图：${ctx.matchedIntent.name} (${ctx.matchedIntent.id})` : "",
      `用户目标：\n${params.prompt}`,
      ctx.inboundAttachments.length > 0
        ? `原始附件本地路径（图片/PDF/文档，可调用 view_file / 文件读取工具复核细节，必要时可在文档中配图引用）：\n${ctx.inboundAttachments.map((p, idx) => `${idx + 1}. ${p}`).join("\n")}`
        : "",
      params.intentContract ? `已确认意图契约：\n${params.intentContract}` : "",
      checkpoint.draftMarkdown ? `上一轮方案草稿：\n${checkpoint.draftMarkdown}` : "",
      lastFeedback ? `本轮需要落实的审阅/修订意见：\n${lastFeedback}` : "",
      "请完成本轮调研并输出更新后的完整技术方案文档。",
    ].filter(Boolean);

    const plannerRes = await this.agents.getByRole("planner").run({
      label: `research:${params.runId}:round-${round}`,
      runId: params.runId,
      stage: "research",
      systemPrompt: plannerSystem,
      messages: [{ role: "user", content: plannerPromptParts.join("\n\n") }],
      workspaceDir: params.workspaceDir,
    });

    const draft = plannerRes.text.trim();
    const roundToolTrace = plannerRes.toolTrace;
    fs.writeFileSync(path.join(ctx.researchDir, `round-${round}-plan.md`), draft, "utf8");

    // Persist mid-round checkpoint immediately so a reviewer timeout/restart never wastes planner work
    const nextCheckpoint: ResearchCheckpoint = {
      ...checkpoint,
      draftMarkdown: draft,
      pendingReviewRound: round,
      pendingRoundToolTrace: roundToolTrace,
      openQuestions: extractOpenQuestions(draft),
      updatedAt: new Date().toISOString(),
    };
    this.saveCheckpoint(ctx.checkpointPath, nextCheckpoint);

    const roundOpenQs = extractOpenQuestions(draft);
    const uniqueTools = Array.from(new Set(roundToolTrace.map((t) => t.tool)));
    const draftExcerpt = buildReadableExcerpt(draft, 12, 700);
    const submitMsg = [
      `📝 第 ${round}/${maxRounds} 轮方案已提交，请圣裁评审`,
      `- **任务编号**：\`${params.runId}\``,
      `- **检索证据**：执行 **${roundToolTrace.length}** 次工具调用${uniqueTools.length > 0 ? `（${uniqueTools.map((t) => `\`${t}\``).join("、")}）` : "（无）"}`,
      roundOpenQs.length > 0
        ? `- **待决问题**：${roundOpenQs.map((q) => `\`${q.id}\`${q.blocking ? " **[BLOCKING]**" : ""}`).join("、")}`
        : "- **待决问题**：无阻塞项",
      "",
      "#### 方案核心摘要",
      draftExcerpt || "_（详见完整方案正文）_",
    ].join("\n");
    await params.onRoleMessage?.("planner", submitMsg);
    await params.onProgress?.(submitMsg);

    return { draft, roundToolTrace, checkpoint: nextCheckpoint };
  }

  private async runReviewerRound(
    ctx: ResearchRunContext,
    round: number,
    draft: string,
    roundToolTrace: ToolTraceEntry[],
  ): Promise<ResearchReviewVerdict> {
    const { params, maxRounds } = ctx;
    const traceSummary = formatToolTraceForAuditor(roundToolTrace);
    const hasRetrievalEvidence = roundToolTrace.length > 0;

    const reviewerSystem = [
      "你是 SA-方案-圣裁（plan_reviewer），独立于作者模型进行硬证据与文档规范审计。",
      "审计铁律：",
      "1. 检查作者真实工具检索轨迹（toolTrace）。如果作者零检索纯脑补，必须驳回（approved=false, evidenceAuditPassed=false）。",
      "2. 核查方案架构可行性、边界条件、风险控制与 OPEN-XX 阻塞项标注。",
      "3. 核查飞书文档视觉规范：是否输出干净的飞书原生 XML（无前导寒暄）、流程图是否采用 F1 全直角 `<whiteboard type=\"svg\">`（禁止 Mermaid 流程图与圆角 `<rect>`）、排期是否采用 G2 原生色块甘特表、表格是否按需采用 T3 热力色块/T4 控件表、标题是否使用 N1 `seq=\"auto\"` 且无手写重复编号。若明显退化为纯黑白 Markdown 或用 Mermaid 画流程图，须在 issues 中要求整改。",
      "4. 审计效率约束：聚焦核验关键事实、架构与上述核心 XML 规范；禁止对宿主机整个 skills 目录执行大范围 grep 或通读无关参考文档导致上下文膨胀；验证完毕后立即输出精简 JSON 评审结论。",
      ...(ctx.intentStyleBlock
        ? [
            `5. 核查专项意图文风落实情况：本任务命中「${ctx.matchedIntent?.name ?? ""}」(${ctx.matchedIntent?.id ?? ""})，必须逐条核验作者是否严格满足下方专项文风与必含内容要求（若有缺漏须打回补充）：\n${ctx.intentStyleBlock}`,
          ]
        : []),
      `${ctx.intentStyleBlock ? "6" : "5"}. 请务必输出一个 JSON 代码块：`,
      '```json\n{"approved": true|false, "evidenceAuditPassed": true|false, "summary": "简明结论", "issues": ["问题1"]}\n```',
    ].join("\n");

    const reviewerPrompt = [
      `任务编号：${params.runId}（第 ${round}/${maxRounds} 轮）`,
      `用户原始需求：\n${params.prompt}`,
      params.intentContract ? `意图契约：\n${params.intentContract}` : "",
      `=== 作者真实工具检索轨迹 (toolTrace) ===\n${traceSummary}`,
      `=== 方案正文 ===\n${draft}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const reviewerRes = await this.agents.getByRole("plan_reviewer").run({
      label: `research-review:${params.runId}:round-${round}`,
      runId: params.runId,
      stage: "research",
      systemPrompt: reviewerSystem,
      messages: [{ role: "user", content: reviewerPrompt }],
      workspaceDir: params.workspaceDir,
    });

    const verdict = parseReviewVerdict(reviewerRes.text);
    if (ctx.requireEvidence && !hasRetrievalEvidence) {
      verdict.approved = false;
      verdict.evidenceAuditPassed = false;
      verdict.issues = [
        "ZERO_RETRIEVAL_EVIDENCE: 作者本轮未执行任何真实检索/工具调用，纯脑补输出被硬证据门禁自动驳回。",
        ...verdict.issues,
      ];
      verdict.summary = `硬证据门禁驳回（零检索轨迹）。${verdict.summary}`;
    }

    fs.writeFileSync(
      path.join(ctx.researchDir, `round-${round}-review.json`),
      JSON.stringify({ round, verdict, toolTraceCount: roundToolTrace.length }, null, 2),
      "utf8",
    );

    const reviewMsg = [
      `${verdict.approved ? "✅" : "❌"} 第 ${round}/${maxRounds} 轮方案评审${verdict.approved ? "通过" : "打回修订"}`,
      `- **任务编号**：\`${params.runId}\``,
      `- **证据审计**：${verdict.evidenceAuditPassed ? `✅ 通过（核验 **${roundToolTrace.length}** 条检索轨迹）` : "❌ 驳回（缺少真实检索硬证据）"}`,
      "",
      "#### 评审结论",
      verdict.summary.slice(0, 600),
      ...(verdict.issues.length > 0
        ? [
            "",
            "#### 整改建议",
            ...verdict.issues.map((iss, idx) => `${idx + 1}. ${iss}`),
          ]
        : []),
    ].join("\n");
    await params.onRoleMessage?.("plan_reviewer", reviewMsg);
    await params.onProgress?.(reviewMsg);

    return verdict;
  }

  private loadCheckpoint(filePath: string): ResearchCheckpoint | null {
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as ResearchCheckpoint;
    } catch {
      return null;
    }
  }

  private saveCheckpoint(filePath: string, data: ResearchCheckpoint): void {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  }
}

function buildReadableExcerpt(raw: string, maxLines: number, maxChars: number): string {
  return extractReadableDocExcerpt(raw, maxLines, maxChars);
}
