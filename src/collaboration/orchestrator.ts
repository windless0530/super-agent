import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentRegistry } from "../agents/registry.js";
import {
  buildFeishuDocStyleGuidance,
  escapeXmlText,
  extractReadableDocExcerpt,
  isFeishuXmlDocument,
} from "../channels/feishu/feishu-doc-style.js";
import { formatTaskDocTitle } from "../channels/feishu/lark-cli-client.js";
import type { RoleName, RuntimeConfig } from "../config/schema.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import {
  measureOtherOperation,
  type MetricsStore,
} from "../store/metrics-store.js";
import type { SqliteStore } from "../store/sqlite-store.js";
import { DevDeliveryGate, type DeliveryEvidence } from "./dev-delivery.js";
import { RepoProvisioner } from "./repo-provisioner.js";
import { parseReviewVerdict } from "./research-workflow.js";
import {
  parseSelfTestHandoff,
  verifySelfTestHandoff,
  type SelfTestHandoff,
} from "./self-test-gate.js";

const execFileAsync = promisify(execFile);

export const ROLE_WRITE_PREFIXES: Record<
  "spec_writer" | "developer" | "dev_reviewer",
  string
> = {
  spec_writer: "phase1-spec/",
  developer: "phase2-dev/",
  dev_reviewer: "review/",
};

export function assertRoleWriteBoundary(
  role: "spec_writer" | "developer" | "dev_reviewer",
  relativePath: string,
): void {
  const norm = relativePath.replace(/^\/+/, "");
  const allowed = ROLE_WRITE_PREFIXES[role];
  if (!norm.startsWith(allowed)) {
    throw new Error(
      `Role write boundary violation: ${role} attempted to write "${norm}" outside "${allowed}"`,
    );
  }
}

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export interface DevWorkflowResult {
  runId: string;
  status: "awaiting_acceptance" | "suspended_arbitration" | "needs_repo_setup";
  specMarkdown?: string;
  specSha256?: string;
  acceptanceMarkdown?: string;
  delivery?: DeliveryEvidence;
  arbitrationId?: string;
  setupReason?: string;
}

