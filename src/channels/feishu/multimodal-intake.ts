import fs from "node:fs";
import path from "node:path";
import type { AgentRegistry } from "../../agents/registry.js";
import type { InboxEventRow } from "../../store/sqlite-store.js";

export type AttachmentKind = "image" | "file";

export interface InboundAttachmentRef {
  messageId: string;
  kind: AttachmentKind;
  fileKey?: string;
  fileName?: string;
  localPath?: string;
}

/**
 * Legacy alias retained for backward compatibility with existing callers/tests.
 */
export interface InboundImageRef {
  messageId: string;
  imageKey?: string;
  localPath?: string;
}

export type FeishuResourceDownloader = (
  ref: InboundAttachmentRef,
  destPath: string,
) => Promise<void>;

export interface MultimodalIntakeResult {
  localPaths: string[];
  summaryMarkdown: string;
  enrichedText: string;
}

const PLAIN_TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".log",
]);

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 64) || fallback;
}

function parseJsonRecord(rawContent: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(rawContent || "{}"));
  } catch {
    return null;
  }
}

function extractPostImageRefs(content: unknown[], messageId: string): InboundAttachmentRef[] {
  const refs: InboundAttachmentRef[] = [];
  for (const line of content) {
    if (!Array.isArray(line)) continue;
    for (const elRaw of line) {
      const el = asRecord(elRaw);
      if (el?.tag === "img" && typeof el.image_key === "string" && el.image_key.trim()) {
        refs.push({ messageId, kind: "image", fileKey: el.image_key.trim() });
      }
    }
  }
  return refs;
}

/**
 * Extracts all multimodal attachment references (images + post-embedded images + files such as PDF/TXT/MD/DOCX)
 * from a single Feishu message payload.
 */
export function extractFeishuAttachmentRefs(
  msgType: string,
  rawContent: string,
  messageId: string,
): InboundAttachmentRef[] {
  const obj = parseJsonRecord(rawContent);
  if (!obj) return [];

  if (msgType === "image" && typeof obj.image_key === "string" && obj.image_key.trim()) {
    return [{ messageId, kind: "image", fileKey: obj.image_key.trim() }];
  }

  if (msgType === "file" && typeof obj.file_key === "string" && obj.file_key.trim()) {
    return [
      {
        messageId,
        kind: "file",
        fileKey: obj.file_key.trim(),
        fileName: typeof obj.file_name === "string" ? obj.file_name.trim() : undefined,
      },
    ];
  }

  if (msgType === "post" && Array.isArray(obj.content)) {
    return extractPostImageRefs(obj.content, messageId);
  }

  return [];
}

/**
 * Extracts attachment refs from a raw Feishu WS event payload or replay body.
 */
export function extractAttachmentRefsFromRawEvent(
  raw: unknown,
  fallbackMessageId: string,
): InboundAttachmentRef[] {
  const rec = asRecord(raw);
  if (!rec) return [];

  const msg = asRecord(rec.message);
  if (msg) {
    return extractFeishuAttachmentRefs(
      String(msg.message_type || msg.msg_type || ""),
      String(msg.content || ""),
      String(msg.message_id || fallbackMessageId),
    );
  }

  const out: InboundAttachmentRef[] = [];
  if (Array.isArray(rec.attachments)) {
    for (const item of rec.attachments) {
      const a = asRecord(item);
      if (!a) continue;
      const kind: AttachmentKind = a.kind === "file" ? "file" : "image";
      if (typeof a.localPath === "string" || typeof a.fileKey === "string") {
        out.push({
          messageId: String(a.messageId || fallbackMessageId),
          kind,
          fileKey: typeof a.fileKey === "string" ? a.fileKey : undefined,
          fileName: typeof a.fileName === "string" ? a.fileName : undefined,
          localPath: typeof a.localPath === "string" ? a.localPath : undefined,
        });
      }
    }
  }
  if (Array.isArray(rec.images)) {
    for (const item of rec.images) {
      const img = asRecord(item);
      if (!img) continue;
      if (typeof img.localPath === "string" || typeof img.imageKey === "string") {
        out.push({
          messageId: String(img.messageId || fallbackMessageId),
          kind: "image",
          fileKey: typeof img.imageKey === "string" ? img.imageKey : undefined,
          localPath: typeof img.localPath === "string" ? img.localPath : undefined,
        });
      }
    }
  }
  return out;
}

