import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  Agent,
  AgentAbortError,
  buildClaudeCodeArgs,
  buildCodexExecArgs,
  BuiltinLoopHarness,
  ClaudeCodeHarness,
  CloudRunnerHarness,
  CloudRunnerNotConfiguredError,
  CodexCliHarness,
  createAgentRegistryFromConfig,
  createDefaultHarnessRegistry,
  HarnessRegistry,
  parseClaudeCodeJsonOutput,
  parseCodexExecOutput,
  type AgentHarness,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
} from "../../src/agents/index.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { ALL_ROLES, resolveRoleHarnessKind } from "../../src/config/schema.js";
import type { LLMClient, LLMTurnOutcome, LLMTurnRequest } from "../../src/runtime/llm-client.js";
import { Semaphore } from "../../src/runtime/semaphore.js";
import { ToolRegistry } from "../../src/runtime/tool-registry.js";

test("Config harness resolution supports default_harness, per-role roles.<role>.harness override, and legacy backend fallback", () => {
  const cfg = loadRuntimeConfig();

  // From runtime.yaml: default_harness="agy_cli", developer overrides to "claude_code" + glm-5.4
  assert.equal(resolveRoleHarnessKind(cfg, "commander"), "agy_cli");
  assert.equal(resolveRoleHarnessKind(cfg, "planner"), "agy_cli");
  assert.equal(resolveRoleHarnessKind(cfg, "developer"), "claude_code");
  assert.equal(cfg.models.roles.developer.model, "glm-5.4");

  // Switching default_harness updates roles without explicit harness, while developer override persists
  cfg.models.default_harness = "codex_cli";
  assert.equal(resolveRoleHarnessKind(cfg, "commander"), "codex_cli");
  assert.equal(resolveRoleHarnessKind(cfg, "planner"), "codex_cli");
  assert.equal(resolveRoleHarnessKind(cfg, "developer"), "claude_code");

  // Per-role override to builtin_loop and cloud_runner
  cfg.models.roles.planner.harness = "builtin_loop";
  cfg.models.roles.plan_reviewer.harness = "cloud_runner";
  assert.equal(resolveRoleHarnessKind(cfg, "planner"), "builtin_loop");
  assert.equal(resolveRoleHarnessKind(cfg, "plan_reviewer"), "cloud_runner");

  // Legacy backend fallback when harness is unset
  delete cfg.models.roles.commander.harness;
  cfg.models.roles.commander.backend = "direct_http";
  assert.equal(resolveRoleHarnessKind(cfg, "commander"), "builtin_loop");
  cfg.models.roles.commander.backend = "claude_cli";
  assert.equal(resolveRoleHarnessKind(cfg, "commander"), "claude_code");
});

test("AgentRegistry instantiates fixed-role singletons with metadata, Feishu identity, and pluggable harnesses", () => {
  const cfg = loadRuntimeConfig();
  cfg.models.default_harness = "builtin_loop";
  cfg.models.roles.developer.harness = "claude_code";
  cfg.models.roles.spec_writer.harness = "codex_cli";
  cfg.models.roles.dev_reviewer.harness = "cloud_runner";

  const harnesses = createDefaultHarnessRegistry({
    cliSemaphore: new Semaphore(2),
    config: cfg,
  });
  const registry = createAgentRegistryFromConfig({ config: cfg, harnesses });

  assert.equal(registry.list().length, ALL_ROLES.length);
  assert.equal(registry.getByRole("commander").harness.kind, "builtin_loop");
  assert.equal(registry.getByRole("developer").harness.kind, "claude_code");
  assert.equal(registry.getByRole("spec_writer").harness.kind, "codex_cli");
  assert.equal(registry.getByRole("dev_reviewer").harness.kind, "cloud_runner");

  // Singleton identity and aggregated attributes
  const planner1 = registry.getByRole("planner");
  const planner2 = registry.get("planner");
  assert.strictEqual(planner1, planner2);
  assert.equal(planner1.displayName, cfg.feishu.bots.planner.display_name);
  assert.equal(planner1.externalIdentity?.feishuBot?.appId, cfg.feishu.bots.planner.app_id);
  assert.equal(planner1.toolPolicy.allowWrite, false);
  assert.equal(registry.getByRole("developer").toolPolicy.allowWrite, true);
  assert.equal(registry.getByRole("developer").toolPolicy.allowShell, true);
  assert.ok(planner1.defaultSkills.includes("lark-doc"));
});

