import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { killProcessGroup } from "../agents/harness.js";
import type { RoleName } from "../config/schema.js";
import type { HostSkillCatalog } from "../skills/host-skill-catalog.js";
import type { ContentPart, ToolDefinition } from "./model-types.js";

const execFileAsync = promisify(execFile);

export interface ToolPermissionScope {
  role: RoleName;
  workspaceDir: string;
  allowWrite: boolean;
  allowShell: boolean;
  scopedDocToken?: string;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  requiresWrite?: boolean;
  requiresShell?: boolean;
  execute: (
    input: Record<string, unknown>,
    scope: ToolPermissionScope,
    signal?: AbortSignal,
  ) => Promise<string | ContentPart[]>;
}

const READONLY_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--sort",
  "--format",
]);

const FORBIDDEN_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

/**
 * Deterministic read-only CLI guard allowing safe, zero-side-effect local prechecks
 * even for read-only roles (planner / reviewers / spec_writer).
 */
export function isSafeReadOnlyCommand(argv: string[]): boolean {
  if (argv.length === 0) return false;
  const joined = argv.join(" ");
  if (/[;&|`$<>]/.test(joined)) return false;

  const [bin, ...rest] = argv;
  if (bin === "whiteboard-cli" && rest.includes("--check")) {
    return true;
  }
  if (
    bin === "lark-cli" &&
    rest[0] === "docs" &&
    rest[1] === "+script" &&
    rest.includes("--command") &&
    rest.includes("parse")
  ) {
    return true;
  }
  if (bin === "git") {
    const sub = rest[0] ?? "";
    const subArgs = rest.slice(1);
    // Reject file-writing or repo-retargeting git flags
    if (
      subArgs.some(
        (a) =>
          a === "--output" ||
          a.startsWith("--output=") ||
          a === "-c" ||
          a === "--git-dir" ||
          a.startsWith("--git-dir=") ||
          a === "--work-tree" ||
          a.startsWith("--work-tree="),
      )
    ) {
      return false;
    }
    if (["status", "diff", "log", "show", "rev-parse"].includes(sub)) {
      return true;
    }
    if (sub === "branch") {
      // Only allow pure listing/inspection flags; reject creating/deleting/renaming branches
      return subArgs.every((a) => {
        if (!a.startsWith("-")) return false;
        const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
        return READONLY_BRANCH_FLAGS.has(flagName);
      });
    }
    return false;
  }
  if (bin === "ls" || bin === "rg" || bin === "grep" || bin === "wc") {
    return true;
  }
  if (bin === "find") {
    return !rest.some((a) => FORBIDDEN_FIND_FLAGS.has(a));
  }
  return false;
}

function realpathWithNearestAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.join(baseReal, ...missingSegments);
}

export function resolveInsideWorkspace(workspaceDir: string, targetPath: string): string {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, targetPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Access denied outside workspace ${root}: ${targetPath}`);
  }
  const realRoot = realpathWithNearestAncestor(root);
  const realTarget = realpathWithNearestAncestor(resolved);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error(`Access denied via symlink outside workspace ${realRoot}: ${targetPath}`);
  }
  return resolved;
}

export interface ToolPolicyFilter {
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly allowedSet?: Set<string>;
  private readonly skillCatalog?: HostSkillCatalog;
  private readonly deniedSet?: Set<string>;

  constructor(
    skillCatalog?: HostSkillCatalog,
    policy?: ToolPolicyFilter,
  ) {
    this.skillCatalog = skillCatalog;
    if (policy?.allowedTools && policy.allowedTools.length > 0) {
      this.allowedSet = new Set(policy.allowedTools);
    }
    if (policy?.deniedTools && policy.deniedTools.length > 0) {
      this.deniedSet = new Set(policy.deniedTools);
    }
    this.registerBuiltins();
  }

