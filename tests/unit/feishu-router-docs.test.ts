import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildFeishuDocStyleGuidance,
  enforceSharpRectanglesInSvgWhiteboards,
  extractReadableDocExcerpt,
  normalizePublishedDocContent,
  stripRedundantHeadingNumbers,
} from "../../src/channels/feishu/feishu-doc-style.js";
import {
  buildArbitrationCard,
  buildClarificationCard,
  buildFeishuPostPayload,
  buildRepoSetupCard,
  buildStageAcceptanceCard,
  extractFeishuAttachmentRefs,
  extractFeishuImageRefs,
  formatCardMentionLine,
  formatWorkerGroupName,
  normalizeMarkdownForFeishuPost,
  parseFeishuMessageText,
  shouldRenderAsRichPost,
} from "../../src/channels/feishu/feishu-channel.js";
import { IntentCatalog } from "../../src/config/intents.js";
import {
  requiredPermissionsForWorkflowKind,
  UserDirectory,
  userHasAllPermissions,
} from "../../src/config/users.js";
import { DevDeliveryGate } from "../../src/collaboration/dev-delivery.js";
import {
  ATTACHMENT_CONTENT_DELIMITER,
  buildIntentContract,
  IntentClarifier,
  isExplicitSkipClarification,
  parseUnifiedIntakeOutput,
} from "../../src/channels/feishu/intent-clarifier.js";
import {
  routeBoundThreadMessage,
  routeNewIntent,
  sanitizeSummarizedTitle,
} from "../../src/channels/feishu/intent-router.js";
import {
  deriveTaskYearMonth,
  detectDocFormat,
  formatTaskDocTitle,
  LarkCliClient,
} from "../../src/channels/feishu/lark-cli-client.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { createSuperAgentApp } from "../../src/index.js";
import { computeContextualActions } from "../../src/server/dashboard.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";

test("IntentRouter guards write authorization, defaults substantive requests to research, and handles combo & greetings", () => {
  assert.equal(
    formatWorkerGroupName("research", "SA-20261211-002", "多Agent架构调研"),
    "Agent Worker-研究-SA-20261211-002-多Agent架构调研",
  );
  assert.equal(
    formatWorkerGroupName("development", "SA-20261211-002", "多Agent架构实现"),
    "Agent Worker-研发-SA-20261211-002-多Agent架构实现",
  );
  assert.equal(
    formatWorkerGroupName("research", "SA-20261213-005", "太阳寿命与演化周期调研", "tulip"),
    "Agent Worker-研究-SA-20261213-005-tulip-太阳寿命与演化周期调研",
  );

  // Pure greeting
  const g = routeNewIntent("你好！");
  assert.equal(g.action, "greeting");

  // Substantive request with URL containing 'implement' or 'fix' MUST NOT trigger development
  const r1 = routeNewIntent(
    "帮我看下 https://github.com/org/fix-bug-implement-tool 的架构设计，写一份 One Page 分析",
  );
  assert.equal(r1.action, "start_workflow");
  if (r1.action === "start_workflow") {
    assert.equal(r1.kind, "research");
  }

  // Conditional combo
  const r2 = routeNewIntent("先调研飞书长连接方案，如果可行就直接实现");
  assert.equal(r2.action, "start_workflow");
  if (r2.action === "start_workflow") {
    assert.equal(r2.kind, "research_then_development");
  }

  // Explicit development verb
  const r3 = routeNewIntent("帮我开发一个监控脚本，仓库 windless0530/demo");
  assert.equal(r3.action, "start_workflow");
  if (r3.action === "start_workflow") {
    assert.equal(r3.kind, "development");
  }
});

test("IntentRouter bound-thread gives explicit commands highest priority over arbitration/revision", () => {
  const dummyRun = {
    run_id: "SA-20261211-001",
    status: "调研待验收" as const,
    phase: "research_awaiting_acceptance",
  };
  const cmd = routeBoundThreadMessage({
    rawText: "启动研发 windless0530/demo",
    run: dummyRun,
    pendingArbitrationId: "arb_1",
  });
  assert.equal(cmd.action, "explicit_command");
  if (cmd.action === "explicit_command") {
    assert.equal(cmd.command, "start_dev");
  }

  const arb = routeBoundThreadMessage({
    rawText: "采纳方案 B",
    run: dummyRun,
    pendingArbitrationId: "arb_1",
  });
  assert.equal(arb.action, "resolve_arbitration");

  const rev = routeBoundThreadMessage({
    rawText: "请补充一下内存占用对比表格",
    run: dummyRun,
  });
  assert.equal(rev.action, "rework_task");
  if (rev.action === "rework_task") {
    assert.equal(rev.stage, "research");
  }

  // Development stage awaiting rework input unconditionally routes even without revision keywords
  const devDummyRun = {
    run_id: "SA-20261211-002",
    status: "研发待验收" as const,
    phase: "dev_awaiting_rework_input",
  };
  const devRework = routeBoundThreadMessage({
    rawText: "按钮位置偏了，看附件截图",
    run: devDummyRun,
    awaitingReworkInput: true,
    reworkStage: "development",
    hasAttachments: true,
  });
  assert.equal(devRework.action, "rework_task");
  if (devRework.action === "rework_task") {
    assert.equal(devRework.stage, "development");
  }
});

test("IntentClarifier skips immediately on explicit skip and builds <intent-contract>", async () => {
  const clarifier = new IntentClarifier();
  assert.equal(isExplicitSkipClarification("按默认开始"), true);
  assert.equal(isExplicitSkipClarification("无需澄清，直接开始"), true);

  const assessment = await clarifier.assess({
    prompt: "直接开始调研方案",
    kind: "research",
    workspaceDir: "/tmp",
  });
  assert.equal(assessment.needsClarification, false);

  const contract = buildIntentContract({
    prompt: "调研方案",
    kind: "research",
  });
  assert.ok(contract.includes("<intent-contract>"));
  assert.ok(contract.includes("</intent-contract>"));
});

