import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import type { RuntimeConfig } from "../config/schema.js";

const execFileAsync = promisify(execFile);

export interface ProvisionedRepo {
  repoUrl: string;
  repoName: string;
  repoDir: string;
  branchName: string;
}

export interface RepoProvisionOutcome {
  ok: boolean;
  repo?: ProvisionedRepo;
  needsInteractiveSetup?: boolean;
  reason?: string;
}

export function parseRepoSpec(
  rawSpec: string,
  gitCfg: RuntimeConfig["git"],
): { cloneUrl: string; repoName: string; webBaseUrl: string } | null {
  const trimmed = rawSpec.trim();
  if (!trimmed) return null;

  // Match full SSH or HTTPS git URL
  const urlMatch = trimmed.match(
    /(git@[^:\s]+:[^\s]+?\.git|git@[^:\s]+:[^\s]+|https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/?#]+)/i,
  );
  if (urlMatch?.[1]) {
    const rawUrl = urlMatch[1].replace(/[.,;)]+$/, "");
    const clean = rawUrl.replace(/\.git$/, "");
    const parts = clean.split(/[/:]/).filter(Boolean);
    const repoName = parts[parts.length - 1] || "repo";
    const webBaseUrl = convertToWebUrl(rawUrl, gitCfg);
    return { cloneUrl: rawUrl, repoName, webBaseUrl };
  }

  // Match owner/repo shorthand
  const shortMatch = trimmed.match(/\b([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)\b/);
  if (shortMatch?.[1] && shortMatch[2]) {
    const owner = shortMatch[1];
    const repo = shortMatch[2].replace(/\.git$/, "");
    const host =
      gitCfg.platform === "gitlab"
        ? "gitlab.com"
        : gitCfg.platform === "gitee"
          ? "gitee.com"
          : "github.com";
    const cloneUrl =
      gitCfg.auth_mode === "ssh"
        ? `git@${host}:${owner}/${repo}.git`
        : `https://${host}/${owner}/${repo}.git`;
    return {
      cloneUrl,
      repoName: repo,
      webBaseUrl: `https://${host}/${owner}/${repo}`,
    };
  }

  return null;
}

export function convertToWebUrl(
  repoUrl: string,
  gitCfg: RuntimeConfig["git"],
): string {
  if (gitCfg.custom_web_base_url) {
    return gitCfg.custom_web_base_url.replace(/\/+$/, "");
  }
  const ssh = repoUrl.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (ssh) {
    return `https://${ssh[1]}/${ssh[2]}`;
  }
  return repoUrl.replace(/\.git$/, "").replace(/\/+$/, "");
}

export function extractRepoHintFromText(text: string): string | null {
  const explicit = text.match(
    /(?:repo|仓库|代码仓|repository)\s*[:：=]\s*([^\s,，。;；]+)/i,
  );
  if (explicit?.[1]) return explicit[1].trim();
  const gitUrl = text.match(
    /(git@[^:\s]+:[^\s]+|https?:\/\/(?:github\.com|gitlab\.com|gitee\.com)\/[^\s/]+\/[^\s/?#]+)/i,
  );
  if (gitUrl?.[1]) return gitUrl[1].trim();
  return null;
}

export class RepoProvisioner {
  private readonly config: RuntimeConfig;

  constructor(config: RuntimeConfig) {
    this.config = config;
  }

  getTaskWorkspaceDir(runId: string): string {
    const dir = path.join(this.config.server.workspace_root, runId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async provisionRepo(params: {
    runId: string;
    repoHint?: string | null;
  }): Promise<RepoProvisionOutcome> {
    const workspaceDir = this.getTaskWorkspaceDir(params.runId);
    const devRoot = path.join(workspaceDir, ".dev");
    fs.mkdirSync(devRoot, { recursive: true });

    if (!params.repoHint) {
      return {
        ok: false,
        needsInteractiveSetup: true,
        reason: "未指定目标代码仓库地址（请回复 Git 仓库 URL 或 owner/repo，例如 windless0530/my-repo）。",
      };
    }

    const parsed = parseRepoSpec(params.repoHint, this.config.git);
    if (!parsed) {
      return {
        ok: false,
        needsInteractiveSetup: true,
        reason: `无法解析仓库路径 "${params.repoHint}"，请提供合法的 Git URL 或 owner/repo。`,
      };
    }

    const repoDir = path.join(devRoot, parsed.repoName);
    const branchName = `${this.config.git.branch_prefix}${params.runId}`;

    try {
      if (!fs.existsSync(path.join(repoDir, ".git"))) {
        if (fs.existsSync(repoDir)) {
          fs.rmSync(repoDir, { recursive: true, force: true });
        }
        await execFileAsync("git", ["clone", parsed.cloneUrl, repoDir], {
          timeout: 120_000,
        });
      } else {
        await execFileAsync("git", ["fetch", "--all", "--prune"], {
          cwd: repoDir,
          timeout: 60_000,
        });
      }

      await this.ensureTaskBranch(repoDir, branchName, params.runId);

      return {
        ok: true,
        repo: {
          repoUrl: parsed.cloneUrl,
          repoName: parsed.repoName,
          repoDir,
          branchName,
        },
      };
    } catch (err) {
      return {
        ok: false,
        needsInteractiveSetup: true,
        reason: `拉取或初始化仓库失败 (${parsed.cloneUrl}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async ensureTaskBranch(
    repoDir: string,
    branchName: string,
    runId: string,
  ): Promise<string> {
    if (!branchName.includes(runId)) {
      throw new Error(`Branch ${branchName} must include runId ${runId}`);
    }
    if (this.config.git.protected_branches.includes(branchName)) {
      throw new Error(`Refusing to use protected branch ${branchName}`);
    }

    const { stdout: currentRaw } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: repoDir },
    ).catch(() => ({ stdout: "" }));
    const current = currentRaw.trim();
    if (current === branchName) return branchName;

    // Check if branch already exists locally
    const existsLocal = await execFileAsync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      { cwd: repoDir },
    )
      .then(() => true)
      .catch(() => false);

    if (existsLocal) {
      await execFileAsync("git", ["checkout", branchName], { cwd: repoDir });
    } else {
      await execFileAsync("git", ["checkout", "-b", branchName], { cwd: repoDir });
    }
    return branchName;
  }

  async allocatePreviewPort(): Promise<number> {
    const min = this.config.server.preview_port_min;
    const max = this.config.server.preview_port_max;
    for (let port = min; port <= max; port += 1) {
      if (port === this.config.server.port) continue;
      const free = await isPortAvailable(port);
      if (free) return port;
    }
    throw new Error(`No free preview port available in range ${min}-${max}`);
  }

  formatPreviewUrl(port: number): string {
    return this.config.server.preview_url_template.replace("{port}", String(port));
  }
}

async function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "0.0.0.0");
  });
}
