import type { StageDecisionKind, WorkflowKind } from "../../store/sqlite-store.js";
import type { ClarificationQuestion } from "./intent-clarifier.js";

export function shouldRenderAsRichPost(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n")) return true;
  return /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/|^#{1,6}\s|^\s*[-*]\s)/m.test(
    trimmed,
  );
}

/**
 * Normalizes Markdown text for Feishu `post` rich-text (`{"tag": "md"}`) rendering:
 * - Maps H1 -> H4 and H2..H6 -> H5 per Feishu IM post markdown rules
 * - Ensures blank lines around headings and compresses excessive blank lines
 * - Closes any dangling fenced code blocks left by excerpt truncation
 */
export function normalizeMarkdownForFeishuPost(rawMarkdown: string): string {
  const lines = rawMarkdown.replace(/\r\n/g, "\n").split("\n");
  const hasH1 = lines.some((l) => /^#\s+/.test(l));
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch?.[1] && headingMatch[2]) {
        const level = headingMatch[1].length;
        const normalizedHashes = hasH1
          ? level === 1
            ? "####"
            : "#####"
          : level <= 2
            ? "####"
            : "#####";
        if (out.length > 0 && out[out.length - 1]?.trim() !== "") {
          out.push("");
        }
        out.push(`${normalizedHashes} ${headingMatch[2].trim()}`);
        out.push("");
        continue;
      }
    }

    out.push(line);
  }

  if (inFence) {
    out.push("```");
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Builds a Feishu `msg_type: "post"` rich-text payload (`zh_cn.title` + `md` block).
 * When no explicit `title` is provided on a multi-line message, promotes a concise
 * first line (non-list/non-fence, <= 64 chars) into the native bold post title.
 */
export function buildFeishuPostPayload(
  rawText: string,
  opts?: { title?: string; rolePrefix?: string },
): {
  zh_cn: {
    title?: string;
    content: Array<Array<{ tag: "md"; text: string }>>;
  };
} {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  let title = opts?.title?.trim() || "";
  let body = cleaned;

  if (!title && cleaned.includes("\n")) {
    const lines = cleaned.split("\n");
    const firstIdx = lines.findIndex((l) => l.trim().length > 0);
    const firstLine = firstIdx >= 0 ? (lines[firstIdx]?.trim() ?? "") : "";
    const rest = firstIdx >= 0 ? lines.slice(firstIdx + 1).join("\n").trim() : "";
    const looksLikeTitle =
      firstLine.length > 0 &&
      firstLine.length <= 64 &&
      rest.length > 0 &&
      !/^(?:[-*+]\s|\d+\.\s|```|>|\|)/.test(firstLine);

    if (looksLikeTitle) {
      title = firstLine
        .replace(/^#{1,6}\s+/, "")
        .replace(/^\*\*(.+)\*\*$/, "$1")
        .replace(/[：:]\s*$/, "")
        .trim();
      body = rest;
    }
  }

  if (opts?.rolePrefix) {
    title = title ? `${opts.rolePrefix} ${title}` : opts.rolePrefix;
  }

  const mdText = normalizeMarkdownForFeishuPost(body || cleaned);
  const zhCn: {
    title?: string;
    content: Array<Array<{ tag: "md"; text: string }>>;
  } = {
    content: [[{ tag: "md", text: mdText }]],
  };
  if (title) {
    zhCn.title = title;
  }
  return { zh_cn: zhCn };
}

export function formatDecisionBanner(
  decision: StageDecisionKind,
  triggerSource?: string,
  opts?: { awaitingReworkInput?: boolean },
): string {
  const sourceSuffix =
    triggerSource === "dashboard"
      ? "（来自项目看板）"
      : triggerSource === "feishu_text"
        ? "（来自飞书消息指令）"
        : "";
  switch (decision) {
    case "approve":
      return `✅ 已手动确认：验收通过${sourceSuffix}`;
    case "override_approve":
      return `✅ 已强行确认通过${sourceSuffix}`;
    case "start_dev":
      return `🚀 已确认并启动研发阶段${sourceSuffix}`;
    case "rework":
      return opts?.awaitingReworkInput
        ? `🔄 已打回返工，等待您在话题中回复修改原因或建议（支持图片/PDF）${sourceSuffix}`
        : `🔄 已打回返工，团队正在继续修订${sourceSuffix}`;
    case "reopen":
      return opts?.awaitingReworkInput
        ? `🔄 已重启本阶段，等待您在话题中回复新的调整指令（支持图片/PDF）${sourceSuffix}`
        : `🔄 已重新开启任务，正在续跑${sourceSuffix}`;
    case "fail":
      return `❌ 已驳回该阶段产物${sourceSuffix}`;
  }
}

export function formatWorkerGroupName(
  stage: "research" | "development",
  runId: string,
  projectName: string,
  requesterName?: string | null,
): string {
  const stageTag = stage === "research" ? "研究" : "研发";
  const safeReq = requesterName
    ? requesterName.replace(/[\r\n-]+/g, "").trim().slice(0, 12)
    : "";
  const prefix = safeReq
    ? `Agent Worker-${stageTag}-${runId}-${safeReq}-`
    : `Agent Worker-${stageTag}-${runId}-`;
  const maxTitleLen = Math.min(20, Math.max(4, 60 - prefix.length));
  const title =
    projectName.length > maxTitleLen
      ? projectName.slice(0, maxTitleLen)
      : projectName;
  return `${prefix}${title}`;
}

export function formatCardMentionLine(
  openIds?: string[],
  prefix = "请决策确认：",
): string {
  const unique = Array.from(
    new Set((openIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  if (unique.length === 0) return "";
  return `${prefix}${unique.map((id) => `<at id=${id}></at>`).join(" ")}`;
}

export function buildDispatchCard(params: {
  runId: string;
  projectName: string;
  kind: WorkflowKind;
  groupName?: string;
  workerChatId?: string | null;
  groupJoinUrl?: string;
  dashboardUrl: string;
  allowDashboard?: boolean;
  threadRelayMode?: boolean;
}): Record<string, unknown> {
  const kindLabel =
    params.kind === "research"
      ? "方案研究"
      : params.kind === "development"
        ? "研发实现"
        : "研究→研发组合";
  const actions: Array<Record<string, unknown>> = [];
  if (params.groupJoinUrl) {
    actions.push({
      tag: "button",
      text: {
        tag: "plain_text",
        content:
          params.kind === "development" ? "一键加入研发跟进群" : "一键加入研究跟进群",
      },
      type: "primary",
      url: params.groupJoinUrl,
    });
  } else if (params.workerChatId) {
    actions.push({
      tag: "button",
      text: {
        tag: "plain_text",
        content:
          params.kind === "development" ? "一键进入研发跟进群" : "一键进入研究跟进群",
      },
      type: "primary",
      url: `https://applink.feishu.cn/client/chat/open?openChatId=${params.workerChatId}`,
    });
  }
  if (params.allowDashboard !== false) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开项目看板" },
      type: "default",
      url: params.dashboardUrl,
    });
  }

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: [
        `**任务编号**：\`${params.runId}\``,
        `**任务标题**：${params.projectName}`,
        `**当前阶段**：${kindLabel}`,
        params.groupName ? `**协作话题群**：\`${params.groupName}\`` : "",
        params.threadRelayMode
          ? "已拉起独立研究协作群并通知方案导师与审裁角色入场，评审通过后将在本话题推送最终方案文档与验收卡片。"
          : "已拉起协作话题群并通知执行与审裁角色入场，请点击下方按钮直达话题群查看实时交互过程。",
      ]
        .filter(Boolean)
        .join("\n"),
    },
  ];
  if (actions.length > 0) {
    elements.push({ tag: "action", actions });
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: params.kind === "development" ? "indigo" : "blue",
      title: {
        tag: "plain_text",
        content: `🚀 已接单派发｜${params.runId} ${params.projectName}`,
      },
    },
    elements,
  };
}