export class DevelopmentOrchestrator {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: SqliteStore,
    private readonly agents: AgentRegistry,
    private readonly repoProvisioner: RepoProvisioner,
    private readonly deliveryGate: DevDeliveryGate,
    private readonly skillCatalog?: HostSkillCatalog,
    private readonly options: {
      maxPhaseRounds?: number;
      maxSelfTestRetriesPerRound?: number;
      probeUrl?: (url: string) => Promise<number>;
      getGitDiff?: (repoDir: string) => Promise<string>;
      metricsStore?: MetricsStore;
    } = {},
  ) {}

  async run(params: {
    runId: string;
    projectName?: string;
    prompt: string;
    intentContract?: string | null;
    researchMarkdown?: string | null;
    repoHint?: string | null;
    inboundAttachmentPaths?: string[];
    workspaceDir: string;
    startFromPhase?: "phase1" | "phase2";
    humanDecisionNote?: string;
    onProgress?: (msg: string) => Promise<void> | void;
    onRoleMessage?: (
      role: "spec_writer" | "developer" | "dev_reviewer",
      msg: string,
    ) => Promise<void> | void;
    onArbitrationCreated?: (arbId: string, phase: string, summary: string) => Promise<void> | void;
  }): Promise<DevWorkflowResult> {
    const maxRounds = this.options.maxPhaseRounds ?? 3;
    const maxSelfTestRetries = this.options.maxSelfTestRetriesPerRound ?? 2;
    const inboundAttachments = Array.from(
      new Set(params.inboundAttachmentPaths ?? []),
    ).filter((p) => Boolean(p && p.trim()));

    const phase1Dir = path.join(params.workspaceDir, "phase1-spec");
    const phase2Dir = path.join(params.workspaceDir, "phase2-dev");
    const reviewDir = path.join(params.workspaceDir, "review");
    fs.mkdirSync(phase1Dir, { recursive: true });
    fs.mkdirSync(phase2Dir, { recursive: true });
    fs.mkdirSync(reviewDir, { recursive: true });

    // Step 0: Provision isolated git repo + task branch
    const existingRun = this.store.getWorkflowRun(params.runId);
    const repoHint = params.repoHint || existingRun?.repo_url;
    const provisioned = await measureOtherOperation(
      this.options.metricsStore,
      {
        name: "git_repo_provision",
        runId: params.runId,
        stage: "development",
        role: "developer",
      },
      () =>
        this.repoProvisioner.provisionRepo({
          runId: params.runId,
          repoHint,
        }),
    );

    if (!provisioned.ok || !provisioned.repo) {
      if (existingRun?.thread_a_chat_id) {
        this.store.upsertPendingDevSetup({
          run_id: params.runId,
          chat_id: existingRun.thread_a_chat_id,
          root_message_id: existingRun.thread_a_root_msg_id,
          reason: provisioned.reason || "需要指定目标 Git 仓库地址",
        });
      }
      return {
        runId: params.runId,
        status: "needs_repo_setup",
        setupReason: provisioned.reason,
      };
    }

    const repo = provisioned.repo;
    this.store.updateWorkflowRun(params.runId, {
      status: "研发中",
      repo_url: repo.repoUrl,
      repo_dir: repo.repoDir,
      branch_name: repo.branchName,
    });

    const specLockPath = path.join(phase1Dir, "spec-lock.md");
    let specMarkdown = fs.existsSync(specLockPath)
      ? fs.readFileSync(specLockPath, "utf8")
      : "";
    let specSha = existingRun?.spec_sha256 || (specMarkdown ? sha256(specMarkdown) : "");

    // =========================================================================
    // PHASE 1: spec_writer ⇄ dev_reviewer (<= 3 rounds) -> freeze spec-lock.md
    // =========================================================================
    if (params.startFromPhase !== "phase2" || !specMarkdown || !specSha) {
      let specApproved = false;
      let lastFeedback = params.humanDecisionNote || "";
      const docSkillsBlock = this.skillCatalog?.buildDefaultDocSkillsPrompt() ?? "";

      for (let round = 1; round <= maxRounds; round += 1) {
        this.store.updateWorkflowRun(params.runId, {
          status: "研发中",
          phase: `dev_phase1_round_${round}`,
          current_round: round,
        });
        const specStartMsg =
          round === 1
            ? [
                `🧭 接单编写工程 Spec｜Phase 1 第 ${round}/${maxRounds} 轮`,
                `- **任务编号**：\`${params.runId}\``,
                `- **任务标题**：${params.projectName || params.runId}`,
                `- **代码仓库**：${repo.repoUrl}`,
                `- **开发分支**：\`${repo.branchName}\``,
                "",
                "#### 需求目标",
                params.prompt.slice(0, 320),
              ].join("\n")
            : [
                `🔄 收到第 ${round - 1} 轮 Spec 审裁意见｜启动第 ${round}/${maxRounds} 轮修订`,
                `- **任务编号**：\`${params.runId}\``,
                "",
                "#### 需修订事项",
                lastFeedback.slice(0, 500),
              ].join("\n");
        await params.onRoleMessage?.("spec_writer", specStartMsg);
        await params.onProgress?.(specStartMsg);

        const canonicalSpecTitle = formatTaskDocTitle(
          params.runId,
          "spec",
          params.projectName || params.runId,
        );
        const specSystem = [
          "你是 SA-研发-导师（spec_writer）。负责编写可直接指导编码与验收的工程 Spec。",
          "Spec 必须显式包含：",
          "1. 功能范围、模块拆分与核心接口契约；",
          "2. 「验收标准与可体验环境产物」章节（明确必测用例、如果是 Web/HTTP/UI 项目则明确外部可访问体验环境端口与健康检查契约）；",
          `3. 任务分支与远端推送契约（必须在 \`${repo.branchName}\` 分支开发，禁止提交至 main/master/develop，交付前推送至 origin）。`,
          "",
          buildFeishuDocStyleGuidance("spec", canonicalSpecTitle),
          docSkillsBlock ? `\n参考文档 Skill：\n${docSkillsBlock}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const specPrompt = [
          `任务编号：${params.runId}`,
          `目标仓库：${repo.repoUrl}（本地目录：${repo.repoDir}，分支：${repo.branchName}）`,
          `用户需求：\n${params.prompt}`,
          params.intentContract ? `意图契约：\n${params.intentContract}` : "",
          params.researchMarkdown ? `上游调研方案：\n${params.researchMarkdown}` : "",
          inboundAttachments.length > 0
            ? `原始附件本地路径（图片/PDF/文件，可按需查阅）：\n${inboundAttachments.map((p, idx) => `${idx + 1}. ${p}`).join("\n")}`
            : "",
          specMarkdown ? `上一轮 Spec：\n${specMarkdown}` : "",
          lastFeedback ? `上一轮审查意见：\n${lastFeedback}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");

        const specRes = await this.agents.getByRole("spec_writer").run({
          label: `dev-phase1-spec:${params.runId}:round-${round}`,
          runId: params.runId,
          stage: "development",
          systemPrompt: specSystem,
          messages: [{ role: "user", content: specPrompt }],
          workspaceDir: params.workspaceDir,
        });
        specMarkdown = specRes.text.trim();
        assertRoleWriteBoundary("spec_writer", `phase1-spec/round-${round}-spec.md`);
        fs.writeFileSync(
          path.join(phase1Dir, `round-${round}-spec.md`),
          specMarkdown,
          "utf8",
        );

        const specExcerpt = extractReadableDocExcerpt(specMarkdown, 10, 600);
        const specSubmitMsg = [
          `📐 Phase 1 第 ${round}/${maxRounds} 轮 Spec 已提交，请圣裁评审`,
          `- **任务编号**：\`${params.runId}\``,
          `- **开发分支**：\`${repo.branchName}\``,
          "",
          "#### Spec 核心摘要",
          specExcerpt,
        ].join("\n");
        await params.onRoleMessage?.("spec_writer", specSubmitMsg);
        await params.onProgress?.(specSubmitMsg);

        const reviewRes = await this.agents.getByRole("dev_reviewer").run({
          label: `dev-phase1-review:${params.runId}:round-${round}`,
          runId: params.runId,
          stage: "development",
          systemPrompt: [
            "你是 SA-研发-圣裁（dev_reviewer），独立于 Spec 作者评审工程规范。",
            "重点核查：是否包含「验收标准与可体验环境产物」、任务分支/推远端契约、可执行边界与风险；以及是否符合飞书原生 XML 排版规范（F1 全直角 SVG 架构图、T4 验收清单表/T3 对比表、N1 自动编号 `seq=\"auto\"`）。",
            '必须输出 JSON 代码块：```json\n{"approved": true|false, "summary": "...", "issues": ["..."]}\n```',
          ].join("\n"),
          messages: [
            {
              role: "user",
              content: `任务：${params.runId}\n分支要求：${repo.branchName}\n\n=== Spec 正文 ===\n${specMarkdown}`,
            },
          ],
          workspaceDir: params.workspaceDir,
        });

        const verdict = parseReviewVerdict(reviewRes.text);
        const hasAcceptanceSection = /验收标准|验收|acceptance/i.test(specMarkdown);
        const hasBranchContract =
          specMarkdown.includes(repo.branchName) || /分支|branch/i.test(specMarkdown);
        if (!hasAcceptanceSection || !hasBranchContract) {
          verdict.approved = false;
          verdict.issues.push(
            "Spec 必须显式包含验收标准/可体验环境契约与任务分支推送契约。",
          );
        }

        assertRoleWriteBoundary("dev_reviewer", `review/phase1-round-${round}.json`);
        fs.writeFileSync(
          path.join(reviewDir, `phase1-round-${round}.json`),
          JSON.stringify(verdict, null, 2),
          "utf8",
        );

        const p1ReviewMsg = [
          `${verdict.approved ? "✅" : "❌"} Phase 1 第 ${round}/${maxRounds} 轮 Spec 评审${verdict.approved ? "通过（冻结 spec-lock.md 进入研发）" : "打回修订"}`,
          `- **任务编号**：\`${params.runId}\``,
          "",
          "#### 评审结论",
          verdict.summary.slice(0, 600),
          ...(verdict.issues.length > 0
            ? [
                "",
                "#### 需修正项",
                ...verdict.issues.map((iss, idx) => `${idx + 1}. ${iss}`),
              ]
            : []),
        ].join("\n");
        await params.onRoleMessage?.("dev_reviewer", p1ReviewMsg);
        await params.onProgress?.(p1ReviewMsg);

        if (verdict.approved) {
          specApproved = true;
          break;
        }
        lastFeedback = `${verdict.summary}\n${verdict.issues.map((x) => `- ${x}`).join("\n")}`;
      }

      if (!specApproved) {
        const arbId = `arb_${params.runId}_p1_${Date.now()}`;
        const summary = `Phase 1 Spec 满 ${maxRounds} 轮仍未达成一致，需人工仲裁：${lastFeedback.slice(0, 400)}`;
        this.store.createArbitration({
          id: arbId,
          run_id: params.runId,
          phase: "dev_phase1",
          round: maxRounds,
          summary,
          options_json: JSON.stringify([
            "批准当前 Spec 进入开发",
            "按补充意见继续修改 Spec",
            "取消任务",
          ]),
        });
        await params.onArbitrationCreated?.(arbId, "dev_phase1", summary);
        return {
          runId: params.runId,
          status: "suspended_arbitration",
          specMarkdown,
          arbitrationId: arbId,
        };
      }

      // Freeze spec-lock.md + SHA-256
      specSha = sha256(specMarkdown);
      assertRoleWriteBoundary("spec_writer", "phase1-spec/spec-lock.md");
      fs.writeFileSync(specLockPath, specMarkdown, "utf8");
      this.store.updateWorkflowRun(params.runId, { spec_sha256: specSha });
    }

    // =========================================================================
    // PHASE 2: developer ⇄ (SelfTestHandoff Gate) ⇄ dev_reviewer (<= 3 rounds)
    // =========================================================================
    const allocatedPort = await this.repoProvisioner.allocatePreviewPort();
    const previewUrlTemplate = this.repoProvisioner.formatPreviewUrl(allocatedPort);
    let devApproved = false;
    let lastFeedback = params.humanDecisionNote || "";
    let lastHandoff: SelfTestHandoff | null = null;
    let lastDevReport = "";

    for (let round = 1; round <= maxRounds; round += 1) {
      this.store.updateWorkflowRun(params.runId, {
        status: "研发中",
        phase: `dev_phase2_round_${round}`,
        current_round: round,
      });

      let gatePassed = false;
      let selfTestFeedback = lastFeedback;

      // SelfTestHandoff retries do NOT consume formal dev_reviewer rounds
      for (let stAttempt = 0; stAttempt <= maxSelfTestRetries; stAttempt += 1) {
        const devStartMsg =
          round === 1 && stAttempt === 0
            ? [
                `⚙️ 接单进入编码与自测｜Phase 2 第 ${round}/${maxRounds} 轮`,
                `- **任务编号**：\`${params.runId}\``,
                `- **冻结 Spec SHA-256**：\`${specSha.slice(0, 16)}...\``,
                `- **开发分支**：\`${repo.branchName}\``,
                `- **本地目录**：\`${repo.repoDir}\``,
                `- **预分配体验环境**：${previewUrlTemplate}`,
              ].join("\n")
            : [
                `🔄 Phase 2 第 ${round}/${maxRounds} 轮${stAttempt > 0 ? `自测门禁返修 #${stAttempt}` : "代码修订"}（${params.runId}）`,
                `- **开发分支**：\`${repo.branchName}\``,
                "",
                "#### 本轮修复目标",
                selfTestFeedback.slice(0, 500),
              ].join("\n");
        await params.onRoleMessage?.("developer", devStartMsg);
        await params.onProgress?.(devStartMsg);

        const devSystem = [
          "你是 SA-研发-战神（developer）。你在隔离任务分支内编码、运行真实测试、并在需要时启动后台可体验环境。",
          "硬性约束：",
          `1. 只能在目录 \`${repo.repoDir}\` 的分支 \`${repo.branchName}\` 上开发提交，绝不切换或提交至 main/master/develop。`,
          `2. 若为 Web/HTTP/UI 项目，请监听 \`0.0.0.0:${allocatedPort}\` 并用 setsid 后台保活，对外可访问 URL 为 \`${previewUrlTemplate}\`（禁止仅留 127.0.0.1/localhost）。`,
          `3. 完成后必须在回复末尾输出严格格式的 SelfTestHandoff JSON 代码块：`,
          "```json",
          JSON.stringify(
            {
              specVersion: specSha,
              branch: repo.branchName,
              commitSha: "<git rev-parse HEAD>",
              testCases: [{ name: "unit-tests", command: "npm test", exitCode: 0 }],
              previewRequired: false,
              previewUrl: previewUrlTemplate,
              previewPort: allocatedPort,
            },
            null,
            2,
          ),
          "```",
        ].join("\n");

        const devRes = await this.agents.getByRole("developer").run({
          label: `dev-phase2:${params.runId}:round-${round}:attempt-${stAttempt}`,
          runId: params.runId,
          stage: "development",
          systemPrompt: devSystem,
          messages: [
            {
              role: "user",
              content: [
                `冻结 Spec（SHA-256 = ${specSha}）：\n${specMarkdown}`,
                inboundAttachments.length > 0
                  ? `原始附件本地路径（图片/PDF/文件，可按需查阅核对需求或报错截图）：\n${inboundAttachments.map((p, idx) => `${idx + 1}. ${p}`).join("\n")}`
                  : "",
                selfTestFeedback ? `需要修复的问题：\n${selfTestFeedback}` : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
            },
          ],
          workspaceDir: repo.repoDir,
          addDirs: [params.workspaceDir],
        });

        lastDevReport = devRes.text.trim();
        assertRoleWriteBoundary(
          "developer",
          `phase2-dev/round-${round}-attempt-${stAttempt}.md`,
        );
        fs.writeFileSync(
          path.join(phase2Dir, `round-${round}-attempt-${stAttempt}.md`),
          lastDevReport,
          "utf8",
        );

        lastHandoff = parseSelfTestHandoff(lastDevReport);
        const gateRes = await measureOtherOperation(
          this.options.metricsStore,
          {
            name: "self_test_gate",
            runId: params.runId,
            stage: "development",
            role: "developer",
          },
          () =>
            verifySelfTestHandoff({
              handoff: lastHandoff,
              expectedSpecSha256: specSha,
              runId: params.runId,
              protectedBranches: this.config.git.protected_branches,
              mainServerPort: this.config.server.port,
              repoDir: repo.repoDir,
              probeUrl: this.options.probeUrl ?? defaultHttpProbe,
            }),
        );

        if (gateRes.passed) {
          gatePassed = true;
          break;
        }

        selfTestFeedback = [
          "【服务端自测准入机器门禁打回（未消耗正式代码评审轮次）】",
          ...gateRes.reasons.map((r) => `- ${r}`),
        ].join("\n");
      }

      if (!gatePassed) {
        lastFeedback = `自测准入门禁连续未通过：\n${selfTestFeedback}`;
        continue;
      }

      // Independent dev_reviewer session inspecting frozen Spec + real git diff + SelfTestHandoff
      const devSubmitMsg = [
        `🚀 Phase 2 第 ${round}/${maxRounds} 轮代码与自测已提交，请圣裁评审`,
        `- **任务编号**：\`${params.runId}\``,
        `- **分支与 Commit**：\`${lastHandoff?.branch || repo.branchName}\` @ \`${lastHandoff?.commitSha || "-"}\``,
        `- **自测用例**：${(lastHandoff?.testCases || []).map((t) => `\`${t.name}\` (exit=${t.exitCode})`).join("、") || "已通过门禁"}`,
        lastHandoff?.previewUrl ? `- **体验环境**：[打开体验环境](${lastHandoff.previewUrl})` : "",
      ]
        .filter(Boolean)
        .join("\n");
      await params.onRoleMessage?.("developer", devSubmitMsg);
      await params.onProgress?.(devSubmitMsg);

      const gitDiff = await measureOtherOperation(
        this.options.metricsStore,
        {
          name: "git_diff_collect",
          runId: params.runId,
          stage: "development",
          role: "dev_reviewer",
        },
        () =>
          this.options.getGitDiff
            ? this.options.getGitDiff(repo.repoDir)
            : collectRealGitDiff(repo.repoDir),
      );

      const devReviewRes = await this.agents.getByRole("dev_reviewer").run({
        label: `dev-phase2-review:${params.runId}:round-${round}`,
        runId: params.runId,
        stage: "development",
        systemPrompt: [
          "你是 SA-研发-圣裁（dev_reviewer），在独立会话中严格对照冻结 Spec 审查真实 Git Diff、自测证据与可体验环境。",
          '必须输出 JSON 代码块：```json\n{"approved": true|false, "summary": "...", "issues": ["..."]}\n```',
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: [
              `任务：${params.runId}｜分支：${repo.branchName}｜Spec SHA-256：${specSha}`,
              `=== 冻结 Spec ===\n${specMarkdown}`,
              `=== 自测准入证据 (SelfTestHandoff) ===\n${JSON.stringify(lastHandoff, null, 2)}`,
              `=== 真实 Git Diff ===\n${gitDiff.slice(0, 48_000)}`,
            ].join("\n\n"),
          },
        ],
        workspaceDir: params.workspaceDir,
      });

      const verdict = parseReviewVerdict(devReviewRes.text);
      assertRoleWriteBoundary("dev_reviewer", `review/phase2-round-${round}.json`);
      fs.writeFileSync(
        path.join(reviewDir, `phase2-round-${round}.json`),
        JSON.stringify(verdict, null, 2),
        "utf8",
      );

      const p2ReviewMsg = [
        `${verdict.approved ? "✅" : "❌"} Phase 2 第 ${round}/${maxRounds} 轮代码评审${verdict.approved ? "通过（准备推送分支与交付验收）" : "打回返工"}`,
        `- **任务编号**：\`${params.runId}\``,
        "",
        "#### 评审结论",
        verdict.summary.slice(0, 600),
        ...(verdict.issues.length > 0
          ? [
              "",
              "#### 整改项",
              ...verdict.issues.map((iss, idx) => `${idx + 1}. ${iss}`),
            ]
          : []),
      ].join("\n");
      await params.onRoleMessage?.("dev_reviewer", p2ReviewMsg);
      await params.onProgress?.(p2ReviewMsg);

      if (verdict.approved) {
        devApproved = true;
        break;
      }

      lastFeedback = `代码审裁打回：\n${verdict.summary}\n${verdict.issues.map((x) => `- ${x}`).join("\n")}`;
    }

    if (!devApproved) {
      const arbId = `arb_${params.runId}_p2_${Date.now()}`;
      const summary = `Phase 2 研发满 ${maxRounds} 轮仍未通过评审，挂起人工仲裁：${lastFeedback.slice(0, 400)}`;
      this.store.createArbitration({
        id: arbId,
        run_id: params.runId,
        phase: "dev_phase2",
        round: maxRounds,
        summary,
        options_json: JSON.stringify([
          "强行通过并推送交付验收",
          "按指导继续修复一轮",
          "终止研发任务",
        ]),
      });
      await params.onArbitrationCreated?.(arbId, "dev_phase2", summary);
      return {
        runId: params.runId,
        status: "suspended_arbitration",
        specMarkdown,
        specSha256: specSha,
        arbitrationId: arbId,
      };
    }

    // Deterministic pre-acceptance branch check + commit + git push + 4-element injection
    const delivery = await measureOtherOperation(
      this.options.metricsStore,
      {
        name: "git_delivery_push",
        runId: params.runId,
        stage: "development",
        role: "developer",
      },
      () =>
        this.deliveryGate.commitAndPushBeforeAcceptance({
          runId: params.runId,
          repoUrl: repo.repoUrl,
          repoDir: repo.repoDir,
          previewUrl: lastHandoff?.previewUrl,
          previewRequired: lastHandoff?.previewRequired,
        }),
    );

    const devReportXmlBody = isFeishuXmlDocument(lastDevReport)
      ? lastDevReport.replace(/^<title\b[^>]*>[\s\S]*?<\/title>\s*/i, "")
      : [
          '<h1 seq="auto">实现摘要与自测结果</h1>',
          ...lastDevReport
            .split(/\r?\n\r?\n+/)
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => `<p>${escapeXmlText(p).replace(/\r?\n/g, "<br/>")}</p>`),
        ].join("\n");

    const acceptanceMarkdown = this.deliveryGate.injectAcceptanceElements(
      [
        `<title>${escapeXmlText(`${params.runId} | 验收 | ${params.projectName || params.runId}`)}</title>`,
        devReportXmlBody,
      ].join("\n"),
      delivery,
    );

    fs.writeFileSync(
      path.join(phase2Dir, "acceptance-report.md"),
      acceptanceMarkdown,
      "utf8",
    );

    this.store.updateWorkflowRun(params.runId, {
      status: "研发待验收",
      phase: "dev_awaiting_acceptance",
      branch_name: delivery.branchName,
      preview_url: delivery.previewUrl ?? null,
      preview_port: lastHandoff?.previewPort ?? null,
    });

    return {
      runId: params.runId,
      status: "awaiting_acceptance",
      specMarkdown,
      specSha256: specSha,
      acceptanceMarkdown,
      delivery,
    };
  }
}

