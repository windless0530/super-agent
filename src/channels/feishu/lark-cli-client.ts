import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { RoleName, RuntimeConfig } from "../../config/schema.js";
import type { Semaphore } from "../../runtime/semaphore.js";
import type { SqliteStore } from "../../store/sqlite-store.js";
import {
  isFeishuXmlDocument,
  normalizePublishedDocContent,
} from "./feishu-doc-style.js";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 30 * 60 * 1000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export type DocFormat = "xml" | "markdown";
export type TaskDocType = "research" | "spec" | "acceptance";

export interface PublishedDocument {
  documentId: string;
  url: string;
  title: string;
  docFormat: DocFormat;
  usedUserFallback: boolean;
  ownerPermissionGranted?: boolean;
  ownerPermissionPerm?: "full_access" | "edit";
  diagnostic?: string;
}

export interface FeishuDocComment {
  commentId: string;
  userId: string;
  text: string;
  isSolved: boolean;
  createTime?: string;
}

export function detectDocFormat(content: string): DocFormat {
  return isFeishuXmlDocument(content) ? "xml" : "markdown";
}

export function formatTaskDocTitle(
  runId: string,
  docType: TaskDocType,
  projectName: string,
): string {
  const tag =
    docType === "research" ? "方案" : docType === "spec" ? "spec" : "验收";
  const normalized = projectName.replace(/\s+/g, " ").trim();
  const shortName =
    normalized.length > 48 ? normalized.slice(0, 48) : normalized;
  return `${runId} | ${tag} | ${shortName}`;
}

