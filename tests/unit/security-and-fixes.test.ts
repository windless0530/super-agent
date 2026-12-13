import assert from "node:assert/strict";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  Agent,
  AgentAbortError,
  AgyCliHarness,
  parseClaudeCodeJsonOutput,
  type AgentHarness,
} from "../../src/agents/index.js";
import { LarkCliClient } from "../../src/channels/feishu/lark-cli-client.js";
import {
  parseSelfTestHandoff,
  verifySelfTestHandoff,
} from "../../src/collaboration/self-test-gate.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { createSuperAgentApp } from "../../src/index.js";
import { Semaphore } from "../../src/runtime/semaphore.js";
import {
  isSafeReadOnlyCommand,
  resolveInsideWorkspace,
  ToolRegistry,
} from "../../src/runtime/tool-registry.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";

test("Read-only CLI guard blocks bypass flags and resolveInsideWorkspace blocks symlink escape", () => {
  assert.equal(isSafeReadOnlyCommand(["find", ".", "-name", "*.ts"]), true);
  assert.equal(isSafeReadOnlyCommand(["find", ".", "-execdir", "rm", "{}", "+"]), false);
  assert.equal(isSafeReadOnlyCommand(["find", ".", "-ok", "sh", ";"]), false);
  assert.equal(isSafeReadOnlyCommand(["find", ".", "-fprint", "/tmp/out"]), false);

  assert.equal(isSafeReadOnlyCommand(["git", "branch", "--show-current"]), true);
  assert.equal(isSafeReadOnlyCommand(["git", "branch", "-a"]), true);
  assert.equal(isSafeReadOnlyCommand(["git", "branch", "evil-new-branch"]), false);
  assert.equal(isSafeReadOnlyCommand(["git", "diff", "--output=/tmp/pwn"]), false);
  assert.equal(isSafeReadOnlyCommand(["git", "status", "-sb"]), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-symlink-guard-"));
  const ws = path.join(tmp, "ws");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET");
  fs.symlinkSync(outside, path.join(ws, "escape-link"));

  try {
    assert.throws(
      () => resolveInsideWorkspace(ws, "escape-link/secret.txt"),
      /symlink outside workspace/i,
    );
    assert.throws(
      () => resolveInsideWorkspace(ws, "escape-link/new-file.txt"),
      /symlink outside workspace/i,
    );
    assert.equal(
      resolveInsideWorkspace(ws, "safe/sub.txt"),
      path.join(ws, "safe", "sub.txt"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Agent does not count user-initiated AgentAbortError toward degraded status", async () => {
  const abortingHarness: AgentHarness = {
    kind: "builtin_loop",
    async execute(ctx) {
      return new Promise((_, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => reject(new AgentAbortError("user aborted")),
          { once: true },
        );
      });
    },
  };

  const cfg = loadRuntimeConfig();
  const agent = new Agent({
    id: "planner",
    role: "planner",
    displayName: "Planner",
    harness: abortingHarness,
    model: "mock",
    roleConfig: cfg.models.roles.planner,
    budgets: {
      maxTurns: 4,
      contextBudgetTokens: 100_000,
      modelContextWindow: 200_000,
      idleTimeoutMs: 10_000,
      hardTimeoutMs: 30_000,
      maxTimeoutRetries: 0,
      maxLengthContinuations: 0,
    },
    toolPolicy: { allowWrite: false, allowShell: false },
    defaultSkills: [],
    defaultWorkspaceRoot: os.tmpdir(),
  });

  // 4 consecutive user aborts must keep status idle (NOT degraded) and failedRuns = 0
  for (let i = 0; i < 4; i += 1) {
    const p = agent.run({
      sessionId: `abort-s-${i}`,
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      workspaceDir: os.tmpdir(),
    });
    agent.abort(`abort-s-${i}`, "manual stop");
    await assert.rejects(() => p, AgentAbortError);
  }

  const snap = agent.getSnapshot();
  assert.equal(snap.status, "idle");
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.totalRuns, 4);
});

test("parseClaudeCodeJsonOutput matches parallel tool_results accurately by tool_use_id", () => {
  const raw = JSON.stringify([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu_1", name: "Read", input: { path: "a.ts" } },
          { type: "tool_use", id: "tu_2", name: "Grep", input: { pattern: "foo" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          // Reverse order relative to tool_use declarations
          { type: "tool_result", tool_use_id: "tu_2", content: "GREP_OUT", is_error: false },
          { type: "tool_result", tool_use_id: "tu_1", content: "READ_ERR", is_error: true },
        ],
      },
    },
    { type: "result", result: "DONE", usage: { input_tokens: 10, output_tokens: 5 } },
  ]);

  const parsed = parseClaudeCodeJsonOutput(raw);
  assert.equal(parsed.toolTrace.length, 2);
  assert.equal(parsed.toolTrace[0]?.tool, "Read");
  assert.equal(parsed.toolTrace[0]?.outputPreview, "READ_ERR");
  assert.equal(parsed.toolTrace[0]?.isError, true);
  assert.equal(parsed.toolTrace[1]?.tool, "Grep");
  assert.equal(parsed.toolTrace[1]?.outputPreview, "GREP_OUT");
  assert.equal(parsed.toolTrace[1]?.isError, false);
});

test("SelfTestHandoff rejects coerced exitCode, URL port conflict, and mismatched git HEAD", async () => {
  const coerced = parseSelfTestHandoff(
    '```json\n{"specVersion":"abc","branch":"feat/SA-1","commitSha":"abcdef1","testCases":[{"name":"t1","command":"npm test","exitCode":""},{"name":"t2","command":"npm test","exitCode":false}],"previewRequired":false}\n```',
  );
  assert.ok(coerced);
  assert.equal(coerced.testCases[0]?.exitCode, -1);
  assert.equal(coerced.testCases[1]?.exitCode, -1);

  const portConflict = await verifySelfTestHandoff({
    handoff: {
      specVersion: "abc",
      branch: "feat/SA-20261213-001",
      commitSha: "abcdef1",
      testCases: [{ name: "t", command: "npm test", exitCode: 0 }],
      previewRequired: true,
      previewUrl: "https://elio.fans:3080/app",
      // previewPort intentionally omitted to test URL port parsing
    },
    expectedSpecSha256: "abc",
    runId: "SA-20261213-001",
    protectedBranches: ["main"],
    mainServerPort: 3080,
  });
  assert.equal(portConflict.passed, false);
  assert.ok(portConflict.reasons.some((r) => r.includes("端口")));

  // Verify real git HEAD / branch cross-check
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-selftest-git-"));
  try {
    execFileSync("git", ["init", "-b", "feat/SA-20261213-001"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const realSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
      .toString("utf8")
      .trim();

    const wrongSha = await verifySelfTestHandoff({
      handoff: {
        specVersion: "abc",
        branch: "feat/SA-20261213-001",
        commitSha: "deadbeef1234",
        testCases: [{ name: "t", command: "npm test", exitCode: 0 }],
        previewRequired: false,
      },
      expectedSpecSha256: "abc",
      runId: "SA-20261213-001",
      protectedBranches: ["main"],
      mainServerPort: 3080,
      repoDir,
    });
    assert.equal(wrongSha.passed, false);
    assert.ok(wrongSha.reasons.some((r) => r.includes("HEAD 不符")));

    const rightSha = await verifySelfTestHandoff({
      handoff: {
        specVersion: "abc",
        branch: "feat/SA-20261213-001",
        commitSha: realSha.slice(0, 10),
        testCases: [{ name: "t", command: "npm test", exitCode: 0 }],
        previewRequired: false,
      },
      expectedSpecSha256: "abc",
      runId: "SA-20261213-001",
      protectedBranches: ["main"],
      mainServerPort: 3080,
      repoDir,
    });
    assert.equal(rightSha.passed, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("SqliteStore cascades outbox dependency failure and resets stale running comment edits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-store-fixes-"));
  const store = new SqliteStore(path.join(dir, "sa.db"));
  try {
    store.enqueueOutbox({
      id: "ob_root",
      idempotency_key: "k_root",
      run_id: null,
      bot_role: "commander",
      target_type: "chat",
      target_id: "oc_1",
      payload_json: JSON.stringify({ text: "root" }),
      priority: 1,
      depends_on_id: null,
    });
    store.enqueueOutbox({
      id: "ob_child",
      idempotency_key: "k_child",
      run_id: null,
      bot_role: "commander",
      target_type: "chat",
      target_id: "oc_1",
      payload_json: JSON.stringify({ text: "child" }),
      priority: 2,
      depends_on_id: "ob_root",
    });

    // Fail ob_root immediately (maxAttempts = 1) -> ob_child must cascade to failed
    store.markOutboxRetry("ob_root", "permanent error", 1);
    const outbox = store.listOutbox(10);
    const child = outbox.find((m) => m.id === "ob_child");
    assert.equal(child?.status, "failed");
    assert.ok(child?.last_error?.includes("ob_root"));

    // Reset running comment edits to queued (create parent run for FK)
    store.createWorkflowRun({
      run_id: "SA-20261213-001",
      project_name: "评论恢复测试",
      kind: "research",
      status: "调研待验收",
      phase: "research_awaiting_acceptance",
      prompt: "test",
      intent_contract: null,
      workspace_dir: dir,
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
    store.enqueueCommentEditTask({
      id: "ce_stale",
      file_token: "dox_1",
      run_id: "SA-20261213-001",
      author_role: "planner",
      comment_id: "cm_1",
      comment_text: "fix typo",
      requester_open_id: "ou_owner",
    });
    store.updateCommentEditTask("ce_stale", "running");
    assert.equal(store.resetRunningCommentEditsToQueued(), 1);
    const queued = store.listQueuedCommentEdits("dox_1");
    assert.equal(queued[0]?.status, "queued");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LarkCliClient findExistingSubfolder falls back to --as user when --as bot returns empty list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-lark-fallback-"));
  const store = new SqliteStore(path.join(dir, "sa.db"));
  const cfg = loadRuntimeConfig();
  cfg.feishu.drive_root_folder = "fld_root";
  cfg.feishu.enable_user_fallback_for_media = true;

  const identitiesCalled: string[] = [];
  const client = new LarkCliClient(cfg, store, async (args) => {
    if (args.includes("files") && args.includes("list")) {
      const asIdx = args.indexOf("--as");
      const asVal = args[asIdx + 1] ?? "";
      identitiesCalled.push(asVal);
      if (asVal === "bot") {
        // Bot sees empty folder (has_more: false) -> must break and fall back to user!
        return {
          stdout: JSON.stringify({ data: { files: [], has_more: false } }),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          data: {
            files: [
              { type: "folder", name: "10-任务", token: "fld_tasks" },
              { type: "folder", name: "2026-12", token: "fld_month" },
            ],
            has_more: false,
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    }
    return { stdout: "{}", stderr: "", exitCode: 0 };
  });

  try {
    const resolved = await client.ensureMonthlyTaskFolder("planner", dir, {
      runId: "SA-20261213-001",
    });
    assert.equal(resolved, "fld_month");
    assert.ok(identitiesCalled.includes("bot"));
    assert.ok(identitiesCalled.includes("user"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP server enforces security headers, prefix whitelist, Bearer auth, workspace confinement, and replay disable", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-http-sec-"));
  const tokenFile = path.join(tmp, "api-token");
  fs.writeFileSync(tokenFile, "super-secret-test-token-12345\n", { mode: 0o600 });

  const cfg = loadRuntimeConfig();
  cfg.server.host = "127.0.0.1";
  cfg.server.port = 0;
  cfg.server.db_path = path.join(tmp, "sa.db");
  cfg.server.workspace_root = path.join(tmp, "ws");
  cfg.server.api_token_file = tokenFile;
  cfg.server.allow_replay = false;
  fs.mkdirSync(cfg.server.workspace_root, { recursive: true });

  const app = createSuperAgentApp(cfg, {
    enableFeishu: false,
    enableCommentPolling: false,
  });
  const bound = await app.start();
  const baseUrl = `http://${bound.host}:${bound.port}${cfg.server.base_path}`;

  try {
    // 1. Security headers + malicious X-Forwarded-Prefix ignored
    const dashRes = await fetch(`${baseUrl}/`, {
      headers: { "x-forwarded-prefix": '/" onclick="alert(1)' },
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dashRes.headers.get("x-frame-options"), "DENY");
    assert.ok(dashRes.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
    const dashHtml = await dashRes.text();
    assert.ok(!dashHtml.includes('onclick="alert(1)'));

    // 2. Unauthenticated POST /api/chat -> 401
    const unauthChat = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "commander", message: "hello" }),
    });
    assert.equal(unauthChat.status, 401);

    // 3. Authenticated POST /api/chat with workspaceDir outside workspace_root -> 403
    const escapeChat = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer super-secret-test-token-12345",
      },
      body: JSON.stringify({
        role: "commander",
        message: "hello",
        workspaceDir: "/etc",
      }),
    });
    assert.equal(escapeChat.status, 403);

    // 4. POST /api/feishu/replay disabled -> 403 even with valid token
    const replayRes = await fetch(`${baseUrl}/api/feishu/replay`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer super-secret-test-token-12345",
      },
      body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(replayRes.status, 403);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgyCliHarness streams prompts via stdin NDJSON without -p and surfaces result errors", async () => {
  const capturedArgs: string[][] = [];
  const capturedStdin: string[] = [];
  let mode: "success" | "error" = "success";

  const fakeSpawn = ((_cmd: string, args: readonly string[]) => {
    capturedArgs.push([...args]);
    const proc = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let inBuf = "";
    stdin.on("data", (chunk: Buffer) => {
      inBuf += chunk.toString("utf8");
    });
    stdin.on("finish", () => {
      capturedStdin.push(inBuf);
      if (mode === "success") {
        stdout.write(
          `${JSON.stringify({
            event: "init",
            conversation_id: "conv_123",
          })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "conv_123",
              state: "DONE",
              step_type: "tool",
              tool_name: "run_command",
              duration_seconds: 0.25,
              tool_info: {
                name: "run_command",
                parameters: { CommandLine: "echo hi" },
                output: "hi\n",
              },
            },
          })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv_123",
              status: "SUCCESS",
              response: "final-ok",
              usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            },
          })}\n`,
        );
        stdout.end();
        stderr.end();
        proc.emit("close", 0);
      } else {
        stdout.write(
          `${JSON.stringify({
            event: "result",
            result: {
              conversation_id: "",
              status: "ERROR",
              response: "",
              error: "invalid model selection",
            },
          })}\n`,
        );
        stdout.end();
        stderr.end();
        proc.emit("close", 1);
      }
    });
    Object.assign(proc, { stdin, stdout, stderr, pid: 999999 });
    return proc;
  }) as unknown as typeof spawn;

  const cfg = loadRuntimeConfig();
  const harness = new AgyCliHarness(new Semaphore(1), { spawnImpl: fakeSpawn });
  const bigPrompt = "A".repeat(80_000);
  const controller = new AbortController();
  const toolRegistry = new ToolRegistry();
  const toolScope = {
    role: "planner" as const,
    workspaceDir: os.tmpdir(),
    allowWrite: false,
    allowShell: false,
  };

  const res = await harness.execute({
    sessionId: "s-agy-1",
    agentId: "planner",
    displayName: "Planner",
    role: "planner",
    model: "gemini-4-neon-high",
    roleConfig: cfg.models.roles.planner,
    systemPrompt: "sys",
    messages: [{ role: "user", content: bigPrompt }],
    workspaceRoot: os.tmpdir(),
    toolScope,
    toolRegistry,
    defaultSkills: [],
    budgets: {
      maxTurns: 4,
      contextBudgetTokens: 100_000,
      modelContextWindow: 200_000,
      idleTimeoutMs: 10_000,
      hardTimeoutMs: 30_000,
      maxTimeoutRetries: 0,
      maxLengthContinuations: 0,
    },
    toolPolicy: { allowWrite: false, allowShell: false },
    signal: controller.signal,
  });

  assert.equal(res.text, "final-ok");
  assert.equal(res.harnessSessionId, "conv_123");
  assert.equal(res.toolTrace.length, 1);
  assert.equal(res.toolTrace[0]?.tool, "run_command");
  assert.equal(res.toolTrace[0]?.outputPreview, "hi\n");
  assert.equal(res.usage.totalTokens, 120);

  // Critical regression assertion: never pass -p alongside --input-format stream-json
  assert.equal(capturedArgs[0]?.includes("-p"), false);
  assert.equal(capturedArgs[0]?.includes("--input-format"), true);
  assert.equal(capturedArgs[0]?.includes("stream-json"), true);

  const sentPayload = JSON.parse(capturedStdin[0]!.trim()) as {
    event: string;
    message: { content: string };
  };
  assert.equal(sentPayload.event, "user");
  assert.ok(sentPayload.message.content.includes(bigPrompt));

  mode = "error";
  await assert.rejects(
    () =>
      harness.execute({
        sessionId: "s-agy-2",
        agentId: "planner",
        displayName: "Planner",
        role: "planner",
        model: "bad-model",
        roleConfig: cfg.models.roles.planner,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        workspaceRoot: os.tmpdir(),
        toolScope,
        toolRegistry,
        defaultSkills: [],
        budgets: {
          maxTurns: 4,
          contextBudgetTokens: 100_000,
          modelContextWindow: 200_000,
          idleTimeoutMs: 10_000,
          hardTimeoutMs: 30_000,
          maxTimeoutRetries: 0,
          maxLengthContinuations: 0,
        },
        toolPolicy: { allowWrite: false, allowShell: false },
        signal: controller.signal,
      }),
    /invalid model selection/,
  );
});
