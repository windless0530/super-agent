import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildFeishuPostPayload,
  buildStageAcceptanceCard,
  formatWorkerGroupName,
  normalizeMarkdownForFeishuPost,
  shouldRenderAsRichPost,
} from "../../src/channels/feishu/feishu-channel.js";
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