export function buildClarificationCard(params: {
  runId: string;
  projectName: string;
  clarificationId: string;
  round: number;
  questions: ClarificationQuestion[];
  mentionOpenIds?: string[];
  resolvedBanner?: string;
}): Record<string, unknown> {
  const mentionLine = params.resolvedBanner
    ? ""
    : formatCardMentionLine(params.mentionOpenIds, "请确认澄清：");
  const questionLines = params.questions.map(
    (q, i) => `${i + 1}. **${q.question}**\n   - 推荐默认：${q.recommendedDefault}`,
  );
  const bodyLines = [
    mentionLine,
    `为避免方向返工，以下高影响边界请确认（第 ${params.round}/2 轮，每项均已附推荐默认值）：`,
    "",
    ...questionLines,
  ].filter((line, idx) => idx > 0 || line !== "");

  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", content: bodyLines.join("\n") },
  ];

  if (params.resolvedBanner) {
    elements.push({ tag: "markdown", content: `---\n**${params.resolvedBanner}**` });
  } else {
    elements.push(
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "按默认开始" },
            type: "primary",
            value: {
              action: "resolve_clarification",
              runId: params.runId,
              clarificationId: params.clarificationId,
              useDefaults: true,
            },
          },
        ],
      },
      {
        tag: "note",
        elements: [
          {
            tag: "plain_text",
            content: "可直接在本话题回复具体偏好，或点击「按默认开始」立即开工。",
          },
        ],
      },
    );
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: params.resolvedBanner ? "green" : "orange",
      title: {
        tag: "plain_text",
        content: params.resolvedBanner
          ? `🧭 需求澄清已确认｜${params.runId} ${params.projectName}`
          : `🧭 开工前需求澄清｜${params.runId} ${params.projectName}`,
      },
    },
    elements,
  };
}