export function extractAttachmentRefsFromInboxHistory(
  history: InboxEventRow[],
): InboundAttachmentRef[] {
  const refs: InboundAttachmentRef[] = [];
  for (const row of history) {
    if (!row.raw_json) continue;
    try {
      const parsed: unknown = JSON.parse(row.raw_json);
      refs.push(...extractAttachmentRefsFromRawEvent(parsed, row.message_id));
    } catch {
      // ignore
    }
  }
  return refs;
}

export function normalizeLegacyImageRefs(
  images?: InboundImageRef[],
): InboundAttachmentRef[] {
  if (!Array.isArray(images)) return [];
  return images.map((img) => ({
    messageId: img.messageId,
    kind: "image" as const,
    fileKey: img.imageKey,
    localPath: img.localPath,
  }));
}

export function deduplicateAttachmentRefs(
  refs: InboundAttachmentRef[],
): InboundAttachmentRef[] {
  const deduped: InboundAttachmentRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const k = ref.localPath
      ? `path:${ref.localPath}`
      : ref.fileKey
        ? `key:${ref.kind}:${ref.messageId}:${ref.fileKey}`
        : "";
    if (!k || seen.has(k)) continue;
    seen.add(k);
    deduped.push(ref);
  }
  return deduped;
}

/**
 * Computes a deterministic local destination filename inside `mediaDir` preserving extensions (e.g. `.pdf`, `.png`).
 */
export function buildAttachmentDestPath(
  ref: InboundAttachmentRef,
  mediaDir: string,
  index: number,
): string {
  const safeMsg = ref.messageId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-16) || "msg";
  const safeKey = (ref.fileKey || `att${index}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(-16);
  if (ref.kind === "file" && ref.fileName) {
    const ext = path.extname(ref.fileName).toLowerCase();
    const base = sanitizeFileSegment(path.basename(ref.fileName, ext), `file-${index}`);
    const safeExt = ext && /^[a-z0-9.]{1,10}$/i.test(ext) ? ext : ".bin";
    return path.join(mediaDir, `${safeMsg}-${safeKey}-${base}${safeExt}`);
  }
  const defaultExt = ref.kind === "image" ? ".png" : ".bin";
  return path.join(mediaDir, `${safeMsg}-${safeKey}${defaultExt}`);
}

/**
 * Copies downloaded inbound attachments into `<runWorkspaceDir>/inbound/` so downstream
 * Research & Development agents can always access them inside the task workspace.
 */
export function archiveAttachmentsIntoRunWorkspace(
  runWorkspaceDir: string,
  sourcePaths: string[],
  startIndex = 0,
): string[] {
  if (sourcePaths.length === 0) return [];
  const inboundDir = path.join(runWorkspaceDir, "inbound");
  fs.mkdirSync(inboundDir, { recursive: true });
  const archived: string[] = [];
  for (let i = 0; i < sourcePaths.length; i += 1) {
    const src = sourcePaths[i];
    if (!src || !fs.existsSync(src)) continue;
    const ext = path.extname(src) || ".png";
    const baseName = path.basename(src, ext);
    const shortName = sanitizeFileSegment(baseName, `attachment-${startIndex + i + 1}`).slice(0, 48);
    const dest = path.join(inboundDir, `${startIndex + i + 1}-${shortName}${ext}`);
    try {
      if (path.resolve(src) !== path.resolve(dest)) {
        fs.copyFileSync(src, dest);
      }
      archived.push(dest);
    } catch {
      archived.push(src);
    }
  }
  return archived;
}

/**
 * Parses clean user text from a Feishu message payload (returning "" for standalone image/file messages).
 */
export function parseFeishuMessageText(msgType: string, rawContent: string): string {
  try {
    const obj = asRecord(JSON.parse(rawContent || "{}"));
    if (!obj) return String(rawContent || "");
    if (msgType === "image" || msgType === "file") {
      return "";
    }
    if (msgType === "text" && typeof obj.text === "string") {
      return obj.text;
    }
    if (msgType === "post" && Array.isArray(obj.content)) {
      const titleLine =
        typeof obj.title === "string" && obj.title.trim() ? `${obj.title.trim()}\n` : "";
      const body = obj.content
        .map((line: unknown) =>
          Array.isArray(line)
            ? line
                .map((elRaw: unknown) => {
                  const el = asRecord(elRaw);
                  if (el?.tag === "img") return "";
                  return String(el?.text || el?.href || "");
                })
                .join("")
            : "",
        )
        .join("\n")
        .trim();
      return `${titleLine}${body}`.trim();
    }
    return JSON.stringify(obj);
  } catch {
    return String(rawContent || "");
  }
}

export const MULTIMODAL_OCR_RULES: string[] = [
  "1. 必须实际打开并仔细阅读下方每一个本地附件（图片与 PDF 请使用 `view_file` 读图/读文档，PDF 若页数较多可辅以 `pdftotext` / Python 解析），严禁盲猜或跳过读取；",
  "2. **OCR / 全文逐字提取**：完整、准确地转录图片或 PDF 中的所有文字、题目编号、数学公式、表格内容、图形标注与手写批注；",
  "3. **视觉结构理解**：简明描述图形、几何示意图、架构图或页面布局的关键结构关系；",
  "4. **参考答案/已有解法或现状识别**：明确标注附件中是否包含参考答案、标准解析、错误截图或修订要求；如有，原样摘录关键步骤并标出初步观察到的跳跃或疑点。",
];

export function describeAttachmentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) return "图片";
  if (ext === ".pdf") return "PDF 文档";
  if (PLAIN_TEXT_EXTS.has(ext)) return `文本文件 (${ext})`;
  return `附件文件 (${ext || "unknown"})`;
}

export function readInlineTextPreview(filePath: string, maxChars = 12_000): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!PLAIN_TEXT_EXTS.has(ext)) return null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 128 * 1024) return null;
    const text = fs.readFileSync(filePath, "utf8").trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n...(已截断)` : text;
  } catch {
    return null;
  }
}