export function deriveTaskYearMonth(runId?: string, now = new Date()): string {
  if (runId) {
    const match = runId.match(/(?:^|[-_])(20\d{2})(0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:$|[-_])/);
    if (match) {
      return `${match[1]}-${match[2]}`;
    }
  }
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export function isPartialMediaPermissionError(output: string): boolean {
  return (
    output.includes("99991672") ||
    /drive:file:upload|media.*permission|无.*上传权限|permission denied.*media/i.test(
      output,
    )
  );
}

export type CliRunner = (
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

async function defaultLarkCliRunner(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("lark-cli", args, {
      cwd,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = asRecord(err);
    return {
      stdout: String(e?.stdout ?? ""),
      stderr: String(e?.stderr ?? (err instanceof Error ? err.message : "")),
      exitCode: Number(e?.code ?? 1),
    };
  }
}

export class LarkCliClient {
  private readonly monthFolderCache = new Map<string, CacheEntry<string>>();
  private readonly feedGroupIdCache = new Map<string, CacheEntry<string>>();
  private readonly config: RuntimeConfig;
  private readonly store: SqliteStore;
  private readonly runner: CliRunner;

  constructor(
    config: RuntimeConfig,
    store: SqliteStore,
    rawRunner: CliRunner = defaultLarkCliRunner,
    cliSemaphore?: Semaphore,
  ) {
    this.config = config;
    this.store = store;
    this.runner = cliSemaphore
      ? (args, cwd) => cliSemaphore.run(() => rawRunner(args, cwd))
      : rawRunner;
  }

  private getCached(map: Map<string, CacheEntry<string>>, key: string): string | undefined {
    const entry = map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  private setCached(map: Map<string, CacheEntry<string>>, key: string, value: string): void {
    map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  private profileArgs(role: RoleName): string[] {
    const profile = this.config.feishu.bots[role]?.lark_cli_profile;
    return profile ? ["--profile", profile] : [];
  }

  /**
   * Ensures `<drive_root_folder>/10-任务/YYYY-MM/` exists (reuses existing folders before creating;
   * derives `YYYY-MM` from `runId` when available, else current date).
   */
  async ensureMonthlyTaskFolder(
    role: RoleName,
    cwd: string,
    opts?: { runId?: string; now?: Date },
  ): Promise<string | undefined> {
    const rootFolder = this.config.feishu.drive_root_folder?.trim();
    if (!rootFolder) return undefined;

    const ym = deriveTaskYearMonth(opts?.runId, opts?.now ?? new Date());
    const cacheKey = `${rootFolder}/${ym}`;
    const cachedMonth = this.getCached(this.monthFolderCache, cacheKey);
    if (cachedMonth) {
      return cachedMonth;
    }

    const tasksCacheKey = `${rootFolder}/10-任务`;
    let tasksFolder = this.getCached(this.monthFolderCache, tasksCacheKey);
    if (!tasksFolder) {
      tasksFolder = await this.findOrCreateSubfolder(
        role,
        rootFolder,
        "10-任务",
        cwd,
      );
      if (tasksFolder) {
        this.setCached(this.monthFolderCache, tasksCacheKey, tasksFolder);
      }
    }
    if (!tasksFolder) return rootFolder;

    const monthFolder = await this.findOrCreateSubfolder(
      role,
      tasksFolder,
      ym,
      cwd,
    );
    const resolved = monthFolder || tasksFolder;
    this.setCached(this.monthFolderCache, cacheKey, resolved);
    return resolved;
  }

  private async findExistingSubfolder(
    role: RoleName,
    parentToken: string,
    name: string,
    cwd: string,
  ): Promise<string | undefined> {
    const identities: Array<{ profile: string[]; as: "bot" | "user" }> = [
      { profile: this.profileArgs(role), as: "bot" },
    ];
    if (this.config.feishu.enable_user_fallback_for_media) {
      identities.push({ profile: [], as: "user" });
    }

    for (const id of identities) {
      let pageToken = "";
      for (let page = 0; page < 5; page += 1) {
        const params: Record<string, unknown> = {
          folder_token: parentToken,
          page_size: 200,
        };
        if (pageToken) params.page_token = pageToken;

        const listRes = await this.runner(
          [
            ...id.profile,
            "drive",
            "files",
            "list",
            "--params",
            JSON.stringify(params),
            "--as",
            id.as,
            "--format",
            "json",
          ],
          cwd,
        );
        if (listRes.exitCode !== 0) break;
        try {
          const parsed = asRecord(JSON.parse(listRes.stdout));
          const dataObj = asRecord(parsed?.data);
          const filesRaw = dataObj?.files ?? parsed?.files;
          const files = Array.isArray(filesRaw) ? filesRaw : [];
          const hit = files.find((f) => {
            const rec = asRecord(f);
            return Boolean(rec && rec.type === "folder" && String(rec.name || "").trim() === name);
          });
          const hitRec = asRecord(hit);
          if (hitRec?.token) {
            return String(hitRec.token);
          }
          if (!dataObj?.has_more || !dataObj?.next_page_token) {
            break;
          }
          pageToken = String(dataObj.next_page_token);
        } catch {
          break;
        }
      }
    }
    return undefined;
  }

  private async findOrCreateSubfolder(
    role: RoleName,
    parentToken: string,
    name: string,
    cwd: string,
  ): Promise<string | undefined> {
    const existing = await this.findExistingSubfolder(role, parentToken, name, cwd);
    if (existing) return existing;

    const createRes = await this.runner(
      [
        ...this.profileArgs(role),
        "drive",
        "+create-folder",
        "--folder-token",
        parentToken,
        "--name",
        name,
        "--as",
        "bot",
        "--format",
        "json",
      ],
      cwd,
    );
    const botToken = extractJsonField(createRes.stdout, [
      "folder_token",
      "token",
      "node_token",
    ]);
    if (botToken) return botToken;

    if (this.config.feishu.enable_user_fallback_for_media) {
      const userRes = await this.runner(
        [
          "drive",
          "+create-folder",
          "--folder-token",
          parentToken,
          "--name",
          name,
          "--as",
          "user",
          "--format",
          "json",
        ],
        cwd,
      );
      const userToken = extractJsonField(userRes.stdout, [
        "folder_token",
        "token",
        "node_token",
      ]);
      if (userToken) return userToken;
    }

    return undefined;
  }

  /**
   * Publishes or updates (in-place!) a task document with:
   * - Automatic XML vs Markdown detection
   * - Task workspace `cwd` passthrough for `@./` local SVG/PNG/HTML assets
   * - Personal edition tolerance (never calls enterprise secure-label APIs on personal edition)
   * - Partial media permission failure (99991672): preserves stdout+stderr AND updates SAME document_id with `--as user` (NEVER creates a duplicate doc!)
   */
  async publishOrUpdateTaskDocument(params: {
    runId: string;
    projectName: string;
    docType: TaskDocType;
    authorRole: RoleName;
    content: string;
    workspaceDir: string;
    requesterUnionId?: string | null;
    requesterChatId?: string | null;
  }): Promise<PublishedDocument> {
    const title = formatTaskDocTitle(
      params.runId,
      params.docType,
      params.projectName,
    );
    const normalized = normalizePublishedDocContent(params.content, title);
    const docFormat = normalized.format;
    const existing = this.store.findDocumentBindingByRunAndType(
      params.runId,
      params.docType,
    );

    const contentFile = path.join(
      params.workspaceDir,
      `.publish-${params.docType}.${docFormat === "xml" ? "xml" : "md"}`,
    );
    fs.writeFileSync(contentFile, normalized.content, "utf8");

    let documentId = existing?.file_token || "";
    let url = existing?.url || "";
    let usedUserFallback = false;
    let diagnostic = "";

    if (documentId) {
      // Update existing document in-place
      const updateRes = await this.runUpdateDoc(
        params.authorRole,
        documentId,
        contentFile,
        docFormat,
        "bot",
        params.workspaceDir,
      );
      const combined = `${updateRes.stdout}\n${updateRes.stderr}`;
      if (
        (updateRes.exitCode !== 0 || isPartialMediaPermissionError(combined)) &&
        this.config.feishu.enable_user_fallback_for_media
      ) {
        diagnostic = combined.slice(0, 2000);
        const fallbackRes = await this.runUpdateDoc(
          params.authorRole,
          documentId,
          contentFile,
          docFormat,
          "user",
          params.workspaceDir,
        );
        usedUserFallback = true;
        if (fallbackRes.exitCode !== 0) {
          diagnostic += `\n[user fallback failed]: ${fallbackRes.stderr.slice(0, 1000)}`;
        }
      }
    } else {
      // Create new document in monthly folder
      const folderToken = await this.ensureMonthlyTaskFolder(
        params.authorRole,
        params.workspaceDir,
        { runId: params.runId },
      );
      const createArgs = [
        ...this.profileArgs(params.authorRole),
        "docs",
        "+create",
        "--title",
        title,
        "--doc-format",
        docFormat,
        "--content",
        `@${contentFile}`,
        "--as",
        "bot",
      ];
      if (folderToken) {
        createArgs.push("--parent-token", folderToken);
      }

      const createRes = await this.runner(createArgs, params.workspaceDir);
      const combined = `${createRes.stdout}\n${createRes.stderr}`;
      documentId =
        extractJsonField(createRes.stdout, ["document_id", "doc_token", "token"]) ||
        "";
      url =
        extractJsonField(createRes.stdout, ["url", "doc_url"]) ||
        (documentId ? `https://feishu.cn/docx/${documentId}` : "");

      // Critical rule: if document WAS created by bot, but media upload partially failed (99991672),
      // DO NOT create a second document! Retry in-place on the SAME documentId with `--as user`.
      if (
        documentId &&
        (createRes.exitCode !== 0 || isPartialMediaPermissionError(combined)) &&
        this.config.feishu.enable_user_fallback_for_media
      ) {
        diagnostic = combined.slice(0, 2000);
        usedUserFallback = true;
        await this.runUpdateDoc(
          params.authorRole,
          documentId,
          contentFile,
          docFormat,
          "user",
          params.workspaceDir,
        );
      } else if (!documentId && this.config.feishu.enable_user_fallback_for_media) {
        // Creation itself failed under bot -> fallback to user identity once
        diagnostic = combined.slice(0, 2000);
        const userArgs = createArgs.map((a, idx) =>
          idx > 0 && createArgs[idx - 1] === "--as" ? "user" : a,
        );
        const userRes = await this.runner(userArgs, params.workspaceDir);
        usedUserFallback = true;
        documentId =
          extractJsonField(userRes.stdout, ["document_id", "doc_token", "token"]) ||
          "";
        url =
          extractJsonField(userRes.stdout, ["url", "doc_url"]) ||
          (documentId ? `https://feishu.cn/docx/${documentId}` : "");
      }
    }

    let ownerPermissionGranted = false;
    let ownerPermissionPerm: "full_access" | "edit" | undefined;

    if (documentId) {
      this.store.upsertDocumentBinding({
        file_token: documentId,
        run_id: params.runId,
        doc_type: params.docType,
        author_role: params.authorRole,
        title,
        url,
      });

      const permRes = await this.grantOwnerEditPermission({
        role: params.authorRole,
        documentId,
        cwd: params.workspaceDir,
      });
      ownerPermissionGranted = permRes.ok;
      ownerPermissionPerm = permRes.perm;
      if (!permRes.ok && permRes.diagnostic) {
        diagnostic = [diagnostic, `[owner perm warn]: ${permRes.diagnostic}`]
          .filter(Boolean)
          .join("\n");
      }

      // If task was requested by a non-owner user (e.g. external member in Route B group),
      // grant collaborator edit permission using Owner's `--as user` identity (fallback to openchat).
      const ownerUnionId = this.config.feishu.owner_union_id?.trim();
      const reqUnion = params.requesterUnionId?.trim();
      if (reqUnion && reqUnion !== ownerUnionId) {
        const reqPerm = await this.grantCollaboratorEditPermission({
          documentId,
          cwd: params.workspaceDir,
          requesterUnionId: reqUnion,
          requesterChatId: params.requesterChatId,
        });
        if (!reqPerm.ok && reqPerm.diagnostic) {
          diagnostic = [diagnostic, `[requester perm warn]: ${reqPerm.diagnostic}`]
            .filter(Boolean)
            .join("\n");
        }
      }
    }

    return {
      documentId,
      url,
      title,
      docFormat,
      usedUserFallback,
      ownerPermissionGranted,
      ownerPermissionPerm,
      diagnostic: diagnostic || undefined,
    };
  }

  /**
   * Grants the configured Owner edit/full_access permission on any produced Feishu docx.
   * Prefers cross-app `unionid` so all 6 worker bots can grant permission without hitting 99992361.
   * Tries `full_access` first (edit + manage + share), gracefully falling back to `edit`.
   */
  async grantOwnerEditPermission(params: {
    role: RoleName;
    documentId: string;
    cwd: string;
    preferredPerm?: "full_access" | "edit";
  }): Promise<{
    ok: boolean;
    perm?: "full_access" | "edit";
    diagnostic?: string;
  }> {
    const ownerUnionId = this.config.feishu.owner_union_id?.trim();
    const ownerOpenId = this.config.feishu.owner_open_id?.trim();
    const memberId = ownerUnionId || ownerOpenId;
    const memberType = ownerUnionId ? "unionid" : "openid";

    if (!params.documentId || !memberId) {
      return { ok: false, diagnostic: "missing documentId or owner id" };
    }

    const permsToTry: Array<"full_access" | "edit"> =
      params.preferredPerm === "edit"
        ? ["edit"]
        : ["full_access", "edit"];

    let lastDiag = "";
    for (const perm of permsToTry) {
      const res = await this.runner(
        [
          ...this.profileArgs(params.role),
          "drive",
          "+member-add",
          "--token",
          params.documentId,
          "--type",
          "docx",
          "--member-id",
          memberId,
          "--member-type",
          memberType,
          "--perm",
          perm,
          "--as",
          "bot",
          "--yes",
        ],
        params.cwd,
      );
      if (res.exitCode === 0) {
        return { ok: true, perm };
      }
      lastDiag = `${res.stdout} ${res.stderr}`.trim().slice(0, 300);
    }

    return { ok: false, diagnostic: lastDiag };
  }

  /**
   * Grants a non-owner requester (including external contacts in Route B groups) `edit` access
   * to a task document using the Owner's `--as user` identity:
   * 1. Try direct `unionid` collaborator grant;
   * 2. Fallback to `openchat` collaborator grant for the shared intake group.
   */
  async grantCollaboratorEditPermission(params: {
    documentId: string;
    cwd: string;
    requesterUnionId?: string | null;
    requesterChatId?: string | null;
  }): Promise<{ ok: boolean; via?: "unionid" | "openchat"; diagnostic?: string }> {
    const attempts: Array<{ via: "unionid" | "openchat"; memberId: string }> = [];
    if (params.requesterUnionId?.trim()) {
      attempts.push({ via: "unionid", memberId: params.requesterUnionId.trim() });
    }
    if (params.requesterChatId?.trim()) {
      attempts.push({ via: "openchat", memberId: params.requesterChatId.trim() });
    }
    let lastDiag = "";
    for (const att of attempts) {
      const res = await this.runner(
        [
          "drive",
          "+member-add",
          "--token",
          params.documentId,
          "--type",
          "docx",
          "--member-id",
          att.memberId,
          "--member-type",
          att.via,
          "--perm",
          "edit",
          "--as",
          "user",
          "--yes",
        ],
        params.cwd,
      );
      if (res.exitCode === 0) {
        return { ok: true, via: att.via };
      }
      lastDiag = `${res.stdout} ${res.stderr}`.trim().slice(0, 300);
    }
    return { ok: false, diagnostic: lastDiag || "no requester identifier provided" };
  }

  private async runUpdateDoc(
    role: RoleName,
    documentId: string,
    contentFile: string,
    docFormat: DocFormat,
    asIdentity: "bot" | "user",
    cwd: string,
  ) {
    return this.runner(
      [
        ...this.profileArgs(role),
        "docs",
        "+update",
        "--doc",
        documentId,
        "--command",
        "overwrite",
        "--doc-format",
        docFormat,
        "--content",
        `@${contentFile}`,
        "--as",
        asIdentity,
      ],
      cwd,
    );
  }

  async fetchDocumentContent(
    role: RoleName,
    documentId: string,
    cwd: string,
  ): Promise<string> {
    const res = await this.runner(
      [...this.profileArgs(role), "docs", "+fetch", "--doc", documentId, "--as", "bot"],
      cwd,
    );
    if (res.exitCode === 0) return res.stdout;
    if (this.config.feishu.enable_user_fallback_for_media) {
      const u = await this.runner(
        [...this.profileArgs(role), "docs", "+fetch", "--doc", documentId, "--as", "user"],
        cwd,
      );
      if (u.exitCode === 0) return u.stdout;
    }
    throw new Error(`Failed to fetch doc ${documentId}: ${res.stderr.slice(0, 400)}`);
  }

  async listUnresolvedComments(
    role: RoleName,
    fileToken: string,
    cwd: string,
  ): Promise<FeishuDocComment[]> {
    const res = await this.runner(
      [
        ...this.profileArgs(role),
        "drive",
        "+list-comments",
        "--token",
        fileToken,
        "--type",
        "docx",
        "--solved-status",
        "false",
        "--as",
        "bot",
      ],
      cwd,
    );
    if (res.exitCode !== 0) return [];
    try {
      const parsedRaw: unknown = JSON.parse(res.stdout);
      const parsed = asRecord(parsedRaw);
      const dataObj = asRecord(parsed?.data);
      const itemsRaw = dataObj?.items ?? parsed?.items ?? (Array.isArray(parsedRaw) ? parsedRaw : []);
      const items = Array.isArray(itemsRaw) ? itemsRaw : [];
      return items
        .map((raw) => asRecord(raw))
        .filter((it): it is Record<string, unknown> => Boolean(it && !it.is_solved))
        .map((it): FeishuDocComment => ({
          commentId: String(it.comment_id || it.id || ""),
          userId: String(it.user_id || it.sender_id || ""),
          text: extractCommentText(it),
          isSolved: Boolean(it.is_solved),
          createTime: it.create_time ? String(it.create_time) : undefined,
        }))
        .filter((c) => Boolean(c.commentId && c.text));
    } catch {
      return [];
    }
  }

  async replyToComment(
    role: RoleName,
    fileToken: string,
    commentId: string,
    text: string,
    cwd: string,
  ): Promise<boolean> {
    const contentJson = JSON.stringify([{ type: "text", text }]);
    const res = await this.runner(
      [
        ...this.profileArgs(role),
        "drive",
        "+add-reply",
        "--token",
        fileToken,
        "--type",
        "docx",
        "--comment-id",
        commentId,
        "--content",
        contentJson,
        "--as",
        "bot",
      ],
      cwd,
    );
    return res.exitCode === 0;
  }

  /**
   * Attempts to invite worker bots into a topic group using `--as user` (bypasses Feishu 230003
   * cross-app bot-to-bot invitation restriction when user OAuth token is logged in via `lark-cli auth login`).
   */
  async inviteBotsAsUser(
    chatId: string,
    botAppIds: string[],
    cwd: string,
  ): Promise<{ ok: boolean; invitedCount: number; diagnostic?: string }> {
    if (botAppIds.length === 0) return { ok: true, invitedCount: 0 };
    const res = await this.runner(
      [
        "im",
        "chat.members",
        "create",
        "--params",
        JSON.stringify({
          chat_id: chatId,
          member_id_type: "app_id",
          succeed_type: 1,
        }),
        "--data",
        JSON.stringify({ id_list: botAppIds }),
        "--as",
        "user",
      ],
      cwd,
    );
    if (res.exitCode === 0) {
      return { ok: true, invitedCount: botAppIds.length };
    }
    return {
      ok: false,
      invitedCount: 0,
      diagnostic: `${res.stdout} ${res.stderr}`.trim().slice(0, 300),
    };
  }

  /**
   * Attempts to invite a requester (including an external contact) into an external topic group
   * using commander's `--profile sa-router --as user` identity (falls back to default profile).
   */
  async inviteUserToChatAsUser(
    chatId: string,
    memberId: string,
    memberIdType: "union_id" | "open_id",
    cwd: string,
  ): Promise<{ ok: boolean; diagnostic?: string }> {
    if (!chatId || !memberId) return { ok: false, diagnostic: "missing chatId or memberId" };
    const profileSets: string[][] = [this.profileArgs("commander"), []];
    let lastDiag = "";
    for (const pArgs of profileSets) {
      const res = await this.runner(
        [
          ...pArgs,
          "im",
          "chat.members",
          "create",
          "--params",
          JSON.stringify({
            chat_id: chatId,
            member_id_type: memberIdType,
            succeed_type: 1,
          }),
          "--data",
          JSON.stringify({ id_list: [memberId] }),
          "--as",
          "user",
        ],
        cwd,
      );
      if (res.exitCode === 0) {
        try {
          const parsed = asRecord(JSON.parse(res.stdout));
          const data = asRecord(parsed?.data);
          const invalid = Array.isArray(data?.invalid_id_list) ? data.invalid_id_list : [];
          if (invalid.length === 0) {
            return { ok: true };
          }
          lastDiag = `invalid_id_list=${JSON.stringify(invalid)}`;
        } catch {
          return { ok: true };
        }
      } else {
        lastDiag = `${res.stdout} ${res.stderr}`.trim().slice(0, 300);
      }
    }
    return { ok: false, diagnostic: lastDiag };
  }

  /**
   * Resolves a Feishu Feed Group (标签) ID (`ofg_xxx`) by display name via
   * `lark-cli im +feed-group-list --page-all --format json --as user`, with in-memory caching.
   */
  async resolveFeedGroupIdByName(
    labelName: string,
    cwd: string,
    forceRefresh = false,
  ): Promise<string | null> {
    const target = labelName.trim();
    if (!target) return null;
    if (!forceRefresh) {
      const cachedId = this.getCached(this.feedGroupIdCache, target);
      if (cachedId) return cachedId;
    }

    const res = await this.runner(
      ["im", "+feed-group-list", "--page-all", "--format", "json", "--as", "user"],
      cwd,
    );
    if (res.exitCode !== 0) {
      this.feedGroupIdCache.delete(target);
      return null;
    }

    try {
      const parsedRaw: unknown = JSON.parse(res.stdout);
      const parsed = asRecord(parsedRaw);
      const dataObj = asRecord(parsed?.data);
      const groupsRaw =
        dataObj?.groups ?? parsed?.groups ?? (Array.isArray(parsedRaw) ? parsedRaw : []);
      const groups = Array.isArray(groupsRaw) ? groupsRaw : [];

      const normalize = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
      const targetNorm = normalize(target);

      let matchedId: string | null = null;
      for (const gRaw of groups) {
        const g = asRecord(gRaw);
        const name = String(g?.name || "").trim();
        const gid = String(g?.group_id || g?.feed_group_id || "").trim();
        if (!name || !gid) continue;
        this.setCached(this.feedGroupIdCache, name, gid);
        if (name === target || normalize(name) === targetNorm) {
          matchedId = gid;
        }
      }
      if (matchedId) {
        this.setCached(this.feedGroupIdCache, target, matchedId);
      }
      return matchedId;
    } catch {
      return null;
    }
  }

  /**
   * Tags a Feishu chat (`oc_xxx`) into an existing Feed Group (e.g. "Super Agent | 方案" / "Super Agent | 研发")
   * via `lark-cli im feed.groups batch_add_item --as user`.
   */
  async assignChatToFeedGroupByName(
    chatId: string,
    labelName: string,
    cwd: string,
  ): Promise<{
    ok: boolean;
    feedGroupId?: string;
    skipped?: boolean;
    diagnostic?: string;
  }> {
    const target = labelName.trim();
    if (!chatId || !target) return { ok: false, skipped: true };

    const feedGroupId = await this.resolveFeedGroupIdByName(target, cwd);
    if (!feedGroupId) {
      return {
        ok: false,
        diagnostic: `未找到标签 "${target}" 或未完成 lark-cli --as user 授权（请执行 lark-cli auth login --scope "im:feed_group_v1:read im:feed_group_v1:write"）`,
      };
    }

    const res = await this.runner(
      [
        "im",
        "feed.groups",
        "batch_add_item",
        "--as",
        "user",
        "--params",
        JSON.stringify({ feed_group_id: feedGroupId }),
        "--data",
        JSON.stringify({
          items: [{ feed_id: chatId, feed_type: "chat" }],
        }),
      ],
      cwd,
    );

    if (res.exitCode !== 0) {
      return {
        ok: false,
        feedGroupId,
        diagnostic: `${res.stdout} ${res.stderr}`.trim().slice(0, 300),
      };
    }

    try {
      const parsed = JSON.parse(res.stdout || "{}");
      const failed = parsed?.data?.failed_items || parsed?.failed_items || [];
      if (Array.isArray(failed) && failed.length > 0) {
        return {
          ok: false,
          feedGroupId,
          diagnostic: JSON.stringify(failed).slice(0, 300),
        };
      }
    } catch {
      // empty or non-JSON success body
    }

    return { ok: true, feedGroupId };
  }

  /**
   * Uses `lark-cli` (`im +messages-mget` / `im +chat-messages-list`) to resolve the official
   * Feishu AppLink (`message_app_link` / `chat_app_link`) that opens Feishu directly at the
   * exact thread (`omt_xxx`) or topic group (`oc_xxx`).
   */
  async resolveFeishuAppLink(params: {
    target: "thread" | "group";
    chatId?: string | null;
    rootMessageId?: string | null;
    cwd: string;
  }): Promise<{
    ok: boolean;
    url: string;
    source: "lark_cli" | "fallback";
    threadId?: string;
    diagnostic?: string;
  }> {
    const fallbackChatUrl = params.chatId
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(params.chatId)}`
      : "";

    if (params.target === "thread" && params.rootMessageId) {
      const res = await this.runner(
        [
          "im",
          "+messages-mget",
          "--message-ids",
          params.rootMessageId,
          "--as",
          "user",
          "--format",
          "json",
        ],
        params.cwd,
      );
      if (res.exitCode === 0) {
        try {
          const parsed = JSON.parse(res.stdout);
          const msg = parsed?.data?.messages?.[0];
          if (msg?.message_app_link) {
            return {
              ok: true,
              url: String(msg.message_app_link),
              source: "lark_cli",
              threadId: msg.thread_id ? String(msg.thread_id) : undefined,
            };
          }
        } catch {
          // fall through
        }
      }
      return {
        ok: Boolean(fallbackChatUrl),
        url: fallbackChatUrl,
        source: "fallback",
        diagnostic: `${res.stdout} ${res.stderr}`.trim().slice(0, 200) || undefined,
      };
    }

    if (params.target === "group" && params.chatId) {
      const res = await this.runner(
        [
          "im",
          "+chat-messages-list",
          "--chat-id",
          params.chatId,
          "--page-size",
          "1",
          "--as",
          "user",
          "--format",
          "json",
        ],
        params.cwd,
      );
      if (res.exitCode === 0) {
        try {
          const parsed = JSON.parse(res.stdout);
          const msg = parsed?.data?.messages?.[0];
          if (msg?.message_app_link) {
            return {
              ok: true,
              url: String(msg.message_app_link),
              source: "lark_cli",
              threadId: msg.thread_id ? String(msg.thread_id) : undefined,
            };
          }
        } catch {
          // fall through
        }
      }
      return {
        ok: Boolean(fallbackChatUrl),
        url: fallbackChatUrl,
        source: "fallback",
        diagnostic: `${res.stdout} ${res.stderr}`.trim().slice(0, 200) || undefined,
      };
    }

    return { ok: false, url: "", source: "fallback", diagnostic: "missing chatId/rootMessageId" };
  }
}

function extractCommentText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text.trim();
  const replyList = asRecord(item.reply_list);
  const replies = Array.isArray(replyList?.replies) ? replyList.replies : [];
  if (replies.length > 0) {
    const first = asRecord(replies[0]);
    const content = asRecord(first?.content);
    const elements = Array.isArray(content?.elements) ? content.elements : [];
    if (elements.length > 0) {
      return elements
        .map((elRaw) => {
          const el = asRecord(elRaw);
          const textRun = asRecord(el?.text_run);
          return String(textRun?.text ?? el?.text ?? "");
        })
        .join("")
        .trim();
    }
  }
  return "";
}

function extractJsonField(raw: string, keys: string[]): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const search = (obj: unknown): string | null => {
      if (!obj || typeof obj !== "object") return null;
      if (Array.isArray(obj)) {
        for (const item of obj) {
          const hit = search(item);
          if (hit) return hit;
        }
        return null;
      }
      const rec = obj as Record<string, unknown>;
      for (const k of keys) {
        const val = rec[k];
        if (typeof val === "string" && val.trim()) return val.trim();
      }
      for (const val of Object.values(rec)) {
        const hit = search(val);
        if (hit) return hit;
      }
      return null;
    };
    const found = search(parsed);
    if (found) return found;
  } catch {
    // fallback regex
  }
  for (const k of keys) {
    const m = raw.match(new RegExp(`"${k}"\\s*:\\s*"([^"]+)"`));
    if (m?.[1]) return m[1];
  }
  return null;
}
