export type DocStyleContext = "research" | "spec" | "acceptance" | "comment_edit";

const FEISHU_XML_ROOT_TAG_RE =
  /^<(?:title|docx|document|doc|section|page|heading|paragraph|callout|grid|table|whiteboard|html5-block|blockquote|h[1-9]|p|ul|ol|hr|checkbox)\b/i;

const FEISHU_XML_BLOCK_ANYWHERE_RE =
  /<(?:title|callout|grid|whiteboard|html5-block|h[1-6]\s+seq=["']auto["'])\b/i;

/**
 * Escapes raw text for safe insertion inside Feishu Docx XML text nodes / attributes.
 */
export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Unwraps outer ```xml ... ``` or ```markdown ... ``` code fences when an LLM wraps
 * the entire document in a single fenced block.
 */
export function unwrapOuterCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:xml|html|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (match?.[1]) {
    return match[1].trim();
  }
  return trimmed;
}

/**
 * Detects whether a document string is Feishu Docx XML rather than Markdown.
 */
export function isFeishuXmlDocument(raw: string): boolean {
  const unwrapped = unwrapOuterCodeFence(raw);
  if (!unwrapped) return false;
  if (FEISHU_XML_ROOT_TAG_RE.test(unwrapped)) {
    return true;
  }
  if (/<\/(?:docx|document|doc|title|callout|whiteboard|table|h[1-6])>\s*$/i.test(unwrapped)) {
    return FEISHU_XML_BLOCK_ANYWHERE_RE.test(unwrapped);
  }
  return false;
}

/**
 * Strips any conversational preamble before the first Feishu XML root block
 * (e.g. "已完成第 2 轮修订，以下为更新后的文档：\n<title>...").
 */
export function stripXmlPreamble(raw: string): string {
  const unwrapped = unwrapOuterCodeFence(raw);
  if (FEISHU_XML_ROOT_TAG_RE.test(unwrapped)) {
    return unwrapped;
  }
  const idx = unwrapped.search(
    /<(?:title|callout|grid|h1|table|whiteboard|blockquote|p)\b/i,
  );
  if (idx > 0) {
    const candidate = unwrapped.slice(idx).trim();
    if (FEISHU_XML_ROOT_TAG_RE.test(candidate)) {
      return candidate;
    }
  }
  return unwrapped;
}

/**
 * Deterministically enforces sharp right-angle corners on all <rect> elements
 * inside <whiteboard type="svg">...</whiteboard> blocks (user style rule: F1 sharp rectangles, no rx/ry).
 */
export function enforceSharpRectanglesInSvgWhiteboards(xml: string): string {
  return xml.replace(
    /(<whiteboard\b[^>]*type=["']svg["'][^>]*>)([\s\S]*?)(<\/whiteboard>)/gi,
    (_full, openTag: string, inner: string, closeTag: string) => {
      const sharpened = inner.replace(/<rect\b([^>]*?)(\/?)>/gi, (_r, attrs: string, selfClose: string) => {
        const cleanedAttrs = attrs
          .replace(/\s+r[xy]\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
          .replace(/\s{2,}/g, " ");
        return `<rect${cleanedAttrs}${selfClose}>`;
      });
      return `${openTag}${sharpened}${closeTag}`;
    },
  );
}

/**
 * Removes accidental manual leading numbering inside auto-numbered headings
 * (<h1 seq="auto">1. 标题</h1> -> <h1 seq="auto">标题</h1>) so N1 native numbering never doubles up.
 */
export function stripRedundantHeadingNumbers(xml: string): string {
  return xml.replace(
    /(<h[1-6]\b[^>]*seq=["']auto["'][^>]*>)([\s\S]*?)(<\/h[1-6]>)/gi,
    (_full, openTag: string, body: string, closeTag: string) => {
      const cleaned = body
        .replace(
          /^\s*(?:第[一二三四五六七八九十百\d]+[章节部分]\s*[：:、. ]?\s*|[一二三四五六七八九十]+[、.．]\s*|[（(][一二三四五六七八九十\d]+[）)]\s*|\d+(?:\.\d+)*[.、)）]?\s+)/,
          "",
        )
        .trim();
      return `${openTag}${cleaned || body.trim()}${closeTag}`;
    },
  );
}

/**
 * Normalizes a document before publishing to Feishu Docx:
 * - Unwraps outer code fences
 * - Detects Feishu Docx XML vs Markdown
 * - For XML: strips chat preamble, guarantees canonical <title>, enforces sharp SVG <rect>, and cleans duplicate N1 numbering
 */
export function normalizePublishedDocContent(
  raw: string,
  canonicalTitle: string,
): { content: string; format: "xml" | "markdown" } {
  const unwrapped = unwrapOuterCodeFence(raw);
  if (!isFeishuXmlDocument(unwrapped)) {
    return { content: unwrapped, format: "markdown" };
  }

  let xml = stripXmlPreamble(unwrapped);

  // If legacy outer wrapper <docx>/<document>/<doc> is present, leave intact for legacy tests,
  // otherwise ensure canonical <title> at top of Feishu Docx XML.
  const isLegacyWrapper = /^<(?:docx|document|doc)\b/i.test(xml);
  if (!isLegacyWrapper) {
    const safeTitle = escapeXmlText(canonicalTitle);
    if (/^<title\b[^>]*>[\s\S]*?<\/title>/i.test(xml)) {
      xml = xml.replace(/^<title\b[^>]*>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
    } else {
      xml = `<title>${safeTitle}</title>\n${xml}`;
    }
  }

  xml = enforceSharpRectanglesInSvgWhiteboards(xml);
  xml = stripRedundantHeadingNumbers(xml);

  return { content: xml, format: "xml" };
}

/**
 * Converts Feishu Docx XML (or Markdown) into a clean, compact Markdown excerpt
 * suitable for Feishu Worker Group chat summaries without raw XML/SVG noise.
 */
export function extractReadableDocExcerpt(
  raw: string,
  maxLines = 12,
  maxChars = 700,
): string {
  const trimmed = unwrapOuterCodeFence(raw);
  if (!trimmed) return "";

  const cleaned = isFeishuXmlDocument(trimmed)
    ? stripXmlPreamble(trimmed)
        .replace(/<whiteboard\b[^>]*>[\s\S]*?<\/whiteboard>/gi, "\n[矢量架构/流程图画板]\n")
        .replace(/<html5-block\b[^>]*>[\s\S]*?<\/html5-block>/gi, "\n[交互组件块]\n")
        .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "")
        .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, "\n#### $1\n")
        .replace(/<h[2-6]\b[^>]*>([\s\S]*?)<\/h[2-6]>/gi, "\n##### $1\n")
        .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1")
        .replace(/<checkbox\b[^>]*done=["']true["'][^>]*>([\s\S]*?)<\/checkbox>/gi, "\n- [x] $1")
        .replace(/<checkbox\b[^>]*>([\s\S]*?)<\/checkbox>/gi, "\n- [ ] $1")
        .replace(/<\/(?:p|div|tr|callout|blockquote)>/gi, "\n")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
    : trimmed;

  return cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, maxLines)
    .join("\n")
    .slice(0, maxChars)
    .trim();
}

/**
 * Builds the authoritative Feishu Docx XML visual & formatting guide injected into
 * Super Agent document-authoring roles (planner, spec_writer, acceptance, comment_edit).
 *
 * User-selected visual contract:
 * - Flowchart / Architecture: F1 modern layered swimlane SVG (<whiteboard type="svg">), strictly sharp right-angle <rect> (no rx/ry)
 * - Gantt / Roadmap: G2 native Feishu color-block Gantt table (<table> + colspan + light-* background-color)
 * - Tables: T4 interactive/control-rich table (<checkbox>/<button>/<cite>/pills) when controls apply; T3 heatmap comparison matrix otherwise
 * - Paragraphs & Layout: P1/P3 or restrained clean layout adapted to content density, never gaudy
 * - Numbering: N1 native Feishu auto-numbering (<h1 seq="auto">, <h2 seq="auto">), zero manual leading numbers
 */
export function buildFeishuDocStyleGuidance(
  docType: DocStyleContext,
  canonicalDocTitle?: string,
): string {
  const roleSpecificHint =
    docType === "research"
      ? "本篇为【深度调研/技术方案文档】：核心系统架构、数据流或机制链路必须使用 F1 直角泳道 SVG 画板；涉及分阶段路线图/排期时使用 G2 色块甘特表；多方案对比与风险审计使用 T3 热力色块表；文末 `OPEN-XX` 待决清单可使用 T4 控件清单表或清晰列表。"
      : docType === "spec"
        ? "本篇为【工程 Spec 文档】：核心模块拓扑、调用链路或状态流转使用 F1 直角泳道 SVG 画板；验收标准、必测用例与门禁核对清单优先使用 T4 控件增强型表格（含 `<checkbox done=\"false\">` 与状态标签）；接口契约与风险对比使用 T3 热力色块表。"
        : docType === "acceptance"
          ? "本篇为【研发验收报告】：验收交付清单、测试结果核对表优先使用 T4 控件增强型表格（含 `<checkbox done=\"true|false\">`、状态彩底标签与 `<button action=\"OpenLink\">` 直达链接）。"
          : "本篇为【在线文档评论改稿】：必须保留并延续原文档的飞书原生 XML 格式、SVG 画板、色块表格与 N1 自动编号风格，仅精准落实评论修改意见。";

  const titleRuleLine = canonicalDocTitle
    ? `   - **文档标题硬约束**：\`<title>\` 必须严格使用规范组合标题 \`${canonicalDocTitle}\`（格式固定为 \`<项目编号> | <方案/spec/验收> | <任务标题>\`，其中任务标题只是组成部分，严禁丢弃编号与类型前缀）；**严禁自行调用 \`lark-cli docs +create\` 另建独立飞书文档**，由系统发布管线统一归档至 \`10-任务/YYYY-MM/\` 并原地更新。`
    : "   - **文档标题硬约束**：`<title>` 必须严格遵循组合格式 `<项目编号> | <方案/spec/验收> | <任务标题>`（严禁只写任务摘要而省略编号与类型前缀）；**严禁自行调用 `lark-cli docs +create` 另建独立飞书文档**，由系统发布管线统一归档与原地更新。";

  return [
    "【飞书云文档视觉与 XML 排版规范（强制执行）】",
    roleSpecificHint,
    "1. **原生飞书 XML 直出（严禁废话与外层围栏）**：",
    "   - 必须直接输出合法的飞书云文档 XML（以 `<title>...</title>` 开头，紧接正文块），**严禁**在 `<title>` 前输出寒暄、过程说明（如“已完成修订，以下为文档：”），**严禁**用 ```` ```xml ```` 包裹全文。",
    titleRuleLine,
    "   - 文本内的 `<`、`>`、`&` 必须转义为 `&lt;`、`&gt;`、`&amp;`，标签属性必须双引号包裹；段落换行使用 `<br/>`。",
    "2. **流程图 / 架构图（F1 分层泳道 SVG，全直角矩形）**：",
    "   - 凡需展示架构、数据管线、业务流程、状态流转时，**必须使用 `<whiteboard type=\"svg\"><svg viewBox=\"0 0 720 260\" xmlns=\"http://www.w3.org/2000/svg\">...</svg></whiteboard>`**，**禁止使用 Mermaid 画流程图**。",
    "   - 采用 **F1 现代分层泳道风**：浅色分区泳道底框（如 `#f0f6ff`/`#f5f2ff`/`#edf9f2`）、白底卡片配顶部 4–5px 语义色条、直角小角标、正交折线 `<polyline>` 与箭头 `<marker>`、轻投影 `<feDropShadow>`。",
    "   - **硬性几何约束：所有 `<rect>` 必须使用直角（不写 `rx`/`ry` 或明确为 0，严禁圆角矩形）**；文字用 `<text>` 并为中文留足宽度；禁止使用画板不支持的 `<pattern>`、`<clipPath>`、`<mask>`。",
    "3. **甘特图 / 排期路线图（G2 飞书原生色块甘特表）**：",
    "   - 涉及阶段排期与里程碑时，使用飞书原生 `<table>` 色块甘特矩阵（不用 Mermaid Gantt）：",
    "   - 表头 `background-color=\"light-gray\"`，首列为阶段/交付物，其余列为时间刻度（如 W1/W2/W3 或 Phase 1/2/3）；跨周期任务用 `colspan` 合并单元格并填语义浅色（`light-blue` / `light-purple` / `light-orange` / `light-green`），格内配简洁状态符号（`● 已完成`、`◐ 进行中`、`◆ 关键路径`、`🏁 里程碑`）。",
    "4. **表格规范（T4 控件增强 / T3 热力矩阵按场景选型）**：",
    "   - **有交互/交付清单/验收核对/关联链接场景 → T4 控件表**：表头 `light-gray`，单元格可嵌入 `<checkbox done=\"true|false\">事项</checkbox>`、`<span background-color=\"light-green|light-orange|light-red|light-blue\" text-color=\"green|orange|red|blue\">状态标签</span>`、`<button action=\"OpenLink\" src=\"URL\">按钮</button>` 或 `<cite type=\"doc\" doc-id=\"TOKEN\"/>`。",
    "   - **对比矩阵/风险评估/定量审计（无交互控件）→ T3 热力色块表**：表头 `light-gray`（推荐方案列表头用 `light-blue`），优劣/风险等级单元格按语义铺浅底色（`light-green` 优/低危、`light-yellow` 临界、`light-orange` 关注、`light-red` 高危/阻塞），首列加粗，告别纯黑白干巴表格。",
    "   - 可配合 `<colgroup><col width=\"...\"/></colgroup>` 控制列宽；仅用飞书合法色值（`red|orange|yellow|green|blue|purple|gray` 及 `light-*`、`medium-gray`）。",
    "5. **段落与版面（P1 / P3 / 极简按需选用，克制不花哨）**：",
    "   - 文首优先用 1 个 `<callout emoji=\"💡\" background-color=\"light-blue\" border-color=\"blue\">` 给出 2–4 行核心结论（TL;DR）。",
    "   - 仅在存在明确对比（如现状 vs 目标）或 2–3 个关键指标时，适度使用 `<grid><column width-ratio=\"...\">`（各列之和为 1）搭配 `<callout>`（注意：`<callout>` 内严禁嵌套 `<table>`/`<grid>`/`<whiteboard>`/`<pre>`/`<hr>`）；普通章节保持干净段落，采用「首句结论加粗 + 少量短语微着色」，风险提示用 `light-orange` 高亮块，切忌整篇堆砌花哨色块。",
    "6. **编号体系（N1 飞书原生自动多级编号）**：",
    "   - 全部正文标题必须写 `seq=\"auto\"`（`<h1 seq=\"auto\">` → `<h2 seq=\"auto\">` → `<h3 seq=\"auto\">`），层级连续不跳级。",
    "   - **标题文本内严禁手写任何前置序号**（禁止 `1. `、`1.1 `、`一、` 等），避免与自动编号重复。",
  ].join("\n");
}