test("LarkCliClient detects XML/Markdown, updates same doc in-place, and retries 99991672 with --as user without creating duplicate doc", async () => {
  assert.equal(detectDocFormat("<docx><paragraph>hi</paragraph></docx>"), "xml");
  assert.equal(detectDocFormat("# Markdown title"), "markdown");
  assert.equal(
    formatTaskDocTitle("SA-20261211-001", "research", "分布式调度架构调研"),
    "SA-20261211-001 | 方案 | 分布式调度架构调研",
  );
  assert.equal(
    formatTaskDocTitle("SA-20261211-001", "spec", "分布式调度架构实现"),
    "SA-20261211-001 | spec | 分布式调度架构实现",
  );
  assert.equal(
    formatTaskDocTitle("SA-20261211-001", "acceptance", "分布式调度架构验收"),
    "SA-20261211-001 | 验收 | 分布式调度架构验收",
  );
  assert.equal(deriveTaskYearMonth("SA-20261211-001"), "2026-12");
  assert.equal(deriveTaskYearMonth("RD-20261117-001"), "2026-11");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-lark-cli-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  config.feishu.drive_root_folder = "";
  const calls: string[][] = [];

  const client = new LarkCliClient(config, store, async (args) => {
    calls.push(args);
    if (args.includes("+create")) {
      return {
        stdout: JSON.stringify({
          data: { document_id: "doxcnUNIQUE123", url: "https://feishu.cn/docx/doxcnUNIQUE123" },
        }),
        stderr: "error 99991672: bot missing media upload permission for @./arch.png",
        exitCode: 0,
      };
    }
    return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
  });

  try {
    const runId = "SA-20261211-505";
    store.createWorkflowRun({
      run_id: runId,
      project_name: "文档补传测试",
      kind: "research",
      status: "调研中",
      phase: "research",
      prompt: "p",
      intent_contract: null,
      workspace_dir: tmp,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: null,
      thread_a_root_msg_id: null,
      worker_chat_id: null,
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    const pub = await client.publishOrUpdateTaskDocument({
      runId,
      projectName: "文档补传测试",
      docType: "research",
      authorRole: "planner",
      content: "# 方案\n![](@./arch.png)",
      workspaceDir: tmp,
    });

    assert.equal(pub.documentId, "doxcnUNIQUE123");
    assert.equal(pub.usedUserFallback, true);
    assert.equal(pub.ownerPermissionGranted, true);
    assert.equal(pub.ownerPermissionPerm, "full_access");
    assert.ok(pub.diagnostic?.includes("99991672"));
    // Must have called +create ONCE and then +update on SAME doc with --as user (NEVER a second +create!)
    assert.equal(calls.filter((c) => c.includes("+create")).length, 1);
    const updateCalls = calls.filter((c) => c.includes("+update"));
    assert.equal(updateCalls.length, 1);
    assert.ok(updateCalls[0]?.includes("doxcnUNIQUE123"));
    assert.ok(updateCalls[0]?.includes("user"));
    // Must have automatically granted Owner edit/full_access permission via drive +member-add
    const permCalls = calls.filter((c) => c.includes("+member-add"));
    assert.equal(permCalls.length, 1);
    assert.ok(permCalls[0]?.includes("doxcnUNIQUE123"));
    assert.ok(permCalls[0]?.includes("unionid"));
    assert.ok(permCalls[0]?.includes("--yes"));

    // Second revision must update in-place without calling +create again
    await client.publishOrUpdateTaskDocument({
      runId,
      projectName: "文档补传测试",
      docType: "research",
      authorRole: "planner",
      content: "# 方案 v2",
      workspaceDir: tmp,
    });
    assert.equal(calls.filter((c) => c.includes("+create")).length, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LarkCliClient reuses existing 10-任务 and creates missing YYYY-MM folder with --folder-token", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-monthly-folder-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  config.feishu.drive_root_folder = "WlmhfoHxVlEP6pdbnpYcFZ6onee";
  const calls: string[][] = [];

  const client = new LarkCliClient(config, store, async (args) => {
    calls.push(args);
    if (args.includes("files") && args.includes("list")) {
      const paramsIdx = args.indexOf("--params");
      const params = JSON.parse(args[paramsIdx + 1] ?? "{}");
      if (params.folder_token === "WlmhfoHxVlEP6pdbnpYcFZ6onee") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              files: [{ type: "folder", name: "10-任务", token: "fld_tasks_10" }],
              has_more: false,
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (params.folder_token === "fld_tasks_10") {
        return {
          stdout: JSON.stringify({ ok: true, data: { files: [], has_more: false } }),
          stderr: "",
          exitCode: 0,
        };
      }
    }
    if (args.includes("+create-folder")) {
      assert.ok(args.includes("--folder-token"));
      assert.ok(!args.includes("--parent-token"));
      return {
        stdout: JSON.stringify({
          ok: true,
          data: { folder_token: "fld_2026_12", name: "2026-12" },
        }),
        stderr: "",
        exitCode: 0,
      };
    }
    return { stdout: "{}", stderr: "", exitCode: 0 };
  });

  try {
    const resolved = await client.ensureMonthlyTaskFolder("planner", tmp, {
      runId: "SA-20261215-003",
    });
    assert.equal(resolved, "fld_2026_12");
    // Reused 10-任务 (did NOT call +create-folder for 10-任务), only created 2026-12
    const createCalls = calls.filter((c) => c.includes("+create-folder"));
    assert.equal(createCalls.length, 1);
    assert.ok(createCalls[0]?.includes("fld_tasks_10"));
    assert.ok(createCalls[0]?.includes("2026-12"));

    // Second call hits cache with zero extra CLI calls
    const cached = await client.ensureMonthlyTaskFolder("planner", tmp, {
      runId: "SA-20261218-009",
    });
    assert.equal(cached, "fld_2026_12");
    assert.equal(calls.filter((c) => c.includes("+create-folder")).length, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LarkCliClient resolves Feed Group tags by name and assigns research/dev chats via batch_add_item with caching", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-feed-tag-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  const calls: string[][] = [];

  const client = new LarkCliClient(config, store, async (args) => {
    calls.push(args);
    if (args.includes("+feed-group-list")) {
      return {
        stdout: JSON.stringify({
          data: {
            groups: [
              { group_id: "ofg_research_01", name: "Super Agent | 方案", type: "normal" },
              { group_id: "ofg_dev_02", name: "Super Agent | 研发", type: "normal" },
            ],
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    }
    if (args.includes("batch_add_item")) {
      return { stdout: JSON.stringify({ data: { failed_items: [] } }), stderr: "", exitCode: 0 };
    }
    return { stdout: "{}", stderr: "", exitCode: 0 };
  });

  try {
    const r1 = await client.assignChatToFeedGroupByName(
      "oc_research_chat_1",
      "Super Agent | 方案",
      tmp,
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.feedGroupId, "ofg_research_01");

    const r2 = await client.assignChatToFeedGroupByName(
      "oc_dev_chat_1",
      "Super Agent | 研发",
      tmp,
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.feedGroupId, "ofg_dev_02");

    // +feed-group-list should only be called ONCE because both labels were cached from the first listing
    assert.equal(calls.filter((c) => c.includes("+feed-group-list")).length, 1);
    const addCalls = calls.filter((c) => c.includes("batch_add_item"));
    assert.equal(addCalls.length, 2);
    assert.ok(addCalls[0]?.includes('{"feed_group_id":"ofg_research_01"}'));
    assert.ok(addCalls[0]?.includes('{"items":[{"feed_id":"oc_research_chat_1","feed_type":"chat"}]}'));
    assert.ok(addCalls[1]?.includes('{"feed_group_id":"ofg_dev_02"}'));
    assert.ok(addCalls[1]?.includes('{"items":[{"feed_id":"oc_dev_chat_1","feed_type":"chat"}]}'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildStageAcceptanceCard includes manual confirm/reject buttons for research and dev, and replaces them when resolved", () => {
  const resCard = buildStageAcceptanceCard({
    stage: "research",
    runId: "SA-20261212-001",
    projectName: "测试调研卡片",
    summaryLines: ["摘要内容"],
    docUrl: "https://my.feishu.cn/docx/abc",
    dashboardUrl: "https://elio.fans/super-agent/?q=SA-20261212-001",
  });
  const resStr = JSON.stringify(resCard);
  assert.ok(resStr.includes("验收通过"));
  assert.ok(resStr.includes("通过并启动研发"));
  assert.ok(resStr.includes("打回返工"));
  assert.ok(!resStr.includes('"decision":"fail"'));
  assert.ok(resStr.includes('"action":"stage_decision"'));

  const devCard = buildStageAcceptanceCard({
    stage: "development",
    runId: "SA-20261212-001",
    projectName: "测试研发卡片",
    summaryLines: ["四要素"],
    previewUrl: "https://elio.fans/sa-preview/18100/",
    dashboardUrl: "https://elio.fans/super-agent/?q=SA-20261212-001",
  });
  const devStr = JSON.stringify(devCard);
  assert.ok(devStr.includes("验收通过"));
  assert.ok(devStr.includes("打回返工"));
  assert.ok(!devStr.includes('"decision":"fail"'));
  assert.ok(devStr.includes("打开体验环境"));

  // Dashboard contextual actions for both acceptance stages expose approve + rework only (no duplicate 驳回)
  assert.deepEqual(
    computeContextualActions("调研待验收").map((a) => a.decision),
    ["approve", "rework"],
  );
  assert.deepEqual(
    computeContextualActions("研发待验收").map((a) => a.decision),
    ["approve", "rework"],
  );

  const resolvedCard = buildStageAcceptanceCard({
    stage: "research",
    runId: "SA-20261212-001",
    projectName: "测试调研卡片",
    summaryLines: ["已确认"],
    dashboardUrl: "https://elio.fans/super-agent/?q=SA-20261212-001",
    resolvedBanner: "✅ 已手动确认：验收通过",
  });
  const resolvedStr = JSON.stringify(resolvedCard);
  assert.ok(resolvedStr.includes("已手动确认：验收通过"));
  assert.ok(!resolvedStr.includes('"action":"stage_decision"'));
});

test("buildFeishuPostPayload converts worker group markdown into Feishu post rich text with title & headings", () => {
  assert.equal(shouldRenderAsRichPost("收到"), false);
  assert.equal(shouldRenderAsRichPost("**任务编号**：`SA-1`"), true);

  const normalized = normalizeMarkdownForFeishuPost(
    "# 主标题\n## 子标题\n```ts\nconst x = 1;",
  );
  assert.ok(normalized.includes("#### 主标题"));
  assert.ok(normalized.includes("##### 子标题"));
  assert.ok(normalized.endsWith("```"));

  const post = buildFeishuPostPayload(
    [
      "📝 第 1/3 轮方案已提交，请圣裁评审",
      "- **任务编号**：`SA-20261213-001`",
      "",
      "#### 方案核心摘要",
      "# 架构总览",
      "正文内容",
    ].join("\n"),
    { rolePrefix: "【SA-方案-导师】" },
  );
  assert.equal(post.zh_cn.title, "【SA-方案-导师】 📝 第 1/3 轮方案已提交，请圣裁评审");
  const mdText = post.zh_cn.content[0]?.[0]?.text ?? "";
  assert.ok(mdText.includes("**任务编号**"));
  assert.ok(mdText.includes("##### 方案核心摘要") || mdText.includes("#### 方案核心摘要"));
  assert.ok(mdText.includes("#### 架构总览"));
});

test("FeishuChannel.handleCardAction returns v2 card wrapper { type: 'raw', data } and handles duplicate clicks idempotently", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-card-action-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
  });

  try {
    app.store.createWorkflowRun({
      run_id: "SA-20261213-099",
      project_name: "卡片回调验收测试",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "测试",
      intent_contract: null,
      workspace_dir: cfg.server.workspace_root,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/testdoc",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_thread_a",
      thread_a_root_msg_id: "om_root_1",
      worker_chat_id: "oc_worker_1",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    const firstRes = await app.feishuChannel.handleCardAction({
      actionValue: {
        action: "stage_decision",
        runId: "SA-20261213-099",
        stage: "research",
        decision: "approve",
      },
      operatorOpenId: cfg.feishu.owner_open_id,
    });

    const firstToast = firstRes.toast as { type?: string; content?: string } | undefined;
    const firstCard = firstRes.card as
      | { type?: string; data?: { config?: { update_multi?: boolean }; header?: { template?: string } } }
      | undefined;
    assert.equal(firstToast?.type, "success");
    assert.equal(firstCard?.type, "raw");
    assert.equal(firstCard?.data?.config?.update_multi, true);
    assert.equal(firstCard?.data?.header?.template, "green");
    assert.equal(app.store.getWorkflowRun("SA-20261213-099")?.status, "调研成功");

    // Duplicate click on stale card in the other chat -> idempotent card refresh without error or extra transition
    const transitionsBefore = app.store.listStatusTransitions("SA-20261213-099").length;
    const secondRes = await app.feishuChannel.handleCardAction({
      actionValue: {
        action: "stage_decision",
        runId: "SA-20261213-099",
        stage: "research",
        decision: "approve",
      },
      operatorOpenId: cfg.feishu.owner_open_id,
    });
    const secondToast = secondRes.toast as { type?: string; content?: string } | undefined;
    const secondCard = secondRes.card as { type?: string; data?: Record<string, unknown> } | undefined;
    assert.ok(secondToast?.type === "success" || secondToast?.type === "info");
    assert.equal(secondCard?.type, "raw");
    assert.ok(secondCard?.data);
    assert.equal(app.store.listStatusTransitions("SA-20261213-099").length, transitionsBefore);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Feishu doc style normalizer enforces sharp SVG rects, clean N1 auto-numbering, preamble stripping, and T4 XML acceptance table", () => {
  const rawLlmOutput = [
    "已完成第 2 轮修订，以下为完整文档：",
    "",
    "<title>旧标题</title>",
    '<callout emoji="💡" background-color="light-blue" border-color="blue"><p><b>核心结论</b>：测试摘要</p></callout>',
    '<h1 seq="auto">1. 系统架构与流程</h1>',
    '<h2 seq="auto">1.1 核心管线</h2>',
    '<whiteboard type="svg">',
    '  <svg viewBox="0 0 640 200" xmlns="http://www.w3.org/2000/svg">',
    '    <rect x="8" y="8" width="180" height="100" rx="10" ry="10" fill="#f0f6ff"/>',
    '    <rect x="20" y="30" width="150" height="50" rx="8" fill="#ffffff"/>',
    '    <text x="30" y="60">数据层</text>',
    "  </svg>",
    "</whiteboard>",
  ].join("\n");

  assert.equal(detectDocFormat(rawLlmOutput), "xml");
  assert.equal(detectDocFormat("# Plain Markdown\n\nBody"), "markdown");

  const normalized = normalizePublishedDocContent(
    rawLlmOutput,
    "SA-20261213-001 | 方案 | 架构重构",
  );
  assert.equal(normalized.format, "xml");
  assert.ok(normalized.content.startsWith("<title>SA-20261213-001 | 方案 | 架构重构</title>"));
  assert.ok(!normalized.content.includes("已完成第 2 轮修订"));
  // F1 sharp corners: no rx/ry left on <rect>
  assert.ok(!/rx=|ry=/i.test(normalized.content));
  // N1 auto-numbering: no duplicate leading numbers inside seq="auto" headings
  assert.ok(normalized.content.includes('<h1 seq="auto">系统架构与流程</h1>'));
  assert.ok(normalized.content.includes('<h2 seq="auto">核心管线</h2>'));

  // Direct helper checks
  assert.equal(
    stripRedundantHeadingNumbers('<h1 seq="auto">一、背景介绍</h1>'),
    '<h1 seq="auto">背景介绍</h1>',
  );
  assert.equal(
    enforceSharpRectanglesInSvgWhiteboards('<whiteboard type="svg"><svg><rect x="0" rx="6" ry="6"/></svg></whiteboard>'),
    '<whiteboard type="svg"><svg><rect x="0"/></svg></whiteboard>',
  );

  // Readable excerpt must strip raw SVG text noise
  const excerpt = extractReadableDocExcerpt(normalized.content, 10, 400);
  assert.ok(excerpt.includes("#### 系统架构与流程"));
  assert.ok(excerpt.includes("[矢量架构/流程图画板]"));
  assert.ok(!excerpt.includes("<svg"));

  // Style guidance contains all 5 contracted dimensions + canonical composite doc title rule
  const guide = buildFeishuDocStyleGuidance("research", "SA-20261213-004 | 方案 | 小学奥数方格涂色精讲");
  assert.ok(guide.includes("F1"));
  assert.ok(guide.includes("G2"));
  assert.ok(guide.includes("T4"));
  assert.ok(guide.includes("T3"));
  assert.ok(guide.includes('seq="auto"'));
  assert.ok(guide.includes("SA-20261213-004 | 方案 | 小学奥数方格涂色精讲"));
  assert.ok(guide.includes("严禁自行调用"));

  // XML acceptance report gets T4 control-rich delivery checklist table idempotently
  const cfg = loadRuntimeConfig();
  const gate = new DevDeliveryGate(cfg);
  const xmlDoc = "<title>SA-20261213-001 | 验收 | 测试</title>\n<p>已完成实现</p>";
  const ev = {
    runId: "SA-20261213-001",
    repoUrl: "git@github.com:windless0530/super-agent.git",
    repoDir: "/tmp/repo",
    branchName: "feat/SA-20261213-001",
    pushedToOrigin: true,
    commitSha: "abcdef1234567890",
    branchCommitsUrl: "https://github.com/windless0530/super-agent/commits/feat/SA-20261213-001",
    latestCommitUrl: "https://github.com/windless0530/super-agent/commit/abcdef1234567890",
    previewUrl: "https://elio.fans/sa-preview/18101/",
    previewRequired: true,
  };
  const injected1 = gate.injectAcceptanceElements(xmlDoc, ev);
  const injected2 = gate.injectAcceptanceElements(injected1, ev);
  assert.equal(injected1, injected2);
  assert.ok(injected1.includes('<h1 seq="auto">验收交付四要素（系统确定性核验）</h1>'));
  assert.ok(injected1.includes('<checkbox done="true">远程分支与推送状态</checkbox>'));
  assert.ok(injected1.includes('<button action="OpenLink" src="https://elio.fans/sa-preview/18101/">打开体验环境</button>'));
});

test("Cross-entry real-time card sync patches all Feishu cards on Dashboard decision, sibling card click, and arbitration resolution", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-card-sync-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
  });
  const patchedCalls: Array<{ role: string; messageId: string; card: Record<string, unknown> }> = [];
  app.feishuChannel.setCardPatcher(async (role, messageId, card) => {
    patchedCalls.push({ role, messageId, card });
  });

  try {
    // Case 1: Dashboard approves -> BOTH Thread A card and Worker Group card get patched immediately
    app.store.createWorkflowRun({
      run_id: "SA-20261213-088",
      project_name: "跨入口同步测试",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "test",
      intent_contract: null,
      workspace_dir: cfg.server.workspace_root,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/sync1",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_a",
      thread_a_root_msg_id: "om_root",
      worker_chat_id: "oc_w",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-088", {
      messageId: "om_thread_card_1",
      role: "commander",
      kind: "stage_acceptance",
      stage: "research",
      createdAt: new Date().toISOString(),
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-088", {
      messageId: "om_group_card_2",
      role: "commander",
      kind: "stage_acceptance",
      stage: "research",
      createdAt: new Date().toISOString(),
    });

    await app.feishuChannel.applyStageDecision({
      runId: "SA-20261213-088",
      decision: "approve",
      decidedBy: "dashboard_owner",
      triggerSource: "dashboard",
    });

    assert.equal(patchedCalls.length, 2);
    assert.deepEqual(
      patchedCalls.map((c) => c.messageId).sort(),
      ["om_group_card_2", "om_thread_card_1"],
    );
    for (const call of patchedCalls) {
      const json = JSON.stringify(call.card);
      assert.ok(json.includes("来自项目看板"));
      assert.ok(!json.includes('"action":"stage_decision"'));
    }

    // Case 2: Clicking Feishu Card A patches sibling Card B while skipping Card A (updated via callback response)
    patchedCalls.length = 0;
    app.store.createWorkflowRun({
      run_id: "SA-20261213-089",
      project_name: "双卡片互同步测试",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "test2",
      intent_contract: null,
      workspace_dir: cfg.server.workspace_root,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/sync2",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_a2",
      thread_a_root_msg_id: "om_root2",
      worker_chat_id: "oc_w2",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-089", {
      messageId: "om_card_A",
      role: "commander",
      kind: "stage_acceptance",
      stage: "research",
      createdAt: new Date().toISOString(),
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-089", {
      messageId: "om_card_B",
      role: "commander",
      kind: "stage_acceptance",
      stage: "research",
      createdAt: new Date().toISOString(),
    });

    const cardResp = await app.feishuChannel.handleCardAction({
      actionValue: {
        action: "stage_decision",
        runId: "SA-20261213-089",
        stage: "research",
        decision: "approve",
      },
      operatorOpenId: cfg.feishu.owner_open_id,
      openMessageId: "om_card_A",
    });
    assert.equal((cardResp.card as { type?: string } | undefined)?.type, "raw");
    assert.equal(patchedCalls.length, 1);
    assert.equal(patchedCalls[0]?.messageId, "om_card_B");

    // Case 3: Resolving arbitration via Dashboard patches the Feishu arbitration card
    patchedCalls.length = 0;
    app.store.createArbitration({
      id: "arb_sync_1",
      run_id: "SA-20261213-089",
      phase: "dev_phase1",
      round: 3,
      summary: "分歧摘要",
      options_json: JSON.stringify(["批准当前版本继续", "取消任务"]),
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-089", {
      messageId: "om_arb_card_1",
      role: "commander",
      kind: "arbitration",
      arbitrationId: "arb_sync_1",
      createdAt: new Date().toISOString(),
    });
    await app.feishuChannel.resolveArbitration("arb_sync_1", "取消任务", "dashboard_owner", {
      triggerSource: "dashboard",
    });
    assert.equal(patchedCalls.length, 1);
    assert.equal(patchedCalls[0]?.messageId, "om_arb_card_1");
    assert.ok(JSON.stringify(patchedCalls[0]?.card).includes("已完成仲裁：取消任务（来自项目看板）"));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Commander (SA-先知) summarizes every prompt into a clean <=20-char semantic title in single pass", async () => {
  assert.equal(
    sanitizeSummarizedTitle("标题：「魔兽世界阿尔萨斯堕落与观念转变分析」。"),
    "魔兽世界阿尔萨斯堕落与观念转变分析",
  );
  assert.equal(
    sanitizeSummarizedTitle('  标题：《小学奥数威佐夫博弈必胜序列图文证明》！\n附注说明'),
    "小学奥数威佐夫博弈必胜序列图文证明",
  );
  assert.ok(sanitizeSummarizedTitle("一二三四五六七八九十一二三四五六七八九十多余字").length <= 20);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-title-sum-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const commanderCalls: string[] = [];
  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      commanderCalls.push(ctx.systemPrompt);
      if (ctx.systemPrompt.includes("统一前置需求理解引擎")) {
        return {
          text: JSON.stringify({
            title: "魔兽世界阿尔萨斯堕落与观念转变分析",
            needsClarification: false,
            reason: "需求清晰",
            questions: [],
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: "《europe项目权威数据源采集与验证》",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 10,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  try {
    // 1. Direct summarizeProjectTitle runs commander even for short prompts and strips brackets
    const directTitle = await app.feishuChannel.summarizeProjectTitle("研究下 europe 数据", 5000);
    assert.equal(directTitle, "europe项目权威数据源采集与验证");
    assert.ok(directTitle.length <= 20);

    // 2. Clarifier single-pass returns both title and clarity verdict
    const assessment = await new IntentClarifier(app.agentRegistry).assess({
      prompt: "分析一下魔兽世界故事里阿尔萨斯的故事，尤其是他如何在出拯救自己子民的执念下变成亡灵首领的",
      kind: "research",
      workspaceDir: cfg.server.workspace_root,
    });
    assert.equal(assessment.title, "魔兽世界阿尔萨斯堕落与观念转变分析");
    assert.equal(assessment.needsClarification, false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("IntentCatalog loads config/intents.yaml, hot-reloads additions, and enforces whitelist fallback", () => {
  const prodCatalog = new IntentCatalog("config/intents.yaml");
  const prodCfg = prodCatalog.getConfig();
  assert.equal(prodCfg.defaultIntent.id, "default");
  const mathIntent = prodCatalog.resolveById("problem_explanation");
  assert.equal(mathIntent.id, "problem_explanation");
  assert.equal(mathIntent.name, "题目讲解");
  assert.ok(mathIntent.docStyleSystemPrompt.includes("2023 年秋季上小学一年级"));
  assert.ok(mathIntent.docStyleSystemPrompt.includes("解题步骤"));
  // Unknown intent falls back strictly to default
  assert.equal(prodCatalog.resolveById("non_existent_intent").id, "default");

  // Hot-reload test with temporary YAML file
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-intents-hot-"));
  const yamlPath = path.join(tmp, "intents.yaml");
  try {
    fs.writeFileSync(
      yamlPath,
      [
        "default_intent:",
        '  id: "default"',
        '  name: "默认意图"',
        '  description: "默认"',
        "intents:",
        '  - id: "problem_explanation"',
        '    name: "题目讲解"',
        '    description: "讲题"',
        '    doc_style_system_prompt: "面向竞赛优等生讲题"',
      ].join("\n"),
      "utf8",
    );
    const catalog = new IntentCatalog(yamlPath);
    assert.equal(catalog.getConfig().intents.length, 1);

    // Append a second intent and bump mtime
    const nextTime = new Date(Date.now() + 2000);
    fs.writeFileSync(
      yamlPath,
      [
        "default_intent:",
        '  id: "default"',
        '  name: "默认意图"',
        '  description: "默认"',
        "intents:",
        '  - id: "problem_explanation"',
        '    name: "题目讲解"',
        '    description: "讲题"',
        '    doc_style_system_prompt: "面向竞赛优等生讲题"',
        '  - id: "paper_review"',
        '    name: "论文精读"',
        '    description: "学术论文精读与复现评估"',
        '    doc_style_system_prompt: "按背景/方法/实验/局限四段精读"',
      ].join("\n"),
      "utf8",
    );
    fs.utimesSync(yamlPath, nextTime, nextTime);

    assert.equal(catalog.getConfig().intents.length, 2);
    assert.equal(catalog.resolveById("paper_review").name, "论文精读");
    assert.ok(catalog.buildDocStylePromptForIntent("paper_review").includes("四段精读"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Commander runs unified single-call multimodal OCR + semantic routing + intent whitelist & propagates style prompt to planner", async () => {
  // 1. Parse post message containing text + img
  const postRaw = JSON.stringify({
    title: "",
    content: [
      [
        { tag: "text", text: "帮我讲解一下这道题" },
        { tag: "img", image_key: "img_v3_math_01" },
      ],
    ],
  });
  assert.equal(parseFeishuMessageText("post", postRaw), "帮我讲解一下这道题");
  assert.equal(parseFeishuMessageText("image", JSON.stringify({ image_key: "img_only_1" })), "");
  const extracted = extractFeishuImageRefs("post", postRaw, "om_post_1");
  assert.deepEqual(extracted, [{ messageId: "om_post_1", imageKey: "img_v3_math_01" }]);

  // 2. End-to-end single-call commander (Vision/OCR + WorkflowKind + Intent + Title + Clarification) -> Planner & Reviewer
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-img-intent-e2e-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const callOrder: string[] = [];
  let unifiedUserPrompt = "";
  let plannerSystemPrompt = "";
  let plannerUserPrompt = "";
  let reviewerSystemPrompt = "";

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander" && ctx.systemPrompt.includes("统一前置需求理解引擎")) {
        callOrder.push("unified_intake");
        unifiedUserPrompt = ctx.messages.map((m) => String(m.content)).join("\n");
        return {
          text: [
            "```json",
            JSON.stringify({
              action: "start_workflow",
              workflowKind: "research",
              title: "方格涂色9个2×2安全屋精讲",
              intentId: "problem_explanation",
              intentReason: "OCR 提取内容为小学奥数涂色证明题并附带参考答案",
              needsClarification: false,
              reason: "题干与目标清晰",
              questions: [],
            }),
            "```",
            ATTACHMENT_CONTENT_DELIMITER,
            '【OCR 原题】第 8 题：6x6 方格表甲涂 1x3 红条、乙涂 2x2 蓝块，求最多剩几个空格（公式 \\frac{36}{4} = 9）。【图中参考答案】直接说"取 9 个 2x2 区域"，未解释为何不能取全部 25 个。',
          ].join("\n"),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner") {
        callOrder.push("planner");
        plannerSystemPrompt = ctx.systemPrompt;
        plannerUserPrompt = ctx.messages.map((m) => String(m.content)).join("\n");
        return {
          text: '<title>方格涂色精讲</title><h1 seq="auto">完整解题步骤</h1><p>严谨证明</p>',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [{ tool: "read_file", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString() }],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "plan_reviewer") {
        callOrder.push("plan_reviewer");
        reviewerSystemPrompt = ctx.systemPrompt;
        return {
          text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "符合题目讲解规范", "issues": []}\n```',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: "ok",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        durationMs: 5,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  app.feishuChannel.setImageDownloader(async (_msgId, _imgKey, destPath) => {
    fs.writeFileSync(destPath, Buffer.from("fake-png-bytes"));
  });

  try {
    const res = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_img_intent_1",
      botRole: "commander",
      chatId: "oc_thread_img",
      messageId: "om_post_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "帮我讲解一下这道题",
      images: extracted,
    });

    assert.equal(res.accepted, true);
    assert.ok(res.runId);

    // Wait briefly for detached research phase to complete
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !callOrder.includes("plan_reviewer")) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // Strict single-call order: ONLY 1 commander call (unified_intake), then planner & plan_reviewer!
    assert.deepEqual(callOrder.slice(0, 3), [
      "unified_intake",
      "planner",
      "plan_reviewer",
    ]);
    assert.equal(callOrder.filter((c) => c === "unified_intake").length, 1);
    assert.ok(unifiedUserPrompt.includes("本地附件路径"));
    assert.ok(plannerUserPrompt.includes("6x6 方格表"));
    assert.ok(plannerUserPrompt.includes("\\frac{36}{4} = 9"));

    // Run metadata & intent contract record matched intent + OCR + archived image
    const run = app.store.getWorkflowRun(res.runId!);
    assert.equal(run?.project_name, "方格涂色9个2×2安全屋精讲");
    assert.ok(run?.intent_contract?.includes('id="problem_explanation"'));
    assert.ok(run?.intent_contract?.includes("6x6 方格表"));
    const meta = JSON.parse(run?.metadata_json || "{}") as {
      intent_id?: string;
      intent_name?: string;
      inbound_images?: string[];
    };
    assert.equal(meta.intent_id, "problem_explanation");
    assert.equal(meta.intent_name, "题目讲解");
    assert.equal(meta.inbound_images?.length, 1);
    assert.ok(fs.existsSync(meta.inbound_images![0]!));

    // Planner & Reviewer MUST both receive the "题目讲解" doc_style_system_prompt!
    assert.ok(plannerSystemPrompt.includes("2023 年秋季上小学一年级"));
    assert.ok(plannerSystemPrompt.includes("解题步骤"));
    assert.ok(reviewerSystemPrompt.includes("题目讲解"));
    assert.ok(reviewerSystemPrompt.includes("2023 年秋季上小学一年级"));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Unified Rework Pipeline: Feishu card 打回返工 waits for prompt, then reuses multimodal PDF intake + existing intent + existing worker group without re-classifying", async () => {
  // 1. Attachment parser supports PDF file messages alongside image & post
  const pdfRaw = JSON.stringify({ file_key: "file_v3_math_pdf", file_name: "奥数真题详解.pdf" });
  assert.equal(parseFeishuMessageText("file", pdfRaw), "");
  const pdfRefs = extractFeishuAttachmentRefs("file", pdfRaw, "om_pdf_rework_1");
  assert.deepEqual(pdfRefs, [
    {
      messageId: "om_pdf_rework_1",
      kind: "file",
      fileKey: "file_v3_math_pdf",
      fileName: "奥数真题详解.pdf",
    },
  ]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-unified-rework-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const events: string[] = [];
  let clarifierCalled = 0;
  let plannerPromptSeen = "";
  let plannerSystemSeen = "";

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander" && ctx.systemPrompt.includes("多模态附件理解与 OCR")) {
        events.push("multimodal_pdf_intake");
        return {
          text: [
            JSON.stringify({
              action: "rework_task",
              stage: "research",
              repoHint: null,
              clarificationUseDefaults: false,
              arbitrationOutcome: null,
              qaAnswer: null,
            }),
            ATTACHMENT_CONTENT_DELIMITER,
            "【PDF 提取】第 3 页给出了反例构造：当 2×2 蓝块错位排列时，剩余空格可达 12 个。",
          ].join("\n"),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "commander" && ctx.systemPrompt.includes("意图白名单")) {
        clarifierCalled += 1;
        events.push("unexpected_intent_reclassify");
        return {
          text: JSON.stringify({
            title: "不应该被重分类",
            intentId: "default",
            needsClarification: false,
            questions: [],
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          durationMs: 5,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner") {
        events.push("planner_rework");
        plannerSystemSeen = ctx.systemPrompt;
        plannerPromptSeen = ctx.messages.map((m) => String(m.content)).join("\n");
        return {
          text: '<title>SA-20261213-077 | 方案 | 方格涂色精讲</title><h1 seq="auto">返工修订版</h1><p>结合 PDF 反例完善证明</p>',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [
            {
              tool: "read_file",
              input: {},
              outputPreview: "pdf",
              isError: false,
              timestamp: new Date().toISOString(),
            },
          ],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "plan_reviewer") {
        events.push("reviewer_rework");
        return {
          text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "返工版严谨完整", "issues": []}\n```',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          durationMs: 5,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: "ok",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        durationMs: 5,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  const downloadedKinds: Array<{ kind: string; ext: string }> = [];
  app.feishuChannel.setResourceDownloader(async (ref, destPath) => {
    downloadedKinds.push({ kind: ref.kind, ext: path.extname(destPath) });
    fs.writeFileSync(destPath, Buffer.from("%PDF-1.4 fake pdf bytes"));
  });

  const patchedCards: Array<{ messageId: string; cardJson: string }> = [];
  app.feishuChannel.setCardPatcher(async (_role, messageId, card) => {
    patchedCards.push({ messageId, cardJson: JSON.stringify(card) });
  });

  try {
    const runWs = path.join(cfg.server.workspace_root, "SA-20261213-077");
    fs.mkdirSync(runWs, { recursive: true });
    app.store.createWorkflowRun({
      run_id: "SA-20261213-077",
      project_name: "方格涂色精讲",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "帮我讲解方格涂色奥数题",
      intent_contract: "<intent-contract>original</intent-contract>",
      workspace_dir: runWs,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: "https://my.feishu.cn/docx/existing_doc_77",
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_thread_77",
      thread_a_root_msg_id: "om_root_77",
      worker_chat_id: "oc_existing_group_77",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: JSON.stringify({
        intent_id: "problem_explanation",
        intent_name: "题目讲解",
        research_chat_id: "oc_existing_group_77",
      }),
    });
    app.store.bindChannel({
      id: "bind_ta_77",
      run_id: "SA-20261213-077",
      binding_type: "thread_a",
      chat_id: "oc_thread_77",
      root_message_id: "om_root_77",
    });
    app.feishuChannel.trackInteractiveCard("SA-20261213-077", {
      messageId: "om_card_grp_77",
      role: "commander",
      kind: "stage_acceptance",
      stage: "research",
      createdAt: new Date().toISOString(),
    });

    // Step 1: User clicks "打回返工" on Feishu card -> MUST NOT launch blind rework!
    const cardResp = await app.feishuChannel.handleCardAction({
      actionValue: {
        action: "stage_decision",
        runId: "SA-20261213-077",
        stage: "research",
        decision: "rework",
      },
      operatorOpenId: cfg.feishu.owner_open_id,
      openMessageId: "om_card_thread_77",
    });
    assert.equal((cardResp.toast as { type?: string } | undefined)?.type, "success");
    assert.ok(JSON.stringify(cardResp.card).includes("请在话题中回复修改原因或建议"));
    assert.equal(patchedCards.length, 1);
    assert.ok(patchedCards[0]!.cardJson.includes("等待您在话题中回复修改原因或建议"));

    // SA-先知 MUST reply in Thread A asking for the rejection reason / revision advice
    const outboxAfterRework = app.store.listOutbox(20);
    const commanderPromptReply = outboxAfterRework.find(
      (m) => m.run_id === "SA-20261213-077" && m.target_type === "reply",
    );
    assert.ok(commanderPromptReply);
    assert.ok(commanderPromptReply!.payload_json.includes("收到，已为您打回调研返工"));
    assert.ok(commanderPromptReply!.payload_json.includes("打回的原因"));

    const afterCardRun = app.store.getWorkflowRun("SA-20261213-077")!;
    assert.equal(afterCardRun.status, "调研待验收");
    assert.equal(afterCardRun.phase, "research_awaiting_rework_input");
    const afterCardMeta = JSON.parse(afterCardRun.metadata_json || "{}") as Record<string, unknown>;
    assert.equal(afterCardMeta.awaiting_rework_input, true);
    assert.equal(afterCardMeta.rework_stage, "research");
    assert.equal(events.length, 0); // ZERO blind planner run!

    // Step 2: User replies in Thread A with a PDF attachment + natural prompt (no magic keywords!)
    const reworkRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_rework_pdf_77",
      botRole: "commander",
      chatId: "oc_thread_77",
      messageId: "om_pdf_rework_1",
      rootId: "om_root_77",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "参考这份 PDF 第 3 页的思路",
      attachments: pdfRefs,
    });
    assert.equal(reworkRes.accepted, true);
    assert.equal(reworkRes.runId, "SA-20261213-077");

    // Wait briefly for detached rework workflow to complete
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !events.includes("reviewer_rework")) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // Verify unified pipeline invariants:
    // 1) Shared Stage 1 multimodal intake ran on the PDF with `.pdf` preserved
    assert.deepEqual(downloadedKinds, [{ kind: "file", ext: ".pdf" }]);
    assert.deepEqual(events, ["multimodal_pdf_intake", "planner_rework", "reviewer_rework"]);
    // 2) Intent classification & re-titling were SKIPPED (intent + title preserved)
    assert.equal(clarifierCalled, 0);
    const finalRun = app.store.getWorkflowRun("SA-20261213-077")!;
    assert.equal(finalRun.project_name, "方格涂色精讲");
    assert.equal(finalRun.worker_chat_id, "oc_existing_group_77");
    const finalMeta = JSON.parse(finalRun.metadata_json || "{}") as {
      intent_id?: string;
      research_chat_id?: string;
      awaiting_rework_input?: boolean;
      inbound_attachments?: string[];
    };
    assert.equal(finalMeta.intent_id, "problem_explanation");
    assert.equal(finalMeta.research_chat_id, "oc_existing_group_77");
    assert.equal(finalMeta.awaiting_rework_input, false);
    assert.equal(finalMeta.inbound_attachments?.length, 1);
    assert.ok(finalMeta.inbound_attachments![0]!.endsWith(".pdf"));
    assert.ok(fs.existsSync(finalMeta.inbound_attachments![0]!));

    // 3) Planner received BOTH the PDF OCR content + archived .pdf path + original "题目讲解" style!
    assert.ok(plannerPromptSeen.includes("当 2×2 蓝块错位排列时"));
    assert.ok(plannerPromptSeen.includes(".pdf"));
    assert.ok(plannerSystemSeen.includes("2023 年秋季上小学一年级"));

    // Step 3: Dashboard "重启研发" (reopen on 研发成功) ALSO waits for Thread A prompt without launching a blind run!
    app.store.createWorkflowRun({
      run_id: "SA-20261213-078",
      project_name: "重启研发等待测试",
      kind: "development",
      status: "研发成功",
      phase: "development_approved",
      prompt: "开发测试服务",
      intent_contract: null,
      workspace_dir: runWs,
      repo_url: "windless0530/demo",
      repo_dir: null,
      branch_name: "feat/SA-20261213-078",
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_thread_78",
      thread_a_root_msg_id: "om_root_78",
      worker_chat_id: "oc_dev_group_78",
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: JSON.stringify({ dev_chat_id: "oc_dev_group_78" }),
    });
    const reopenEventsBefore = events.length;
    await app.feishuChannel.applyStageDecision({
      runId: "SA-20261213-078",
      decision: "reopen",
      decidedBy: "dashboard_owner",
      triggerSource: "dashboard",
    });
    const reopenedRun = app.store.getWorkflowRun("SA-20261213-078")!;
    assert.equal(reopenedRun.status, "研发待验收");
    assert.equal(reopenedRun.phase, "dev_awaiting_rework_input");
    const reopenMeta = JSON.parse(reopenedRun.metadata_json || "{}") as Record<string, unknown>;
    assert.equal(reopenMeta.awaiting_rework_input, true);
    assert.equal(reopenMeta.rework_stage, "development");
    assert.equal(events.length, reopenEventsBefore); // ZERO blind dev run!
    const devReopenReply = app.store
      .listOutbox(30)
      .find((m) => m.run_id === "SA-20261213-078" && m.target_type === "reply");
    assert.ok(devReopenReply);
    assert.ok(devReopenReply!.payload_json.includes("收到，已为您重启研发"));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Multi-User Atomic RBAC, Quota Gate, and Route B External Group (oc_850acfe407e55da77730fbb1ec748281)", async () => {
  // 1. Atomic permissions check (no combinatorial permission names)
  assert.deepEqual(requiredPermissionsForWorkflowKind("research"), ["workflow:research"]);
  assert.deepEqual(requiredPermissionsForWorkflowKind("development"), ["workflow:development"]);
  assert.deepEqual(requiredPermissionsForWorkflowKind("research_then_development"), [
    "workflow:research",
    "workflow:development",
  ]);

  const prodDir = new UserDirectory("config/users.yaml");
  assert.equal(prodDir.isExternalIntakeChat("oc_850acfe407e55da77730fbb1ec748281"), true);
  const tulip = prodDir.findById("usr_tulip");
  assert.ok(tulip);
  assert.equal(tulip!.role, "member");
  assert.equal(tulip!.isExternal, true);
  assert.equal(tulip!.workerDeliveryMode, "worker_group");
  assert.equal(userHasAllPermissions(tulip!, ["workflow:research"]), true);
  assert.equal(userHasAllPermissions(tulip!, ["workflow:development"]), false);
  assert.equal(userHasAllPermissions(tulip!, ["dashboard:read"]), false);

  // 2. End-to-end Route B external group + RBAC + Quota + Role-aware cards + Dashboard requester DTO
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-multiuser-rbac-"));
  const usersYamlPath = path.join(tmp, "users.yaml");
  fs.writeFileSync(
    usersYamlPath,
    [
      "external_intake_chats:",
      '  - "oc_850acfe407e55da77730fbb1ec748281"',
      "users:",
      '  - id: "usr_elio"',
      '    union_id: "on_8bd1b808ef076f86642923601b6acf56"',
      '    open_id: "ou_f70e9c988c9daaeae25115fbfc8bbfd1"',
      '    display_name: "Elio"',
      '    role: "owner"',
      '    status: "active"',
      "    is_external: false",
      '  - id: "usr_tulip"',
      '    union_id: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa"',
      '    open_id: "ou_41f3bc21e6f1cd062d348775774e4334"',
      '    display_name: "tulip"',
      '    role: "member"',
      '    status: "active"',
      "    is_external: true",
      '    worker_delivery_mode: "thread_relay"',
      "    allowed_intake_chats:",
      '      - "oc_850acfe407e55da77730fbb1ec748281"',
      "    quota:",
      "      max_daily_runs: 1",
      "      max_monthly_runs: 10",
      "      max_active_runs: 1",
      "      max_reworks_per_run: 1",
      "      max_monthly_tokens: 100000",
    ].join("\n"),
    "utf8",
  );

  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.users = { config_file: usersYamlPath };
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  let reviewerDone = false;
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander" && ctx.systemPrompt.includes("统一前置需求理解引擎")) {
        const userText = ctx.messages.map((m) => String(m.content)).join("\n");
        const isPureDev = userText.includes("开发一个监控脚本");
        const isChained = userText.includes("如果可行就直接实现");
        return {
          text: JSON.stringify({
            action: "start_workflow",
            workflowKind: isPureDev
              ? "development"
              : isChained
                ? "research_then_development"
                : "research",
            title: isPureDev ? "监控脚本开发任务" : "小学奥数题图文精讲",
            intentId: isPureDev ? "default" : "problem_explanation",
            needsClarification: false,
            questions: [],
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner") {
        return {
          text: '<title>方案</title><h1 seq="auto">核心解答</h1><p>详细步骤</p>',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [
            { tool: "read_file", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString() },
          ],
          usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "plan_reviewer") {
        reviewerDone = true;
        return {
          text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "通过", "issues": []}\n```',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 50, outputTokens: 50, totalTokens: 100 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: "ok",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 5,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });
  // Keep test 100% offline/hermetic: stub Feishu doc publishing and verify requester args
  let publishedRequesterUnionId: string | null | undefined;
  let publishedRequesterChatId: string | null | undefined;
  const ch = app.feishuChannel as unknown as {
    larkCli: {
      publishOrUpdateTaskDocument: (p: {
        requesterUnionId?: string | null;
        requesterChatId?: string | null;
      }) => Promise<{
        documentId: string;
        url: string;
        title: string;
        docFormat: "xml";
        usedUserFallback: boolean;
        ownerPermissionGranted: boolean;
      }>;
    };
  };
  ch.larkCli.publishOrUpdateTaskDocument = async (p) => {
    publishedRequesterUnionId = p.requesterUnionId;
    publishedRequesterChatId = p.requesterChatId;
    return {
      documentId: "doxcnMockTulip",
      url: "https://my.feishu.cn/docx/doxcnMockTulip",
      title: "mock",
      docFormat: "xml",
      usedUserFallback: false,
      ownerPermissionGranted: true,
    };
  };
  const { host, port } = await app.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    const extChatId = "oc_850acfe407e55da77730fbb1ec748281";
    const cmdOpenId = cfg.feishu.bots.commander.open_id;

    // A) Normal chat in external group WITHOUT @SA-先知 MUST be ignored
    const ignored = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_ext_no_mention",
      botRole: "commander",
      chatId: extChatId,
      chatType: "group",
      messageId: "om_ext_1",
      senderOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "晚上吃什么？",
      mentions: [],
    });
    assert.equal(ignored.accepted, false);
    assert.equal(ignored.reason, "group_not_mentioned");

    // B) Explicit development request by member MUST be blocked politely (missing workflow:development)
    const devDenied = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_ext_dev_denied",
      botRole: "commander",
      chatId: extChatId,
      chatType: "group",
      messageId: "om_ext_2",
      senderOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "@SA-先知 帮我开发一个监控脚本",
      mentions: [{ openId: cmdOpenId, name: "SA-先知" }],
    });
    assert.equal(devDenied.accepted, true);
    assert.equal(devDenied.runId, undefined);
    const denyOutbox = app.store.listOutbox(20).find((m) => m.target_id === "om_ext_2");
    assert.ok(denyOutbox?.payload_json.includes("workflow:development"));

    // C) Chained request by member safely degrades to research-only, records requester, hides dev/dashboard buttons!
    const okRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_ext_research_ok",
      botRole: "commander",
      chatId: extChatId,
      chatType: "group",
      messageId: "om_ext_3",
      senderOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "@SA-先知 先调研一下这道小学奥数题，如果可行就直接实现",
      mentions: [{ openId: cmdOpenId, name: "SA-先知" }],
    });
    assert.equal(okRes.accepted, true);
    assert.ok(okRes.runId);

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      (!reviewerDone || app.store.getWorkflowRun(okRes.runId!)?.status !== "调研待验收")
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }

    const run = app.store.getWorkflowRun(okRes.runId!)!;
    assert.equal(run.status, "调研待验收");
    assert.equal(run.kind, "research"); // safely degraded from research_then_development
    assert.equal(run.requester_user_id, "usr_tulip");
    assert.equal(run.requester_union_id, "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa");
    assert.equal(run.worker_chat_id, null); // Route B thread_relay -> no separate worker group
    assert.equal(publishedRequesterUnionId, "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa");
    assert.equal(publishedRequesterChatId, extChatId);

    // Acceptance card sent in thread MUST hide "通过并启动研发" and "打开项目看板" for member!
    const accCardMsg = app.store
      .listOutbox(50)
      .find((m) => m.run_id === run.run_id && m.target_type === "card" && m.idempotency_key.startsWith("research_ready_card:"));
    assert.ok(accCardMsg);
    assert.ok(!accCardMsg!.payload_json.includes("通过并启动研发"));
    assert.ok(!accCardMsg!.payload_json.includes("打开项目看板"));
    assert.ok(accCardMsg!.payload_json.includes("验收通过"));
    // Acceptance card for external requester MUST @ both Owner AND requester!
    assert.ok(accCardMsg!.payload_json.includes("<at id=ou_f70e9c988c9daaeae25115fbfc8bbfd1></at>"));
    assert.ok(accCardMsg!.payload_json.includes("<at id=ou_41f3bc21e6f1cd062d348775774e4334></at>"));

    // Thread A MUST NOT receive noisy planner/reviewer working chatter!
    const noisyThreadReplies = app.store
      .listOutbox(50)
      .filter(
        (m) =>
          m.run_id === run.run_id &&
          m.target_type === "reply" &&
          (m.payload_json.includes("【SA-方案-导师】") || m.payload_json.includes("【SA-方案-圣裁】")),
      );
    assert.equal(noisyThreadReplies.length, 0);

    // Token usage ledger recorded usage under usr_tulip!
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    assert.ok(app.store.sumUserTokensSince("usr_tulip", monthStart.toISOString()) >= 400);

    // D) Second new task same day hits max_daily_runs: 1 quota gate
    const quotaBlocked = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_ext_quota_hit",
      botRole: "commander",
      chatId: extChatId,
      chatType: "group",
      messageId: "om_ext_4",
      senderOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "@SA-先知 再帮我调研另一道题",
      mentions: [{ openId: cmdOpenId, name: "SA-先知" }],
    });
    assert.equal(quotaBlocked.accepted, true);
    assert.equal(quotaBlocked.runId, undefined);
    const quotaMsg = app.store.listOutbox(50).find((m) => m.target_id === "om_ext_4");
    assert.ok(quotaMsg?.payload_json.includes("每日配额上限"));

    // E) Object-level AuthZ: tulip CANNOT approve Elio's task card
    app.store.createWorkflowRun({
      run_id: "SA-20261213-990",
      project_name: "Elio专属任务",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "owner task",
      intent_contract: null,
      workspace_dir: cfg.server.workspace_root,
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_owner_p2p",
      thread_a_root_msg_id: "om_owner_root",
      worker_chat_id: null,
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
      requester_user_id: "usr_elio",
      requester_union_id: "on_8bd1b808ef076f86642923601b6acf56",
      requester_open_id: "ou_f70e9c988c9daaeae25115fbfc8bbfd1",
    });
    const crossUserCard = await app.feishuChannel.handleCardAction({
      actionValue: { action: "stage_decision", runId: "SA-20261213-990", stage: "research", decision: "approve" },
      operatorOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      operatorUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
    });
    assert.equal((crossUserCard.toast as { type?: string })?.type, "warning");
    assert.equal(app.store.getWorkflowRun("SA-20261213-990")?.status, "调研待验收");

    // E2) Owner supremacy: Elio (owner) CAN approve tulip's task card with zero quota limits!
    const ownerApproveTulip = await app.feishuChannel.handleCardAction({
      actionValue: { action: "stage_decision", runId: run.run_id, stage: "research", decision: "approve" },
      operatorOpenId: "ou_f70e9c988c9daaeae25115fbfc8bbfd1",
      operatorUnionId: "on_8bd1b808ef076f86642923601b6acf56",
    });
    assert.equal((ownerApproveTulip.toast as { type?: string })?.type, "success");
    assert.equal(app.store.getWorkflowRun(run.run_id)?.status, "调研成功");

    // F) Dashboard projects API returns requester nickname/role & supports ?requester=usr_tulip filter + /api/users
    const filtered = (await fetch(`${baseUrl}/api/dashboard/projects?requester=usr_tulip`).then((r) =>
      r.json(),
    )) as { projects: Array<{ runId: string; requester?: { id: string; displayName: string; role: string } }>; requesters: unknown[] };
    assert.equal(filtered.projects.length, 1);
    assert.equal(filtered.projects[0]!.runId, run.run_id);
    assert.equal(filtered.projects[0]!.requester?.displayName, "tulip");
    assert.equal(filtered.projects[0]!.requester?.role, "member");
    assert.ok(filtered.requesters.length >= 2);

    const usersApi = (await fetch(`${baseUrl}/api/users`).then((r) => r.json())) as {
      count: number;
      users: Array<{ id: string; usage: { dailyRuns: number; monthlyTokens: number } }>;
    };
    assert.equal(usersApi.count, 2);
    const tulipApi = usersApi.users.find((u) => u.id === "usr_tulip");
    assert.equal(tulipApi?.usage.dailyRuns, 1);
    assert.ok((tulipApi?.usage.monthlyTokens ?? 0) >= 400);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Unified Single-Call Intake: two-section parser handles formulas/quotes, greeting uses 1 LLM call, OCR dev keywords do not trip RBAC, and pure dev forces default intent", async () => {
  // 1. Two-section output parser handles LaTeX backslashes, quotes & markdown cleanly without breaking JSON
  const twoSec = parseUnifiedIntakeOutput(
    [
      "```json",
      '{"action":"start_workflow","workflowKind":"research","title":"快速排序边界分析","intentId":"problem_explanation","needsClarification":false,"questions":[]}',
      "```",
      ATTACHMENT_CONTENT_DELIMITER,
      '原题：请解释如何"写个脚本"并"修复 bug"，满足 $T(n) = \\Theta(n \\log n)$。',
    ].join("\n"),
    true,
  );
  assert.equal(twoSec.parsed?.workflowKind, "research");
  assert.equal(twoSec.parsed?.intentId, "problem_explanation");
  assert.ok(twoSec.attachmentSummaryMarkdown.includes('\\Theta(n \\log n)'));
  assert.ok(twoSec.attachmentSummaryMarkdown.includes('"写个脚本"'));

  // 2. End-to-end verification
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-unified-intake-"));
  const usersYamlPath = path.join(tmp, "users.yaml");
  fs.writeFileSync(
    usersYamlPath,
    [
      "external_intake_chats:",
      '  - "oc_850acfe407e55da77730fbb1ec748281"',
      "users:",
      '  - id: "usr_elio"',
      '    union_id: "on_8bd1b808ef076f86642923601b6acf56"',
      '    open_id: "ou_f70e9c988c9daaeae25115fbfc8bbfd1"',
      '    display_name: "Elio"',
      '    role: "owner"',
      '    status: "active"',
      "    is_external: false",
      '  - id: "usr_tulip"',
      '    union_id: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa"',
      '    open_id: "ou_41f3bc21e6f1cd062d348775774e4334"',
      '    display_name: "tulip"',
      '    role: "member"',
      '    status: "active"',
      "    is_external: true",
      '    worker_delivery_mode: "thread_relay"',
      "    allowed_intake_chats:",
      '      - "oc_850acfe407e55da77730fbb1ec748281"',
      "    quota:",
      "      max_daily_runs: 10",
      "      max_monthly_runs: 100",
      "      max_active_runs: 3",
      "      max_reworks_per_run: 5",
      "      max_monthly_tokens: 5000000",
    ].join("\n"),
    "utf8",
  );

  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.users = { config_file: usersYamlPath };
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  let commanderCalls = 0;
  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander") {
        commanderCalls += 1;
        const userText = ctx.messages.map((m) => String(m.content)).join("\n");
        if (userText.includes("你好！")) {
          return {
            text: JSON.stringify({
              action: "greeting",
              replyHint: "你好！我是 SA-先知，请直接发需求。",
              workflowKind: "research",
              needsClarification: false,
              questions: [],
            }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
            durationMs: 5,
            sessionId: ctx.sessionId,
          };
        }
        if (userText.includes("仓库 windless0530/demo")) {
          // Even if LLM mistakenly returned problem_explanation for pure development, engine MUST force default
          return {
            text: JSON.stringify({
              action: "start_workflow",
              workflowKind: "development",
              title: "修复登录接口空指针",
              repoHint: "windless0530/demo",
              intentId: "problem_explanation",
              needsClarification: false,
              questions: [],
            }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        return {
          text: [
            JSON.stringify({
              action: "start_workflow",
              workflowKind: "research",
              title: "算法题写脚本思路精讲",
              intentId: "problem_explanation",
              intentReason: "虽然题干出现写个脚本/修复bug，但本质是算法题讲解",
              needsClarification: false,
              questions: [],
            }),
            ATTACHMENT_CONTENT_DELIMITER,
            "【OCR 原题】某信息学竞赛题：请写个脚本并修复 bug 来模拟约瑟夫环过程。",
          ].join("\n"),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner") {
        return {
          text: '<title>算法题精讲</title><h1 seq="auto">解题步骤</h1><p>详细讲解</p>',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [{ tool: "read_file", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString() }],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "ok", "issues": []}\n```',
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 10,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });
  app.feishuChannel.setImageDownloader(async (_msgId, _imgKey, destPath) => {
    fs.writeFileSync(destPath, Buffer.from("fake-png-bytes"));
  });

  try {
    // A) Greeting runs strictly 1 unified commander LLM call (no regex pre-filter)
    const greetRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_greet_single_llm",
      botRole: "commander",
      chatId: "oc_owner_p2p",
      messageId: "om_greet_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "你好！",
    });
    assert.equal(greetRes.accepted, true);
    assert.equal(greetRes.runId, undefined);
    assert.equal(commanderCalls, 1);

    // B) Member (tulip, NO workflow:development) sends screenshot/prompt containing "写个脚本/修复 bug"
    //    Single unified commander call classifies it semantically as research + problem_explanation -> NOT blocked by RBAC!
    const tulipRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_tulip_coding_problem",
      botRole: "commander",
      chatId: "oc_850acfe407e55da77730fbb1ec748281",
      chatType: "group",
      messageId: "om_tulip_algo_1",
      senderOpenId: "ou_41f3bc21e6f1cd062d348775774e4334",
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "@SA-先知 帮我讲讲这道题怎么写个脚本修复 bug",
      mentions: [{ openId: cfg.feishu.bots.commander.open_id, name: "SA-先知" }],
      images: [{ messageId: "om_tulip_algo_1", imageKey: "img_algo_1" }],
    });
    assert.equal(tulipRes.accepted, true);
    assert.ok(tulipRes.runId);
    assert.equal(commanderCalls, 2); // Strictly 1 single commander call for this message!
    const tulipRun = app.store.getWorkflowRun(tulipRes.runId!)!;
    assert.equal(tulipRun.kind, "research");
    assert.equal(tulipRun.project_name, "算法题写脚本思路精讲");
    assert.ok(tulipRun.prompt.includes("约瑟夫环"));
    const tulipMeta = JSON.parse(tulipRun.metadata_json || "{}") as { intent_id?: string };
    assert.equal(tulipMeta.intent_id, "problem_explanation");

    // C) Owner pure development task forces intent_id = "default" & preserves LLM-extracted repoHint
    const devRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_owner_pure_dev",
      botRole: "commander",
      chatId: "oc_owner_p2p",
      messageId: "om_owner_dev_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "帮我直接修改代码修复登录空指针，仓库 windless0530/demo",
    });
    assert.equal(devRes.accepted, true);
    assert.ok(devRes.runId);
    assert.equal(commanderCalls, 3);
    const devRun = app.store.getWorkflowRun(devRes.runId!)!;
    assert.equal(devRun.kind, "development");
    assert.equal(devRun.repo_url, "windless0530/demo");
    const devMeta = JSON.parse(devRun.metadata_json || "{}") as { intent_id?: string };
    assert.equal(devMeta.intent_id, "default");
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Human-decision cards (clarification, arbitration, acceptance, repo-setup) @ Owner + requester with deduplication and omit @ when resolved", async () => {
  const ownerId = "ou_f70e9c988c9daaeae25115fbfc8bbfd1";
  const tulipId = "ou_41f3bc21e6f1cd062d348775774e4334";

  // 1. Deduplication helper
  assert.equal(
    formatCardMentionLine([ownerId, ownerId], "请确认："),
    `请确认：<at id=${ownerId}></at>`,
  );
  assert.equal(
    formatCardMentionLine([ownerId, tulipId], "请确认："),
    `请确认：<at id=${ownerId}></at> <at id=${tulipId}></at>`,
  );
  assert.equal(formatCardMentionLine([], "请确认："), "");

  // 2. Acceptance card: includes @ when pending, omits @ when resolved
  const pendingAcc = JSON.stringify(
    buildStageAcceptanceCard({
      stage: "research",
      runId: "SA-20261213-091",
      projectName: "测试验收",
      summaryLines: ["方案完成"],
      dashboardUrl: "https://elio.fans/super-agent",
      mentionOpenIds: [ownerId, tulipId],
    }),
  );
  assert.ok(pendingAcc.includes(`请确认验收：<at id=${ownerId}></at> <at id=${tulipId}></at>`));

  const resolvedAcc = JSON.stringify(
    buildStageAcceptanceCard({
      stage: "research",
      runId: "SA-20261213-091",
      projectName: "测试验收",
      summaryLines: ["方案完成"],
      dashboardUrl: "https://elio.fans/super-agent",
      mentionOpenIds: [ownerId, tulipId],
      resolvedBanner: "✅ 已确认验收通过",
    }),
  );
  assert.ok(!resolvedAcc.includes("<at id="));

  // 3. Arbitration card: includes @ when pending, omits @ when resolved
  const pendingArb = JSON.stringify(
    buildArbitrationCard("SA-20261213-091", "arb_91", "dev_phase1", "满 3 轮未决", undefined, [
      ownerId,
      tulipId,
    ]),
  );
  assert.ok(pendingArb.includes(`请人工仲裁：<at id=${ownerId}></at> <at id=${tulipId}></at>`));
  const resolvedArb = JSON.stringify(
    buildArbitrationCard("SA-20261213-091", "arb_91", "dev_phase1", "满 3 轮未决", "✅ 已完成仲裁", [
      ownerId,
      tulipId,
    ]),
  );
  assert.ok(!resolvedArb.includes("<at id="));

  // 4. Clarification & Repo-Setup cards
  const clarCard = JSON.stringify(
    buildClarificationCard({
      runId: "SA-20261213-091",
      projectName: "需求澄清测试",
      clarificationId: "clar_1",
      round: 1,
      questions: [{ id: "Q1", question: "部署方式？", recommendedDefault: "Docker", impact: "high" }],
      mentionOpenIds: [ownerId, ownerId],
    }),
  );
  assert.ok(clarCard.includes(`请确认澄清：<at id=${ownerId}></at>`));
  assert.equal(clarCard.split(`<at id=${ownerId}></at>`).length - 1, 1); // deduplicated!
  assert.ok(clarCard.includes('"resolve_clarification"'));

  const repoCard = JSON.stringify(
    buildRepoSetupCard({
      runId: "SA-20261213-091",
      projectName: "仓库确认测试",
      setupReason: "缺少 Git URL",
      mentionOpenIds: [ownerId, tulipId],
    }),
  );
  assert.ok(repoCard.includes(`请确认代码仓库：<at id=${ownerId}></at> <at id=${tulipId}></at>`));

  // 5. E2E clarification card delivery + button resolution for Owner (single @) and Member (double @)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-mention-cards-"));
  const usersYamlPath = path.join(tmp, "users.yaml");
  fs.writeFileSync(
    usersYamlPath,
    [
      "external_intake_chats:",
      '  - "oc_850acfe407e55da77730fbb1ec748281"',
      "users:",
      '  - id: "usr_elio"',
      '    union_id: "on_8bd1b808ef076f86642923601b6acf56"',
      `    open_id: "${ownerId}"`,
      '    display_name: "Elio"',
      '    role: "owner"',
      '    status: "active"',
      "    is_external: false",
      '  - id: "usr_tulip"',
      '    union_id: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa"',
      `    open_id: "${tulipId}"`,
      '    display_name: "tulip"',
      '    role: "member"',
      '    status: "active"',
      "    is_external: true",
      '    worker_delivery_mode: "thread_relay"',
      "    allowed_intake_chats:",
      '      - "oc_850acfe407e55da77730fbb1ec748281"',
    ].join("\n"),
    "utf8",
  );

  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.users = { config_file: usersYamlPath };
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander") {
        return {
          text: JSON.stringify({
            action: "start_workflow",
            workflowKind: "research",
            title: "高歧义方案需求澄清",
            intentId: "default",
            needsClarification: true,
            reason: "需要确认目标受众",
            questions: [
              { id: "Q1", question: "面向哪个版本？", recommendedDefault: "最新版本", impact: "high" },
            ],
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "ok", "issues": []}\n```',
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [{ tool: "read_file", input: {}, outputPreview: "ok", isError: false, timestamp: new Date().toISOString() }],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 10,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  try {
    // A) Owner's own task -> clarification card @ ONLY Owner
    const ownerRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_clar_owner",
      botRole: "commander",
      chatId: "oc_owner_p2p",
      messageId: "om_clar_owner_1",
      senderOpenId: ownerId,
      text: "帮我调研一个新架构方案",
    });
    assert.ok(ownerRes.runId);
    const ownerCard = app.store
      .listOutbox(20)
      .find((m) => m.run_id === ownerRes.runId && m.target_type === "card" && m.idempotency_key.startsWith("clar_card:"));
    assert.ok(ownerCard);
    assert.ok(ownerCard!.payload_json.includes(`<at id=${ownerId}></at>`));
    assert.ok(!ownerCard!.payload_json.includes(`<at id=${tulipId}></at>`));
    assert.equal(ownerCard!.payload_json.split(`<at id=${ownerId}></at>`).length - 1, 1);

    // B) Tulip's task -> clarification card @ BOTH Owner AND Tulip; clicking "按默认开始" resolves card!
    const tulipRes = await app.feishuChannel.handleInboundEvent({
      eventId: "evt_clar_tulip",
      botRole: "commander",
      chatId: "oc_850acfe407e55da77730fbb1ec748281",
      chatType: "group",
      messageId: "om_clar_tulip_1",
      senderOpenId: tulipId,
      senderUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      text: "@SA-先知 帮我调研一个新学习计划",
      mentions: [{ openId: cfg.feishu.bots.commander.open_id, name: "SA-先知" }],
    });
    assert.ok(tulipRes.runId);
    const tulipCard = app.store
      .listOutbox(30)
      .find((m) => m.run_id === tulipRes.runId && m.target_type === "card" && m.idempotency_key.startsWith("clar_card:"));
    assert.ok(tulipCard);
    assert.ok(tulipCard!.payload_json.includes(`<at id=${ownerId}></at> <at id=${tulipId}></at>`));

    // Clicking "按默认开始" resolves clarification card and removes @ mentions
    const actionRes = await app.feishuChannel.handleCardAction({
      actionValue: {
        action: "resolve_clarification",
        runId: tulipRes.runId!,
        clarificationId: `clar_${tulipRes.runId}_r1`,
        useDefaults: true,
      },
      operatorOpenId: tulipId,
      operatorUnionId: "on_d2d8fb3b682597c02c1a3d5c7dd4bcaa",
      openMessageId: "om_clar_card_msg_1",
    });
    assert.equal((actionRes.toast as { type?: string })?.type, "success");
    const updatedCardJson = JSON.stringify(actionRes.card);
    assert.ok(updatedCardJson.includes("已采用推荐默认值"));
    assert.ok(!updatedCardJson.includes("<at id="));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Bound-thread single-call LLM router & doc-comment LLM judge: eliminates all NL regex traps with strictly 1 LLM call per event", async () => {
  const { DocCommentEditService } = await import("../../src/channels/feishu/doc-edit-tools.js");
  const { HarnessRegistry } = await import("../../src/agents/index.js");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-bound-llm-router-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  let commanderCalls = 0;
  let plannerCommentCalls = 0;
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      if (ctx.role === "commander") {
        commanderCalls += 1;
        const userText = ctx.messages.map((m) => String(m.content)).join("\n");
        if (userText.includes("你为什么修改了第二段")) {
          // Contains "修改", which used to trip REVISION_INSTRUCTION_RE -> LLM correctly returns contextual_qa with inline qaAnswer!
          return {
            text: JSON.stringify({
              action: "contextual_qa",
              qaAnswer: "第二段是为了补充边界条件才调整的，目前并未改动核心结论。",
            }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        if (userText.includes("不要通过，先改 Spec")) {
          // Contains "通过", which used to trip arbitration approve regex -> LLM correctly returns revise_more!
          return {
            text: JSON.stringify({
              action: "resolve_arbitration",
              arbitrationOutcome: "revise_more",
            }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        if (userText.includes("都可以你定吧")) {
          // Colloquial clarification default skip (no regex keyword) -> LLM sets clarificationUseDefaults: true!
          return {
            text: JSON.stringify({
              action: "answer_clarification",
              clarificationUseDefaults: true,
            }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        if (userText.includes("不做了关掉吧")) {
          return {
            text: JSON.stringify({ action: "cancel" }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        return {
          text: JSON.stringify({ action: "status" }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      if (ctx.role === "planner" && ctx.systemPrompt.includes("受控单文档评论处理模式")) {
        plannerCommentCalls += 1;
        const userText = ctx.messages.map((m) => String(m.content)).join("\n");
        if (userText.includes("写得很清楚，辛苦啦")) {
          return {
            text: "NO_CHANGE: 👌 感谢认可，如有需要随时批注！",
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        return {
          text: '<title>修订版</title><h1 seq="auto">核心指标</h1><p>已补齐数据</p>\nSUMMARY: 补齐第二段核心指标数据',
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }
      return {
        text: "ok",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        durationMs: 5,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  try {
    // 1. Anti-regex bound-thread QA ("你为什么修改了第二段？") -> 1 LLM call, inline qaAnswer, NO rework!
    const runQa = app.feishuChannel.createRunAndBindThread({
      prompt: "调研缓存方案",
      projectName: "缓存方案调研",
      kind: "research",
      chatId: "oc_bound_qa",
      rootMessageId: "om_bound_qa_root",
    });
    app.store.updateWorkflowRun(runQa.run_id, {
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
    });

    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_bound_qa_1",
      botRole: "commander",
      chatId: "oc_bound_qa",
      rootId: "om_bound_qa_root",
      messageId: "om_bound_qa_msg_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "你为什么修改了第二段？",
    });
    assert.equal(commanderCalls, 1); // Strictly 1 LLM call (inline qaAnswer, zero 2nd call!)
    assert.equal(app.store.getWorkflowRun(runQa.run_id)?.status, "调研待验收"); // NOT flipped to rework!
    const qaOutbox = app.store.listOutbox(20).find((m) => m.target_id === "om_bound_qa_msg_1");
    assert.ok(qaOutbox?.payload_json.includes("补充边界条件"));

    // 2. Colloquial cancel ("不做了关掉吧") -> 1 LLM call -> cancels run!
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_bound_cancel_1",
      botRole: "commander",
      chatId: "oc_bound_qa",
      rootId: "om_bound_qa_root",
      messageId: "om_bound_cancel_msg_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "不做了关掉吧",
    });
    assert.equal(commanderCalls, 2);
    assert.equal(app.store.getWorkflowRun(runQa.run_id)?.status, "调研失败");
    assert.equal(app.store.getWorkflowRun(runQa.run_id)?.phase, "cancelled_by_owner");

    // 3. Anti-regex arbitration ("不要通过，先改 Spec") -> LLM outcome=revise_more -> resumes phase1, NOT phase2!
    const runArb = app.feishuChannel.createRunAndBindThread({
      prompt: "开发新模块",
      projectName: "新模块研发",
      kind: "development",
      chatId: "oc_bound_arb",
      rootMessageId: "om_bound_arb_root",
    });
    app.store.createArbitration({
      id: "arb_semantic_1",
      run_id: runArb.run_id,
      phase: "dev_phase1",
      round: 3,
      summary: "Spec 满 3 轮未决",
      options_json: "[]",
    });
    const resumedPhases: string[] = [];
    const origExecDev = app.feishuChannel.executeDevPhase.bind(app.feishuChannel);
    app.feishuChannel.executeDevPhase = async (_runId, _resMd, opts) => {
      resumedPhases.push(opts?.startFromPhase ?? "default");
    };
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_bound_arb_1",
      botRole: "commander",
      chatId: "oc_bound_arb",
      rootId: "om_bound_arb_root",
      messageId: "om_bound_arb_msg_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "不要通过，先改 Spec",
    });
    await new Promise((r) => setTimeout(r, 40));
    app.feishuChannel.executeDevPhase = origExecDev;
    assert.equal(commanderCalls, 3);
    assert.deepEqual(resumedPhases, ["phase1"]); // NOT fooled by "通过"!

    // 4. Colloquial clarification default ("都可以你定吧") -> LLM clarificationUseDefaults=true!
    const runClar = app.feishuChannel.createRunAndBindThread({
      prompt: "调研队列选型",
      projectName: "队列选型调研",
      kind: "research",
      chatId: "oc_bound_clar",
      rootMessageId: "om_bound_clar_root",
    });
    app.store.upsertPendingClarification({
      id: "clar_semantic_1",
      run_id: runClar.run_id,
      chat_id: "oc_bound_clar",
      root_message_id: "om_bound_clar_root",
      round: 1,
      questions_json: JSON.stringify([
        { id: "Q1", question: "部署规模？", recommendedDefault: "单机轻量", impact: "high" },
      ]),
      defaults_json: "[]",
    });
    const origLaunch = app.feishuChannel.launchDispatchedRun.bind(app.feishuChannel);
    let launchedClar = false;
    app.feishuChannel.launchDispatchedRun = async () => {
      launchedClar = true;
    };
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_bound_clar_1",
      botRole: "commander",
      chatId: "oc_bound_clar",
      rootId: "om_bound_clar_root",
      messageId: "om_bound_clar_msg_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "都可以你定吧",
    });
    app.feishuChannel.launchDispatchedRun = origLaunch;
    assert.equal(commanderCalls, 4);
    assert.equal(launchedClar, true);
    assert.ok(app.store.getWorkflowRun(runClar.run_id)?.intent_contract?.includes('mode="defaults"'));

    // 5. Doc comment subscription: NO regex pre-filter; 1 LLM call per comment handles both NO_CHANGE & edit!
    app.store.upsertDocumentBinding({
      file_token: "doxcnCommentTest",
      run_id: runQa.run_id,
      doc_type: "research",
      author_role: "planner",
      title: "缓存方案调研",
      url: "https://my.feishu.cn/docx/doxcnCommentTest",
    });
    const commentReplies: Array<{ commentId: string; text: string }> = [];
    const publishedDocs: string[] = [];
    const fakeLarkCli = {
      async listUnresolvedComments() {
        return [
          { commentId: "c_ack_1", userId: "ou_human_1", text: "写得很清楚，辛苦啦！" },
          { commentId: "c_edit_2", userId: "ou_human_1", text: "把第二段数据表补全" },
        ];
      },
      async fetchDocumentContent() {
        return "<title>旧版</title><p>正文</p>";
      },
      async publishOrUpdateTaskDocument(p: { content: string }) {
        publishedDocs.push(p.content);
        return { documentId: "doxcnCommentTest", url: "https://my.feishu.cn/docx/doxcnCommentTest", title: "缓存方案调研", docFormat: "xml" as const, usedUserFallback: false, ownerPermissionGranted: true };
      },
      async replyToComment(_role: string, _token: string, commentId: string, text: string) {
        commentReplies.push({ commentId, text });
      },
    };
    const commentService = new DocCommentEditService(
      cfg,
      app.store,
      fakeLarkCli as never,
      app.agentRegistry,
    );
    const pollRes = await commentService.pollAllBoundDocuments();
    assert.equal(pollRes.enqueued, 2); // Both comments queued without regex pre-filtering!
    // Wait for serial queue to finish both comments
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && commentReplies.length < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(plannerCommentCalls, 2); // Strictly 1 LLM call per comment!
    assert.equal(publishedDocs.length, 1); // ONLY c_edit_2 modified the doc; c_ack_1 returned NO_CHANGE!
    assert.ok(commentReplies.find((r) => r.commentId === "c_ack_1")?.text.includes("感谢认可"));
    assert.ok(commentReplies.find((r) => r.commentId === "c_edit_2")?.text.includes("补齐第二段核心指标数据"));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Chat-driven document revision works seamlessly via SA-先知 (bound & doc-link ref) and SA-方案-导师 (worker group @mention & P2P), mirroring local draft", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-chat-doc-edit-"));
  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.models.default_harness = "builtin_loop";
  delete cfg.models.roles.developer.harness;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const publishedUpdates: Array<{ runId: string; content: string }> = [];
  let plannerCalls = 0;

  const { HarnessRegistry } = await import("../../src/agents/index.js");
  const mockHarnesses = new HarnessRegistry().register({
    kind: "builtin_loop",
    async execute(ctx) {
      const userText = ctx.messages.map((m) => String(m.content)).join("\n");
      if (ctx.role === "commander") {
        if (ctx.systemPrompt.includes("已绑定任务话题统一语义路由")) {
          if (userText.includes("参考") && userText.includes("新课题")) {
            return {
              text: JSON.stringify({ action: "new_task" }),
              harness: "builtin_loop",
              model: ctx.model,
              finishReason: "stop",
              toolTrace: [],
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
              durationMs: 10,
              sessionId: ctx.sessionId,
            };
          }
          return {
            text: JSON.stringify({ action: "edit_doc", docType: "research" }),
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        // New task intake when action === "new_task" falls through
        return {
          text: JSON.stringify({
            action: "greeting",
            replyHint: "收到新课题请求",
          }),
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 10,
          sessionId: ctx.sessionId,
        };
      }

      if (ctx.role === "planner") {
        plannerCalls += 1;
        if (userText.includes("为什么第二章选了方案A")) {
          return {
            text: "NO_CHANGE: 因为方案 A 成本更低且延迟满足 SLA。",
            harness: "builtin_loop",
            model: ctx.model,
            finishReason: "stop",
            toolTrace: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            durationMs: 10,
            sessionId: ctx.sessionId,
          };
        }
        return {
          text: `<title>修订版-${plannerCalls}</title><h1 seq="auto">整体重构</h1><p>更新次数=${plannerCalls}</p>\nSUMMARY: 第${plannerCalls}次按对话要求整体重构文档`,
          harness: "builtin_loop",
          model: ctx.model,
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 20, outputTokens: 30, totalTokens: 50 },
          durationMs: 15,
          sessionId: ctx.sessionId,
        };
      }

      return {
        text: "ok",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        durationMs: 5,
        sessionId: ctx.sessionId,
      };
    },
  });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
    harnesses: mockHarnesses,
  });

  // Stub larkCli fetch/publish on the shared larkCli instance used by commentService
  const larkCliAny = (app.commentService as unknown as {
    larkCli: {
      fetchDocumentContent: () => Promise<string>;
      publishOrUpdateTaskDocument: (p: { runId: string; content: string }) => Promise<{
        documentId: string;
        url: string;
        title: string;
        docFormat: "xml";
        usedUserFallback: boolean;
        ownerPermissionGranted: boolean;
      }>;
    };
  }).larkCli;
  larkCliAny.fetchDocumentContent = async () => "<title>在线旧版</title><p>原始内容</p>";
  larkCliAny.publishOrUpdateTaskDocument = async (p: { runId: string; content: string }) => {
    publishedUpdates.push({ runId: p.runId, content: p.content });
    return {
      documentId: "doxcnChatEdit01",
      url: "https://my.feishu.cn/docx/doxcnChatEdit01",
      title: "VibeCoding发展史",
      docFormat: "xml",
      usedUserFallback: false,
      ownerPermissionGranted: true,
    };
  };

  try {
    const run = app.feishuChannel.createRunAndBindThread({
      prompt: "调研 VibeCoding 发展史",
      projectName: "VibeCoding发展史",
      kind: "research",
      chatId: "oc_thread_a_chat_edit",
      rootMessageId: "om_thread_a_root_edit",
    });
    app.store.updateWorkflowRun(run.run_id, {
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      worker_chat_id: "oc_worker_grp_chat_edit",
      research_doc_url: "https://my.feishu.cn/docx/doxcnChatEdit01",
    });
    app.store.bindChannel({
      id: "cb_chat_edit_wg",
      run_id: run.run_id,
      binding_type: "worker_group",
      chat_id: "oc_worker_grp_chat_edit",
      root_message_id: null,
    });
    app.store.upsertDocumentBinding({
      file_token: "doxcnChatEdit01",
      run_id: run.run_id,
      doc_type: "research",
      author_role: "planner",
      title: `${run.run_id} | 方案 | VibeCoding发展史`,
      url: "https://my.feishu.cn/docx/doxcnChatEdit01",
    });

    const waitForUpdates = async (expectedCount: number) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && publishedUpdates.length < expectedCount) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    // 1. Bound Thread A with SA-先知 -> edit_doc -> updates live doc in-place & mirrors local final-plan.md
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_1",
      botRole: "commander",
      chatId: "oc_thread_a_chat_edit",
      rootId: "om_thread_a_root_edit",
      messageId: "om_chat_doc_1",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "帮我把这篇调研文档整体精简 30%，把时间轴移到最前面",
    });
    await waitForUpdates(1);
    assert.equal(publishedUpdates.length, 1);
    assert.ok(publishedUpdates[0]?.content.includes("整体重构"));
    const mirrored = fs.readFileSync(path.join(run.workspace_dir, "research", "final-plan.md"), "utf8");
    assert.ok(mirrored.includes("整体重构"));

    // 2. Worker Group @SA-方案-导师 -> direct Q&A returns NO_CHANGE (1 LLM call, no doc overwrite!)
    const plannerOpenId = cfg.feishu.bots.planner.open_id;
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_2",
      botRole: "planner",
      chatId: "oc_worker_grp_chat_edit",
      chatType: "group",
      messageId: "om_chat_doc_2",
      senderOpenId: cfg.feishu.owner_open_id,
      mentions: [{ openId: plannerOpenId, name: "SA-方案-导师" }],
      text: "@SA-方案-导师 为什么第二章选了方案A？",
    });
    const waitForOutboxTarget = async (msgId: string) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !app.store.listOutbox(50).some((m) => m.target_id === msgId)) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitForOutboxTarget("om_chat_doc_2");
    assert.equal(publishedUpdates.length, 1); // Unchanged!
    const qaReply = app.store.listOutbox(50).find((m) => m.target_id === "om_chat_doc_2");
    assert.ok(qaReply?.payload_json.includes("成本更低"));

    // 3. Worker Group @SA-方案-导师 -> direct overall doc modification!
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_3",
      botRole: "planner",
      chatId: "oc_worker_grp_chat_edit",
      chatType: "group",
      messageId: "om_chat_doc_3",
      senderOpenId: cfg.feishu.owner_open_id,
      mentions: [{ openId: plannerOpenId, name: "SA-方案-导师" }],
      text: "@SA-方案-导师 帮我把文档整体语气改得更通俗，并补一节商业化对比",
    });
    await waitForUpdates(2);
    assert.equal(publishedUpdates.length, 2);

    // 4. Unbound P2P chat directly with SA-方案-导师 (auto-resolves latest published research doc!)
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_4",
      botRole: "planner",
      chatId: "oc_p2p_planner_direct",
      chatType: "p2p",
      messageId: "om_chat_doc_4",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "把刚才那篇调研文档的结论总结重写得更犀利一点",
    });
    await waitForUpdates(3);
    assert.equal(publishedUpdates.length, 3);

    // 5. Unbound chat with SA-先知 pasting the bound doc URL -> routes to edit_doc without creating a duplicate run!
    const runsBefore = app.store.listWorkflowRuns().length;
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_5",
      botRole: "commander",
      chatId: "oc_p2p_commander_fresh",
      chatType: "p2p",
      messageId: "om_chat_doc_5",
      senderOpenId: cfg.feishu.owner_open_id,
      text: "帮我把 https://my.feishu.cn/docx/doxcnChatEdit01 这篇文档整体加一节风险与演进展望",
    });
    await waitForUpdates(4);
    assert.equal(publishedUpdates.length, 4);
    assert.equal(app.store.listWorkflowRuns().length, runsBefore); // Zero duplicate run created!

    // 6. Unbound chat with SA-先知 citing old run ID as reference for a NEW topic -> action=new_task falls through cleanly!
    await app.feishuChannel.handleInboundEvent({
      eventId: "evt_chat_doc_6",
      botRole: "commander",
      chatId: "oc_p2p_commander_fresh2",
      chatType: "p2p",
      messageId: "om_chat_doc_6",
      senderOpenId: cfg.feishu.owner_open_id,
      text: `参考 ${run.run_id} 的结构，帮我调研一个新课题`,
    });
    await waitForOutboxTarget("om_chat_doc_6");
    assert.equal(publishedUpdates.length, 4); // Did NOT touch old doc!
    const newTaskReply = app.store.listOutbox(50).find((m) => m.target_id === "om_chat_doc_6");
    assert.ok(newTaskReply?.payload_json.includes("收到新课题请求"));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
