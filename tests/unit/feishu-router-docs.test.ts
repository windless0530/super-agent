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
  buildFeishuPostPayload,
  buildStageAcceptanceCard,
  formatWorkerGroupName,
  normalizeMarkdownForFeishuPost,
  shouldRenderAsRichPost,
} from "../../src/channels/feishu/feishu-channel.js";
import { DevDeliveryGate } from "../../src/collaboration/dev-delivery.js";
import {
  buildIntentContract,
  IntentClarifier,
  isExplicitSkipClarification,
} from "../../src/channels/feishu/intent-clarifier.js";
import {
  routeBoundThreadMessage,
  routeNewIntent,
} from "../../src/channels/feishu/intent-router.js";
import {
  deriveTaskYearMonth,
  detectDocFormat,
  formatTaskDocTitle,
  LarkCliClient,
} from "../../src/channels/feishu/lark-cli-client.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { createSuperAgentApp } from "../../src/index.js";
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
  const dummyRun: any = {
    run_id: "SA-20261211-001",
    status: "调研待验收",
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
  assert.equal(rev.action, "revise_research");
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
  assert.ok(resStr.includes("驳回"));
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
  assert.ok(devStr.includes("驳回"));
  assert.ok(devStr.includes("打开体验环境"));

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

  // Style guidance contains all 5 contracted dimensions
  const guide = buildFeishuDocStyleGuidance("research");
  assert.ok(guide.includes("F1"));
  assert.ok(guide.includes("G2"));
  assert.ok(guide.includes("T4"));
  assert.ok(guide.includes("T3"));
  assert.ok(guide.includes('seq="auto"'));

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
