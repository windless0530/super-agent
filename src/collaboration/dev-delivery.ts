import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  escapeXmlText,
  isFeishuXmlDocument,
} from "../channels/feishu/feishu-doc-style.js";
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
  private readonly config: RuntimeConfig;
  private readonly gitRunner: (
    args: string[],
    cwd: string,
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(
    config: RuntimeConfig,
    gitRunner: (
      args: string[],
      cwd: string,
    ) => Promise<{ stdout: string; stderr: string }> = async (args, cwd) =>
      execFileAsync("git", args, { cwd, timeout: 120_000 }),
  ) {
    this.config = config;
    this.gitRunner = gitRunner;
  }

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
   * Supports both native Feishu Docx XML (rendered as a T4 control-rich delivery checklist table)
   * and legacy Markdown documents.
   */
  injectAcceptanceElements(content: string, evidence: DeliveryEvidence): string {
    const markerStart = "<!-- SA-ACCEPTANCE-4-ELEMENTS:START -->";
    const markerEnd = "<!-- SA-ACCEPTANCE-4-ELEMENTS:END -->";
    const pattern = new RegExp(`${markerStart}[\\s\\S]*?${markerEnd}`, "m");

    if (isFeishuXmlDocument(content)) {
      const safeBranch = escapeXmlText(evidence.branchName);
      const safeRepoDir = escapeXmlText(evidence.repoDir);
      const safeCommitsUrl = escapeXmlText(evidence.branchCommitsUrl);
      const safeLatestUrl = escapeXmlText(evidence.latestCommitUrl);
      const safePreviewUrl = evidence.previewUrl ? escapeXmlText(evidence.previewUrl) : "";

      const xmlBlock = [
        markerStart,
        '<h1 seq="auto">验收交付四要素（系统确定性核验）</h1>',
        '<callout emoji="✅" background-color="light-green" border-color="green">',
        `  <p><b>交付核验通过</b>：代码已推送至远端任务分支 <code>origin/${safeBranch}</code>，以下四项交付证据由系统确定性采集并锁定。</p>`,
        "</callout>",
        "<table>",
        '  <colgroup><col width="220"/><col width="140"/><col width="300"/><col width="140"/></colgroup>',
        "  <thead>",
        "    <tr>",
        '      <th background-color="light-gray"><p>核验项</p></th>',
        '      <th background-color="light-gray"><p>状态</p></th>',
        '      <th background-color="light-gray"><p>确定性证据</p></th>',
        '      <th background-color="light-gray"><p>快捷入口</p></th>',
        "    </tr>",
        "  </thead>",
        "  <tbody>",
        "    <tr>",
        `      <td><checkbox done="${evidence.pushedToOrigin ? "true" : "false"}">远程分支与推送状态</checkbox></td>`,
        `      <td><p><span background-color="${evidence.pushedToOrigin ? "light-green" : "light-red"}" text-color="${evidence.pushedToOrigin ? "green" : "red"}">${evidence.pushedToOrigin ? "已推送" : "未推送"}</span></p></td>`,
        `      <td><p><code>${safeBranch}</code> → <code>origin/${safeBranch}</code></p></td>`,
        `      <td><button action="OpenLink" src="${safeCommitsUrl}">查看分支提交</button></td>`,
        "    </tr>",
        "    <tr>",
        '      <td><checkbox done="true">远程 Commit 链接</checkbox></td>',
        '      <td><p><span background-color="light-green" text-color="green">已核验</span></p></td>',
        `      <td><p>SHA: <code>${escapeXmlText(evidence.commitSha.slice(0, 12))}</code></p></td>`,
        `      <td><button action="OpenLink" src="${safeLatestUrl}">查看最新 Commit</button></td>`,
        "    </tr>",
        "    <tr>",
        '      <td><checkbox done="true">本地工作目录</checkbox></td>',
        '      <td><p><span background-color="light-blue" text-color="blue">已落盘</span></p></td>',
        `      <td><p><code>${safeRepoDir}</code></p></td>`,
        '      <td><p><span background-color="light-gray" text-color="gray">本地路径</span></p></td>',
        "    </tr>",
        "    <tr>",
        `      <td><checkbox done="${!evidence.previewRequired || Boolean(evidence.previewUrl) ? "true" : "false"}">可体验验收环境 URL</checkbox></td>`,
        `      <td><p><span background-color="${evidence.previewUrl ? "light-green" : "light-gray"}" text-color="${evidence.previewUrl ? "green" : "gray"}">${evidence.previewUrl ? "可直连" : "纯 CLI/库"}</span></p></td>`,
        `      <td><p>${safePreviewUrl ? `<a href="${safePreviewUrl}">${safePreviewUrl}</a>` : "无独立 Web 界面（纯 CLI/后端库交付）"}</p></td>`,
        `      <td>${safePreviewUrl ? `<button action="OpenLink" src="${safePreviewUrl}">打开体验环境</button>` : '<p><span background-color="light-gray" text-color="gray">N/A</span></p>'}</td>`,
        "    </tr>",
        "  </tbody>",
        "</table>",
        markerEnd,
      ].join("\n");

      if (pattern.test(content)) {
        return content.replace(pattern, xmlBlock);
      }
      if (/^<title\b[^>]*>[\s\S]*?<\/title>/i.test(content.trim())) {
        return content.replace(
          /(<title\b[^>]*>[\s\S]*?<\/title>)/i,
          `$1\n${xmlBlock}`,
        );
      }
      return `${xmlBlock}\n${content}`;
    }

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

    if (pattern.test(content)) {
      return content.replace(pattern, block);
    }
    return `${block}\n\n${content}`;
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