async function resolveDiffBaseRef(repoDir: string): Promise<string | null> {
  const candidates = ["origin/main", "origin/master", "main", "master"];
  for (const ref of candidates) {
    try {
      const { stdout } = await execFileAsync("git", ["merge-base", ref, "HEAD"], {
        cwd: repoDir,
      });
      const baseSha = stdout.trim();
      if (baseSha) {
        const { stdout: headSha } = await execFileAsync("git", ["rev-parse", "HEAD"], {
          cwd: repoDir,
        });
        if (baseSha !== headSha.trim()) {
          return baseSha;
        }
      }
    } catch {
      // candidate ref does not exist; try next
    }
  }
  return null;
}

async function collectRealGitDiff(repoDir: string): Promise<string> {
  try {
    const baseSha = await resolveDiffBaseRef(repoDir);
    const diffRange = baseSha ? `${baseSha}..HEAD` : "HEAD~1..HEAD";
    const { stdout: diffHead } = await execFileAsync(
      "git",
      ["diff", diffRange, "--stat", "-p"],
      { cwd: repoDir, maxBuffer: 4 * 1024 * 1024 },
    ).catch(() =>
      execFileAsync("git", ["show", "--stat", "HEAD"], {
        cwd: repoDir,
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
    const { stdout: status } = await execFileAsync("git", ["status", "-sb"], {
      cwd: repoDir,
    });
    return `[diff range: ${diffRange}]\n${status}\n\n${diffHead}`;
  } catch (err) {
    return `[Unable to collect git diff: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

async function defaultHttpProbe(url: string): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  timer.unref?.();
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}

export type { RoleName };