  register(tool: RegisteredTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  private isAllowedByPolicy(name: string): boolean {
    if (this.deniedSet?.has(name)) return false;
    if (this.allowedSet && !this.allowedSet.has(name)) return false;
    return true;
  }

  listForScope(scope: ToolPermissionScope): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const tool of this.tools.values()) {
      if (!this.isAllowedByPolicy(tool.definition.name)) continue;
      if (tool.requiresWrite && !scope.allowWrite) continue;
      if (tool.requiresShell && !scope.allowShell) continue;
      out.push(tool.definition);
    }
    return out;
  }

  async execute(
    name: string,
    input: Record<string, unknown>,
    scope: ToolPermissionScope,
    signal?: AbortSignal,
  ): Promise<string | ContentPart[]> {
    if (!this.isAllowedByPolicy(name)) {
      throw new Error(`Tool ${name} is denied by agent tool policy`);
    }
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (tool.requiresWrite && !scope.allowWrite) {
      throw new Error(`Role ${scope.role} does not have write permission for tool ${name}`);
    }
    if (tool.requiresShell && !scope.allowShell) {
      throw new Error(`Role ${scope.role} does not have shell permission for tool ${name}`);
    }
    return tool.execute(input, scope, signal);
  }

  private registerBuiltins(): void {
    this.register({
      definition: {
        name: "list_host_skills",
        description:
          "List all available authoritative host and workspace skills with realPath and updatedAt.",
        inputSchema: { type: "object", properties: {} },
      },
      execute: async () => {
        if (!this.skillCatalog) return "[]";
        return JSON.stringify(
          this.skillCatalog.listSkills().map((s) => ({
            name: s.name,
            description: s.description,
            realPath: s.realPath,
            updatedAt: s.updatedAt,
            references: s.references,
          })),
          null,
          2,
        );
      },
    });

    this.register({
      definition: {
        name: "read_host_skill",
        description: "Read SKILL.md or a reference file from an authoritative host skill.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            subPath: { type: "string" },
          },
          required: ["name"],
        },
      },
      execute: async (input) => {
        if (!this.skillCatalog) return "Skill catalog not configured.";
        const doc = this.skillCatalog.readSkillDocument(
          String(input.name || ""),
          input.subPath ? String(input.subPath) : "SKILL.md",
        );
        if (!doc) return `Skill document not found: ${String(input.name)}`;
        return doc.content;
      },
    });

    this.register({
      definition: {
        name: "read_workspace_file",
        description: "Read a UTF-8 text file inside the isolated task workspace.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      execute: async (input, scope) => {
        const abs = resolveInsideWorkspace(scope.workspaceDir, String(input.path || ""));
        return fs.readFileSync(abs, "utf8").slice(0, 65_536);
      },
    });

    this.register({
      definition: {
        name: "write_workspace_file",
        description: "Write a UTF-8 file inside the isolated task workspace.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
      requiresWrite: true,
      execute: async (input, scope) => {
        const abs = resolveInsideWorkspace(scope.workspaceDir, String(input.path || ""));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, String(input.content ?? ""), "utf8");
        return `Wrote ${abs}`;
      },
    });

    this.register({
      definition: {
        name: "run_readonly_cli",
        description:
          "Run a safe read-only precheck CLI (e.g. whiteboard-cli --check, lark-cli docs +script --command parse, git status/diff/log).",
        inputSchema: {
          type: "object",
          properties: {
            argv: { type: "array", items: { type: "string" } },
          },
          required: ["argv"],
        },
      },
      execute: async (input, scope, signal) => {
        const argv = Array.isArray(input.argv) ? input.argv.map(String) : [];
        if (!isSafeReadOnlyCommand(argv) || !argv[0]) {
          throw new Error(`Command rejected by read-only CLI guard: ${argv.join(" ")}`);
        }
        const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
          cwd: scope.workspaceDir,
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
          signal,
        });
        return `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.slice(0, 32_768);
      },
    });

    this.register({
      definition: {
        name: "inspect_workspace_image",
        description:
          "Load a PNG/JPG/WEBP image inside the task workspace as multimodal base64 content for visual self-inspection.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            note: { type: "string" },
          },
          required: ["path"],
        },
      },
      execute: async (input, scope) => {
        const abs = resolveInsideWorkspace(scope.workspaceDir, String(input.path || ""));
        const ext = path.extname(abs).toLowerCase();
        const mediaTypeMap: Record<
          string,
          "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        > = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".gif": "image/gif",
        };
        const mediaType = mediaTypeMap[ext];
        if (!mediaType) {
          throw new Error(`Unsupported image extension: ${ext}`);
        }
        const data = fs.readFileSync(abs);
        if (data.byteLength > 8 * 1024 * 1024) {
          throw new Error(`Image exceeds 8MB limit: ${data.byteLength} bytes`);
        }
        return [
          {
            type: "text",
            text: `Loaded workspace image ${path.relative(scope.workspaceDir, abs)} (${data.byteLength} bytes). ${input.note ? String(input.note) : ""}`.trim(),
          },
          {
            type: "image",
            mediaType,
            base64: data.toString("base64"),
          },
        ];
      },
    });

    this.register({
      definition: {
        name: "run_workspace_command",
        description:
          "Run a shell command inside the isolated task workspace (restricted to developer and scoped comment-edit roles).",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeoutMs: { type: "number" },
          },
          required: ["command"],
        },
      },
      requiresShell: true,
      execute: async (input, scope, signal) => {
        const cmd = String(input.command || "");
        const timeout = Math.min(300_000, Math.max(1000, Number(input.timeoutMs || 60_000)));
        return runDetachedShellCommand(cmd, scope.workspaceDir, timeout, signal);
      },
    });
  }
}

async function runDetachedShellCommand(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new Error("Command aborted before execution");
  }
  return new Promise<string>((resolve, reject) => {
    const child = spawn("bash", ["-lc", cmd], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let cancelKill: (() => void) | undefined;

    const triggerKill = () => {
      cancelKill?.();
      cancelKill = killProcessGroup(child.pid);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const MAX_CAPTURE = 65_536;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) {
        stdout += chunk.toString("utf8").slice(0, MAX_CAPTURE - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) {
        stderr += chunk.toString("utf8").slice(0, MAX_CAPTURE - stderr.length);
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      cancelKill?.();
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      cancelKill?.();
      signal?.removeEventListener("abort", onAbort);
      if (aborted) {
        reject(new Error("Command aborted"));
        return;
      }
      if (timedOut) {
        reject(new Error(`Command timed out after ${timeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `Command exited with code ${code}: ${(stderr || stdout).trim().slice(0, 500)}`,
          ),
        );
        return;
      }
      resolve(`${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.slice(0, 32_768));
    });
  });
}

export function defaultScopeForRole(
  role: RoleName,
  workspaceDir: string,
  opts?: { scopedDocToken?: string; commentEditMode?: boolean },
): ToolPermissionScope {
  const isDeveloper = role === "developer";
  const isCommentEdit = Boolean(opts?.commentEditMode && opts?.scopedDocToken);
  return {
    role,
    workspaceDir,
    allowWrite: isDeveloper || isCommentEdit,
    allowShell: isDeveloper || isCommentEdit,
    scopedDocToken: opts?.scopedDocToken,
  };
}