test("BuiltinLoopHarness runs in-process AgentLoop + LLMClient with session-isolated ToolRegistry and length continuation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-builtin-harness-"));
  const wsDir = path.join(tmpDir, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "fact.txt"), "AGENT_FACT_42", "utf8");

  let turnIndex = 0;
  const mockLlm: LLMClient = {
    async completeTurn(req: LLMTurnRequest): Promise<LLMTurnOutcome> {
      turnIndex += 1;
      if (turnIndex === 1) {
        assert.ok(req.tools?.some((t) => t.name === "read_workspace_file"));
        assert.ok(!req.tools?.some((t) => t.name === "write_workspace_file"));
        return {
          text: "",
          model: "mock-builtin-model",
          finishReason: "tool_use",
          toolCalls: [
            {
              id: "call_1",
              name: "read_workspace_file",
              input: { path: "fact.txt" },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
        };
      }
      if (turnIndex === 2) {
        const lastMsg = req.messages[req.messages.length - 1];
        assert.ok(lastMsg);
        const serialized = JSON.stringify(lastMsg.content);
        assert.ok(serialized.includes("AGENT_FACT_42"));
        return {
          text: "HALF_1_",
          model: "mock-builtin-model",
          finishReason: "length",
          toolCalls: [],
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      }
      return {
        text: "HALF_2",
        model: "mock-builtin-model",
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 70, outputTokens: 25, totalTokens: 95 },
      };
    },
  };

  try {
    const cfg = loadRuntimeConfig();
    cfg.models.default_harness = "builtin_loop";
    const harnesses = new HarnessRegistry();
    harnesses.register(new BuiltinLoopHarness(mockLlm));
    delete cfg.models.roles.developer.harness;

    const registry = createAgentRegistryFromConfig({ config: cfg, harnesses });
    const planner = registry.getByRole("planner");
    const res = await planner.run({
      systemPrompt: "Read fact.txt",
      messages: [{ role: "user", content: "What is in fact.txt?" }],
      workspaceDir: wsDir,
    });

    assert.equal(res.harness, "builtin_loop");
    assert.equal(res.text, "HALF_1_HALF_2");
    assert.equal(res.continuations, 1);
    assert.equal(res.toolTrace.length, 1);
    assert.equal(res.toolTrace[0]?.tool, "read_workspace_file");
    assert.ok(res.toolTrace[0]?.outputPreview?.includes("AGENT_FACT_42"));
    assert.equal(res.usage.totalTokens, 230);

    const snap = planner.getSnapshot();
    assert.equal(snap.status, "idle");
    assert.equal(snap.totalRuns, 1);
    assert.equal(snap.failedRuns, 0);
    assert.equal(snap.totalUsage.totalTokens, 230);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Agent isolates concurrent sessions (sessionId, ToolRegistry, workspaceRoot, AbortController) and supports selective abort", async () => {
  const captured: Array<{
    sessionId: string;
    workspaceRoot: string;
    toolRegistry: unknown;
    signal: AbortSignal;
  }> = [];

  const resolvers = new Map<string, (res: HarnessExecutionResult) => void>();

  const controllableHarness: AgentHarness = {
    kind: "builtin_loop",
    execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
      captured.push({
        sessionId: ctx.sessionId,
        workspaceRoot: ctx.workspaceRoot,
        toolRegistry: ctx.toolRegistry,
        signal: ctx.signal,
      });

      return new Promise<HarnessExecutionResult>((resolve, reject) => {
        const onAbort = () => {
          resolvers.delete(ctx.sessionId);
          reject(new AgentAbortError(`aborted:${ctx.sessionId}`));
        };
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        resolvers.set(ctx.sessionId, (res) => {
          ctx.signal.removeEventListener("abort", onAbort);
          resolve(res);
        });
      });
    },
  };

  const cfg = loadRuntimeConfig();
  const agent = new Agent({
    id: "planner",
    role: "planner",
    displayName: "SA-方案-导师",
    harness: controllableHarness,
    model: "test-model",
    roleConfig: cfg.models.roles.planner,
    budgets: {
      maxTurns: 8,
      contextBudgetTokens: 100_000,
      modelContextWindow: 1_000_000,
      idleTimeoutMs: 30_000,
      hardTimeoutMs: 60_000,
      maxTimeoutRetries: 1,
      maxLengthContinuations: 2,
    },
    toolPolicy: { allowWrite: false, allowShell: false },
    defaultSkills: ["lark-doc"],
    defaultWorkspaceRoot: "/tmp/ws-default",
  });

  assert.equal(agent.status, "idle");

  const runA = agent.run({
    sessionId: "sess-A",
    systemPrompt: "sysA",
    messages: [{ role: "user", content: "A" }],
    workspaceDir: "/tmp/ws-A",
  });
  const runB = agent.run({
    sessionId: "sess-B",
    systemPrompt: "sysB",
    messages: [{ role: "user", content: "B" }],
    workspaceDir: "/tmp/ws-B",
  });

  // Both sessions active simultaneously
  assert.equal(agent.status, "busy");
  const busySnap = agent.getSnapshot();
  assert.equal(busySnap.activeSessionCount, 2);
  assert.deepEqual(agent.getActiveSessionIds().sort(), ["sess-A", "sess-B"]);

  // Strict per-session isolation
  assert.equal(captured.length, 2);
  const [c0, c1] = captured;
  assert.ok(c0 && c1);
  assert.notEqual(c0.sessionId, c1.sessionId);
  assert.notEqual(c0.workspaceRoot, c1.workspaceRoot);
  assert.notStrictEqual(c0.toolRegistry, c1.toolRegistry);
  assert.notStrictEqual(c0.signal, c1.signal);

  // Abort ONLY sess-A -> sess-B must remain running & unaffected
  assert.equal(agent.abort("sess-A", "cancel A"), true);
  assert.equal(agent.abort("non-existent"), false);
  await assert.rejects(() => runA, /aborted:sess-A/);

  assert.equal(agent.status, "busy");
  assert.deepEqual(agent.getActiveSessionIds(), ["sess-B"]);

  // Complete sess-B successfully
  resolvers.get("sess-B")!({
    text: "B_DONE",
    harness: "builtin_loop",
    model: "test-model",
    finishReason: "stop",
    toolTrace: [],
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    durationMs: 12,
  });

  const resB = await runB;
  assert.equal(resB.text, "B_DONE");
  assert.equal(resB.sessionId, "sess-B");

  const finalSnap = agent.getSnapshot();
  assert.equal(finalSnap.status, "idle");
  assert.equal(finalSnap.activeSessionCount, 0);
  assert.equal(finalSnap.totalRuns, 2);
  assert.equal(finalSnap.failedRuns, 1);
  assert.equal(finalSnap.consecutiveFailures, 0); // cleared on sess-B success
  assert.equal(finalSnap.totalUsage.totalTokens, 150);
  assert.ok(finalSnap.lastError?.includes("aborted:sess-A"));

  // Snapshot must be a defensive copy
  finalSnap.totalUsage.totalTokens = 999_999;
  assert.equal(agent.totalUsage.totalTokens, 150);
});