/**
 * Runs SA-先知 unified multimodal understanding (Vision + OCR for images, PDF text/visual extraction,
 * and structured reading for attachments) so BOTH new tasks and rework prompts share identical intake quality.
 */
export async function understandInboundAttachments(params: {
  text: string;
  localPaths: string[];
  agents: AgentRegistry;
  workspaceRoot: string;
  label: string;
  timeoutMs?: number;
}): Promise<MultimodalIntakeResult> {
  const existingPaths = params.localPaths.filter((p) => Boolean(p && fs.existsSync(p)));
  const cleanText = params.text.trim();
  if (existingPaths.length === 0) {
    return {
      localPaths: [],
      summaryMarkdown: "",
      enrichedText: cleanText,
    };
  }

  const inlinePreviews: string[] = [];
  const fileEntries = existingPaths.map((p, idx) => {
    const kindLabel = describeAttachmentType(p);
    const preview = readInlineTextPreview(p);
    if (preview) {
      inlinePreviews.push(`### 附件 ${idx + 1}（${path.basename(p)}）文本摘录\n${preview}`);
    }
    return `${idx + 1}. [${kindLabel}] ${p}`;
  });

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort("multimodal intake timeout"),
    params.timeoutMs ?? 90_000,
  );
  timer.unref?.();

  let summaryMarkdown = "";
  try {
    const addDirs = Array.from(new Set(existingPaths.map((p) => path.dirname(p))));
    const res = await params.agents.getByRole("commander").run({
      label: params.label,
      systemPrompt: [
        "你是 SA-先知 的多模态附件理解与 OCR 提取模块（支持图片、PDF 及文本/文档附件）。",
        "硬性要求：",
        ...MULTIMODAL_OCR_RULES,
        "请输出结构清晰、简洁准确的中文多模态理解与 OCR 提取结果（供后续返工修订与下游团队直接消费）。",
      ].join("\n"),
      messages: [
        {
          role: "user",
          content: [
            cleanText ? `用户附带文字：\n${cleanText}` : "用户仅发送了附件，未附带文字。",
            `本地附件路径（共 ${existingPaths.length} 份，请逐一阅读并提取 OCR/正文与视觉信息）：\n${fileEntries.join("\n")}`,
            ...(inlinePreviews.length > 0 ? [inlinePreviews.join("\n\n")] : []),
          ].join("\n\n"),
        },
      ],
      workspaceDir: params.workspaceRoot,
      addDirs,
      signal: controller.signal,
    });
    summaryMarkdown = res.text.trim();
  } catch (err) {
    console.warn(
      `[MultimodalIntake] Understanding failed (${params.label}): ${err instanceof Error ? err.message : String(err)}`,
    );
    summaryMarkdown = [
      `（附件已存档至：${existingPaths.join("、")}，前置多模态提取异常，请下游角色直接打开原文件核验）`,
      ...(inlinePreviews.length > 0 ? inlinePreviews : []),
    ].join("\n\n");
  } finally {
    clearTimeout(timer);
  }

  const enrichedText = [
    cleanText || "请理解并处理附件中的内容",
    summaryMarkdown ? `[附件理解与 OCR 提取内容]\n${summaryMarkdown}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    localPaths: existingPaths,
    summaryMarkdown,
    enrichedText,
  };
}