export function buildRepoSetupCard(params: {
  runId: string;
  projectName: string;
  setupReason: string;
  mentionOpenIds?: string[];
}): Record<string, unknown> {
  const mentionLine = formatCardMentionLine(params.mentionOpenIds, "请确认代码仓库：");
  const content = [
    mentionLine,
    `**任务编号**：\`${params.runId}\``,
    `**原因说明**：${params.setupReason}`,
    "💡 请直接在本话题回复目标仓库地址（如 `windless0530/my-repo` 或完整 Git URL），收到后自动继续研发流程。",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "orange",
      title: {
        tag: "plain_text",
        content: `📦 研发前需确认代码仓库｜${params.runId} ${params.projectName}`,
      },
    },
    elements: [{ tag: "markdown", content }],
  };
}

export function buildStageAcceptanceCard(params: {
  stage: "research" | "development";
  runId: string;
  projectName: string;
  summaryLines: string[];
  docUrl?: string;
  previewUrl?: string;
  dashboardUrl: string;
  allowStartDev?: boolean;
  allowDashboard?: boolean;
  mentionOpenIds?: string[];
  resolvedBanner?: string;
}): Record<string, unknown> {
  const isDev = params.stage === "development";
  const headerTitle = params.resolvedBanner
    ? `${isDev ? "研发验收已处理" : "方案验收已处理"}｜${params.runId} ${params.projectName}`
    : `${isDev ? "🎉 研发交付待验收" : "📋 方案调研待验收"}｜${params.runId} ${params.projectName}`;

  const mentionLine = params.resolvedBanner
    ? ""
    : formatCardMentionLine(params.mentionOpenIds, "请确认验收：");
  const markdownLines = mentionLine
    ? [mentionLine, ...params.summaryLines]
    : params.summaryLines;

  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", content: markdownLines.join("\n") },
  ];

  if (params.resolvedBanner) {
    elements.push({ tag: "markdown", content: `---\n**${params.resolvedBanner}**` });
  } else {
    const decisionButtons: Array<Record<string, unknown>> = [
      {
        tag: "button",
        text: { tag: "plain_text", content: "验收通过" },
        type: "primary",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "approve",
        },
      },
    ];
    if (!isDev && params.allowStartDev !== false) {
      decisionButtons.push({
        tag: "button",
        text: { tag: "plain_text", content: "通过并启动研发" },
        type: "default",
        value: {
          action: "stage_decision",
          runId: params.runId,
          stage: params.stage,
          decision: "approve_and_start_dev",
        },
      });
    }
    decisionButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: "打回返工" },
      type: "danger",
      value: {
        action: "stage_decision",
        runId: params.runId,
        stage: params.stage,
        decision: "rework",
      },
    });
    elements.push({ tag: "action", actions: decisionButtons });
  }

  const linkButtons: Array<Record<string, unknown>> = [];
  if (params.previewUrl) {
    linkButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开体验环境" },
      type: "default",
      url: params.previewUrl,
    });
  }
  if (params.docUrl) {
    linkButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: isDev ? "查看验收报告" : "查看方案文档" },
      type: "default",
      url: params.docUrl,
    });
  }
  if (params.allowDashboard !== false) {
    linkButtons.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开项目看板" },
      type: "default",
      url: params.dashboardUrl,
    });
  }
  if (linkButtons.length > 0) {
    elements.push({ tag: "action", actions: linkButtons });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: params.resolvedBanner ? "green" : isDev ? "indigo" : "orange",
      title: { tag: "plain_text", content: headerTitle },
    },
    elements,
  };
}

export function buildArbitrationCard(
  runId: string,
  arbitrationId: string,
  phase: string,
  summary: string,
  resolvedBanner?: string,
  mentionOpenIds?: string[],
): Record<string, unknown> {
  const mentionLine = resolvedBanner
    ? ""
    : formatCardMentionLine(mentionOpenIds, "请人工仲裁：");
  const markdownContent = mentionLine ? `${mentionLine}\n${summary}` : summary;
  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", content: markdownContent },
  ];
  if (resolvedBanner) {
    elements.push({ tag: "markdown", content: `---\n**${resolvedBanner}**` });
  } else {
    elements.push(
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "批准当前版本继续" },
            type: "primary",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "批准当前版本继续",
              outcome: "approve_continue",
            },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "继续修改一轮" },
            type: "default",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "继续修改一轮",
              outcome: "revise_more",
            },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消任务" },
            type: "danger",
            value: {
              action: "resolve_arbitration",
              arbitrationId,
              decision: "取消任务",
              outcome: "cancel_task",
            },
          },
        ],
      },
      {
        tag: "note",
        elements: [
          {
            tag: "plain_text",
            content: "若卡片按钮暂不可用，可直接在本话题回复文字决定，系统会自动识别并续跑。",
          },
        ],
      },
    );
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: resolvedBanner ? "green" : "orange",
      title: {
        tag: "plain_text",
        content: resolvedBanner
          ? `⚖️ 人工仲裁已处理｜${runId} (${phase})`
          : `⚖️ 需要人工仲裁｜${runId} (${phase})`,
      },
    },
    elements,
  };
}
