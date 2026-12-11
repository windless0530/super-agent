import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeConfig } from "../config/schema.js";
import { convertToWebUrl } from "./repo-provisioner.js";
import { isLocalOnlyUrl } from "./self-test-gate.js";

const execFileAsync = promisify(execFile);

export interface DeliveryEvidence {
  runId: string;
  repoUrl: string;
  repoDir: string;
  branchName: string;
  pushedToOrigin: boolean;
  commitSha: string;
  branchCommitsUrl: string;
  latestCommitUrl: string;
  previewUrl?: string;
  previewRequired: boolean;
}

export class DevDeliveryGate {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly gitRunner: (
      args: string[],
      cwd: string,
    ) => Promise<{ stdout: string; stderr: string }> = async (args, cwd) =>
      execFileAsync("git", args, { cwd, timeout: 120_000 }),
  ) {}

  async commitAndPushBeforeAcceptance(params: {
    runId: string;
    repoUrl: string;
    repoDir: string;
    previewUrl?: string;
    previewRequired?: boolean;
  }): Promise<DeliveryEvidence> {
    const { stdout: branchOut } = await this.gitRunner(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      params.repoDir,
    );
    const branchName = branchOut.trim();

    if (this.config.git.protected_branches.includes(branchName)) {
      throw new Error(
        `[DeliveryGate] 禁止在受保护分支 ${branchName} 交付，请切换至 ${this.config.git.branch_prefix}${params.runId}`,
      );
    }
    if (!branchName.includes(params.runId)) {
      throw new Error(
        `[DeliveryGate] 当前分支 "${branchName}" 未包含任务编号 ${params.runId}`,
      );
    }

    if (params.previewRequired) {
      if (!params.previewUrl || isLocalOnlyUrl(params.previewUrl)) {
        throw new Error(
          `[DeliveryGate] 体验环境 URL 缺失或仅为本地地址 (${params.previewUrl || "空"})，必须提供外部可直连 URL`,
        );
      }
    }

    // Commit any remaining uncommitted changes automatically
    const { stdout: statusOut } = await this.gitRunner(
      ["status", "--porcelain"],
      params.repoDir,
    );
    if (statusOut.trim().length > 0) {
      await this.gitRunner(["add", "-A"], params.repoDir);
      await this.gitRunner(
        ["commit", "-m", `chore(${params.runId}): auto-commit before acceptance delivery`],
        params.repoDir,
      );
    }

    const { stdout: shaOut } = await this.gitRunner(
      ["rev-parse", "HEAD"],
      params.repoDir,
    );
    const commitSha = shaOut.trim();

    await this.gitRunner(["push", "-u", "origin", branchName], params.repoDir);

    const webBase = convertToWebUrl(params.repoUrl, this.config.git);
    const encodedBranch = branchName
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const branchCommitsUrl = `${webBase}/commits/${encodedBranch}`;
    const latestCommitUrl = `${webBase}/commit/${commitSha}`;

    return {
      runId: params.runId,
      repoUrl: params.repoUrl,
      repoDir: params.repoDir,
      branchName,
      pushedToOrigin: true,
      commitSha,
      branchCommitsUrl,
      latestCommitUrl,
      previewUrl: params.previewUrl,
      previewRequired: Boolean(params.previewRequired),
    };
  }

  /**
   * Idempotently injects the 4 mandatory acceptance elements into the Acceptance Report doc.
   */
  injectAcceptanceElements(markdown: string, evidence: DeliveryEvidence): string {
    const markerStart = "<!-- SA-ACCEPTANCE-4-ELEMENTS:START -->";
    const markerEnd = "<!-- SA-ACCEPTANCE-4-ELEMENTS:END -->";

    const block = [
      markerStart,
      "## 验收交付四要素（系统确定性核验）",
      "",
      `1. **远程分支与推送状态**：\`${evidence.branchName}\` → \`origin/${evidence.branchName}\`（${evidence.pushedToOrigin ? "✅ 已推送" : "❌ 未推送"}）`,
      `2. **远程 Commit 链接**：`,
      `   - 分支提交列表：${evidence.branchCommitsUrl}`,
      `   - 最新 Commit：${evidence.latestCommitUrl}`,
      `3. **本地工作目录**：\`${evidence.repoDir}\``,
      `4. **可体验验收环境 URL**：${evidence.previewUrl ? evidence.previewUrl : "无独立 Web 界面（纯 CLI/后端库交付）"}`,
      markerEnd,
    ].join("\n");

    const pattern = new RegExp(`${markerStart}[\\s\\S]*?${markerEnd}`, "m");
    if (pattern.test(markdown)) {
      return markdown.replace(pattern, block);
    }
    return `${block}\n\n${markdown}`;
  }

  formatFeishuAcceptanceSummary(
    projectName: string,
    evidence: DeliveryEvidence,
    acceptanceDocUrl?: string | null,
  ): string {
    return [
      `🎉 **研发交付待验收｜${evidence.runId} ${projectName}**`,
      `1. 远程分支：\`${evidence.branchName}\`（已推送至 \`origin/${evidence.branchName}\`）`,
      `2. 分支 Commit：${evidence.branchCommitsUrl}`,
      `   最新 Commit：${evidence.latestCommitUrl}`,
      `3. 本地工作目录：\`${evidence.repoDir}\``,
      `4. 验收环境 URL：${evidence.previewUrl || "N/A（非 Web/UI 项目）"}`,
      acceptanceDocUrl ? `📄 验收报告文档：${acceptanceDocUrl}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
}