test("Agent transitions idle -> degraded after >= 3 consecutive failures, busy while retrying, and resets to idle on success", async () => {
  let shouldFail = true;
  let holdResolve: (() => void) | null = null;
  let holdRun = false;

  const flakyHarness: AgentHarness = {
    kind: "builtin_loop",
    async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
      if (holdRun) {
        await new Promise<void>((resolve) => {
          holdResolve = resolve;
        });
      }
      if (shouldFail) {
        throw new Error(`boom-${ctx.sessionId}`);
      }
      return {
        text: "RECOVERED",
        harness: "builtin_loop",
        model: ctx.model,
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 25, outputTokens: 15, totalTokens: 40 },
        durationMs: 5,
      };
    },
  };

  const cfg = loadRuntimeConfig();
  const agent = new Agent({
    id: "developer",
    role: "developer",
    displayName: "SA-研发-战神",
    harness: flakyHarness,
    model: "glm-5.4",
    roleConfig: cfg.models.roles.developer,
    budgets: {
      maxTurns: 10,
      contextBudgetTokens: 100_000,
      modelContextWindow: 1_000_000,
      idleTimeoutMs: 30_000,
      hardTimeoutMs: 60_000,
      maxTimeoutRetries: 0,
      maxLengthContinuations: 0,
    },
    toolPolicy: { allowWrite: true, allowShell: true },
    defaultSkills: [],
    defaultWorkspaceRoot: "/tmp",
  });

  // Failure 1 -> still idle
  await assert.rejects(() => agent.run({ systemPrompt: "s", messages: [{ role: "user", content: "1" }] }));
  assert.equal(agent.status, "idle");
  assert.equal(agent.consecutiveFailures, 1);

  // Failure 2 -> still idle
  await assert.rejects(() => agent.run({ systemPrompt: "s", messages: [{ role: "user", content: "2" }] }));
  assert.equal(agent.status, "idle");
  assert.equal(agent.consecutiveFailures, 2);

  // Failure 3 -> degraded!
  await assert.rejects(() => agent.run({ systemPrompt: "s", messages: [{ role: "user", content: "3" }] }));
  assert.equal(agent.status, "degraded");
  assert.equal(agent.consecutiveFailures, 3);
  assert.equal(agent.failedRuns, 3);
  assert.equal(agent.totalRuns, 3);

  // During 4th run -> busy (even while consecutiveFailures === 3)
  shouldFail = false;
  holdRun = true;
  const recoveryPromise = agent.run({ systemPrompt: "s", messages: [{ role: "user", content: "4" }] });
  assert.equal(agent.status, "busy");
  holdResolve!();
  const okRes = await recoveryPromise;
  assert.equal(okRes.text, "RECOVERED");

  // Success resets consecutiveFailures to 0 -> back to idle
  assert.equal(agent.status, "idle");
  assert.equal(agent.consecutiveFailures, 0);
  assert.equal(agent.totalRuns, 4);
  assert.equal(agent.failedRuns, 3);
  assert.equal(agent.totalUsage.totalTokens, 40);
});

test("ClaudeCodeHarness builds -p --output-format json args, parses JSON/event output, and kills subprocess on abort", async () => {
  const parsedObj = parseClaudeCodeJsonOutput(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Hello from Claude JSON",
      session_id: "claude-sess-99",
      usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 10 },
    }),
  );
  assert.equal(parsedObj.text, "Hello from Claude JSON");
  assert.equal(parsedObj.harnessSessionId, "claude-sess-99");
  assert.equal(parsedObj.usage.totalTokens, 165);
  assert.equal(parsedObj.usage.cacheReadTokens, 10);

  const parsedArr = parseClaudeCodeJsonOutput(
    JSON.stringify([
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "Read", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", content: "file body", is_error: false }],
        },
      },
      {
        type: "result",
        result: "Done reading",
        usage: { input_tokens: 50, output_tokens: 25 },
      },
    ]),
  );
  assert.equal(parsedArr.text, "Done reading");
  assert.equal(parsedArr.toolTrace.length, 1);
  assert.equal(parsedArr.toolTrace[0]?.tool, "Read");
  assert.equal(parsedArr.toolTrace[0]?.outputPreview, "file body");

  // Create a real mock executable script to exercise subprocess spawn + stdin prompt + JSON stdout + abort
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-claude-harness-"));
  const fakeBin = path.join(tmpDir, "fake-claude.sh");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env bash
INPUT_DATA="$(cat)"
if [[ "$* $INPUT_DATA" == *"SLEEP_FOREVER"* ]]; then
  sleep 30
  exit 0
fi
printf '{"type":"result","subtype":"success","is_error":false,"result":"CLAUDE_OK","session_id":"cs_1","usage":{"input_tokens":30,"output_tokens":12}}\n'
`,
    { mode: 0o755 },
  );

  try {
    const cfg = loadRuntimeConfig();
    const harness = new ClaudeCodeHarness(new Semaphore(2), { binaryPath: fakeBin });
    const harnesses = new HarnessRegistry().register(harness);
    cfg.models.default_harness = "claude_code";
    cfg.models.roles.developer.harness = "claude_code";
    const registry = createAgentRegistryFromConfig({ config: cfg, harnesses });
    const dev = registry.getByRole("developer");

    // Check args builder directly
    const dummyArgs = buildClaudeCodeArgs(
      {
        sessionId: "s1",
        agentId: "developer",
        role: "developer",
        displayName: "dev",
        model: "glm-5.4",
        roleConfig: cfg.models.roles.developer,
        budgets: dev.budgets,
        toolPolicy: dev.toolPolicy,
        toolScope: { role: "developer", workspaceDir: tmpDir, allowWrite: true, allowShell: true },
        toolRegistry: new ToolRegistry(),
        defaultSkills: [],
        workspaceRoot: tmpDir,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        signal: new AbortController().signal,
      },
      "PROMPT",
    );
    assert.ok(dummyArgs.includes("-p"));
    assert.ok(dummyArgs.includes("--output-format"));
    assert.ok(dummyArgs.includes("json"));

    const okRes = await dev.run({
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hello" }],
      workspaceDir: tmpDir,
    });
    assert.equal(okRes.harness, "claude_code");
    assert.equal(okRes.text, "CLAUDE_OK");
    assert.equal(okRes.harnessSessionId, "cs_1");
    assert.equal(okRes.usage.totalTokens, 42);

    // Test real subprocess abort via agent.abort(sessionId)
    const slowRun = dev.run({
      sessionId: "claude-slow",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "SLEEP_FOREVER" }],
      workspaceDir: tmpDir,
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(dev.status, "busy");
    assert.equal(dev.abort("claude-slow"), true);
    await assert.rejects(
      () => slowRun,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(dev.status, "idle");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CodexCliHarness builds codex exec args, parses JSONL events, and aborts subprocess cleanly", async () => {
  const parsed = parseCodexExecOutput(
    [
      JSON.stringify({ type: "thread.started", thread_id: "thr_abc" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "npm test",
          aggregated_output: "all 10 passed",
          exit_code: 0,
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "CODEX_RESULT_READY" },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 80 },
      }),
    ].join("\n"),
  );
  assert.equal(parsed.harnessSessionId, "thr_abc");
  assert.equal(parsed.text, "CODEX_RESULT_READY");
  assert.equal(parsed.toolTrace.length, 1);
  assert.equal(parsed.toolTrace[0]?.tool, "command_execution");
  assert.equal(parsed.usage.totalTokens, 280);
  assert.equal(parsed.usage.cacheReadTokens, 50);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-codex-harness-"));
  const fakeCodex = path.join(tmpDir, "fake-codex.sh");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env bash
if [[ "$1" != "exec" ]]; then
  echo "expected exec subcommand" >&2
  exit 2
fi
printf '{"type":"thread.started","thread_id":"thr_live"}\n'
printf '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_SUBPROC_OK"}}\n'
printf '{"type":"turn.completed","usage":{"input_tokens":15,"output_tokens":10}}\n'
`,
    { mode: 0o755 },
  );

  try {
    const cfg = loadRuntimeConfig();
    const harness = new CodexCliHarness(new Semaphore(2), { binaryPath: fakeCodex });
    const harnesses = new HarnessRegistry().register(harness);
    cfg.models.default_harness = "codex_cli";
    delete cfg.models.roles.developer.harness;

    const registry = createAgentRegistryFromConfig({ config: cfg, harnesses });
    const planner = registry.getByRole("planner");
    const dev = registry.getByRole("developer");

    // Verify sandbox mode follows toolPolicy
    const roArgs = buildCodexExecArgs(
      {
        sessionId: "s-ro",
        agentId: "planner",
        role: "planner",
        displayName: "planner",
        model: "o3",
        roleConfig: cfg.models.roles.planner,
        budgets: planner.budgets,
        toolPolicy: planner.toolPolicy,
        toolScope: { role: "planner", workspaceDir: tmpDir, allowWrite: false, allowShell: false },
        toolRegistry: new ToolRegistry(),
        defaultSkills: [],
        workspaceRoot: tmpDir,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "q" }],
        signal: new AbortController().signal,
      },
      "PROMPT",
    );
    assert.equal(roArgs[0], "exec");
    assert.ok(roArgs.includes("--sandbox") && roArgs.includes("read-only"));

    const rwArgs = buildCodexExecArgs(
      {
        sessionId: "s-rw",
        agentId: "developer",
        role: "developer",
        displayName: "dev",
        model: "o3",
        roleConfig: cfg.models.roles.developer,
        budgets: dev.budgets,
        toolPolicy: dev.toolPolicy,
        toolScope: { role: "developer", workspaceDir: tmpDir, allowWrite: true, allowShell: true },
        toolRegistry: new ToolRegistry(),
        defaultSkills: [],
        workspaceRoot: tmpDir,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "q" }],
        signal: new AbortController().signal,
      },
      "PROMPT",
    );
    assert.ok(rwArgs.includes("--full-auto"));

    const res = await dev.run({
      systemPrompt: "sys",
      messages: [{ role: "user", content: "implement feature" }],
      workspaceDir: tmpDir,
    });
    assert.equal(res.harness, "codex_cli");
    assert.equal(res.text, "CODEX_SUBPROC_OK");
    assert.equal(res.harnessSessionId, "thr_live");
    assert.equal(res.usage.totalTokens, 25);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CloudRunnerHarness reserves remote extension point and dispatches when endpoint or transport is configured", async () => {
  const cfg = loadRuntimeConfig();
  cfg.models.default_harness = "cloud_runner";
  delete cfg.models.roles.developer.harness;

  // Unconfigured cloud runner throws explicit error
  const unconfiguredHarnesses = new HarnessRegistry().register(new CloudRunnerHarness());
  const reg1 = createAgentRegistryFromConfig({
    config: cfg,
    harnesses: unconfiguredHarnesses,
  });
  await assert.rejects(
    () =>
      reg1.getByRole("planner").run({
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
      }),
    CloudRunnerNotConfiguredError,
  );

  // Configured HTTP endpoint dispatches cleanly
  const captured: { body: Record<string, unknown> | null } = { body: null };
  const mockFetch: typeof fetch = async (_url, init) => {
    captured.body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        text: "CLOUD_OK",
        model: "cloud-v1",
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const configuredHarnesses = new HarnessRegistry().register(
    new CloudRunnerHarness({
      defaultConfig: { endpoint: "https://runner.example.com/execute", api_key: "test-key" },
      fetchImpl: mockFetch,
    }),
  );
  const reg2 = createAgentRegistryFromConfig({
    config: cfg,
    harnesses: configuredHarnesses,
  });
  const res = await reg2.getByRole("planner").run({
    sessionId: "cloud-s1",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "run in cloud" }],
  });
  assert.equal(res.harness, "cloud_runner");
  assert.equal(res.text, "CLOUD_OK");
  assert.equal(res.usage.totalTokens, 100);
  assert.equal(captured.body?.sessionId, "cloud-s1");
  assert.equal(captured.body?.role, "planner");
});
