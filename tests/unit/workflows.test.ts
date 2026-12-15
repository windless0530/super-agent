import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  AgyCliHarness,
  createAgentRegistryFromConfig,
  HarnessRegistry,
  type AgentHarness,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
} from "../../src/agents/index.js";
import { Semaphore } from "../../src/runtime/semaphore.js";
import { DevDeliveryGate } from "../../src/collaboration/dev-delivery.js";
import {
  assertRoleWriteBoundary,
  DevelopmentOrchestrator,
  sha256,
} from "../../src/collaboration/orchestrator.js";
import { RepoProvisioner } from "../../src/collaboration/repo-provisioner.js";
import {
  extractOpenQuestions,
  ResearchWorkflow,
} from "../../src/collaboration/research-workflow.js";
import {
  parseSelfTestHandoff,
  verifySelfTestHandoff,
} from "../../src/collaboration/self-test-gate.js";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";

class MockHarness implements AgentHarness {
  readonly kind: "agy_cli" | "claude_code" | "builtin_loop";
  private readonly handler: (ctx: HarnessExecutionContext) => HarnessExecutionResult;

  constructor(
    kind: "agy_cli" | "claude_code" | "builtin_loop",
    handler: (ctx: HarnessExecutionContext) => HarnessExecutionResult,
  ) {
    this.kind = kind;
    this.handler = handler;
  }
  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    return this.handler(ctx);
  }
}

test("ResearchWorkflow rejects zero-retrieval drafts, accepts evidence-backed draft, and extracts OPEN-XX", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-res-wf-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  let plannerRound = 0;

  const mockHandler = (ctx: HarnessExecutionContext): HarnessExecutionResult => {
    if (ctx.role === "planner") {
      plannerRound += 1;
      const trace =
        plannerRound === 1
          ? []
          : [
              {
                tool: "search_web",
                input: { q: "node:sqlite wal" },
                outputPreview: "verified docs",
                timestamp: new Date().toISOString(),
              },
            ];
      return {
        text: `# 技术方案 Round ${plannerRound}\n\nOPEN-01: [BLOCKING] 确认认证模式\nOPEN-02: 确认日志保留周期`,
        harness: "agy_cli",
        model: "mock",
        finishReason: "stop",
        toolTrace: trace,
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        durationMs: 10,
      };
    }
    return {
      text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "ok", "issues": []}\n```',
      harness: "agy_cli",
      model: "mock",
      finishReason: "stop",
      toolTrace: [],
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      durationMs: 10,
    };
  };

  const harnesses = new HarnessRegistry();
  harnesses.register(new MockHarness("agy_cli", mockHandler));
  harnesses.register(new MockHarness("claude_code", mockHandler));
  const agents = createAgentRegistryFromConfig({ config, harnesses });
  const wf = new ResearchWorkflow(config, store, agents);

  try {
    const runId = "SA-20261211-101";
    const ws = path.join(tmp, runId);
    fs.mkdirSync(ws, { recursive: true });
    store.createWorkflowRun({
      run_id: runId,
      project_name: "调研硬证据门禁测试",
      kind: "research",
      status: "调研中",
      phase: "research",
      prompt: "调研 SQLite WAL 架构",
      intent_contract: null,
      workspace_dir: ws,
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
      current_round: 0,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    const result = await wf.run({
      runId,
      prompt: "调研 SQLite WAL 架构",
      workspaceDir: ws,
    });
    // Round 1 had 0 tool trace -> auto-rejected by hard evidence gate; Round 2 had trace -> approved
    assert.equal(result.roundsExecuted, 2);
    assert.equal(result.consensusReached, true);
    assert.equal(result.hasBlockingOpenQuestions, true);
    assert.equal(result.openQuestions.length, 2);
    assert.equal(extractOpenQuestions(result.finalMarkdown)[0]?.id, "OPEN-01");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SelfTestHandoff rejects wrong spec hash and localhost preview URL, accepts valid handoff", async () => {
  const expectedSha = sha256("# spec");
  const bad = await verifySelfTestHandoff({
    handoff: {
      specVersion: "wrong",
      branch: "main",
      commitSha: "abc1234",
      testCases: [{ name: "t1", command: "npm test", exitCode: 1 }],
      previewRequired: true,
      previewUrl: "http://127.0.0.1:18100",
      previewPort: 18100,
    },
    expectedSpecSha256: expectedSha,
    runId: "SA-20261211-202",
    protectedBranches: ["main", "master", "develop"],
    mainServerPort: 3080,
  });
  assert.equal(bad.passed, false);
  assert.ok(bad.reasons.length >= 4);

  const parsed = parseSelfTestHandoff(
    'Done!\n```json\n{"specVersion":"' +
      expectedSha +
      '","branch":"feat/SA-20261211-202","commitSha":"abcdef123456","testCases":[{"name":"unit","command":"npm test","exitCode":0}],"previewRequired":true,"previewUrl":"https://elio.fans/sa-preview/18105/","previewPort":18105}\n```',
  );
  const good = await verifySelfTestHandoff({
    handoff: parsed,
    expectedSpecSha256: expectedSha,
    runId: "SA-20261211-202",
    protectedBranches: ["main", "master", "develop"],
    mainServerPort: 3080,
    probeUrl: async () => 200,
  });
  assert.equal(good.passed, true);
  assert.equal(good.probeStatus, 200);
});

test("DevDeliveryGate enforces branch contract, pushes, and idempotently injects 4 acceptance elements", async () => {
  const config = loadRuntimeConfig();
  const commands: string[][] = [];
  const gate = new DevDeliveryGate(config, async (args) => {
    commands.push(args);
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
      return { stdout: "feat/SA-20261211-303\n", stderr: "" };
    }
    if (args[0] === "status") {
      return { stdout: " M src/app.ts\n", stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] === "HEAD") {
      return { stdout: "deadbeef1234567890\n", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });

  const ev = await gate.commitAndPushBeforeAcceptance({
    runId: "SA-20261211-303",
    repoUrl: "git@github.com:windless0530/demo.git",
    repoDir: "/home/ubuntu/super-agent-workspace/SA-20261211-303/.dev/demo",
    previewUrl: "https://elio.fans/sa-preview/18108/",
    previewRequired: true,
  });

  assert.equal(ev.pushedToOrigin, true);
  assert.equal(
    ev.branchCommitsUrl,
    "https://github.com/windless0530/demo/commits/feat/SA-20261211-303",
  );
  assert.equal(
    ev.latestCommitUrl,
    "https://github.com/windless0530/demo/commit/deadbeef1234567890",
  );
  assert.ok(commands.some((c) => c[0] === "push" && c.includes("feat/SA-20261211-303")));

  const once = gate.injectAcceptanceElements("# Report", ev);
  const twice = gate.injectAcceptanceElements(once, ev);
  assert.equal(once, twice);
  assert.ok(once.includes("origin/feat/SA-20261211-303"));
  assert.ok(once.includes(ev.branchCommitsUrl));
  assert.ok(once.includes(ev.repoDir));
  assert.ok(once.includes("https://elio.fans/sa-preview/18108/"));
});

test("DevelopmentOrchestrator enforces role boundaries and SelfTestHandoff without consuming review rounds", async () => {
  assert.throws(() => assertRoleWriteBoundary("spec_writer", "phase2-dev/a.ts"));
  assert.doesNotThrow(() => assertRoleWriteBoundary("spec_writer", "phase1-spec/spec.md"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-dev-wf-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  config.server.workspace_root = tmp;
  config.models.roles.developer.harness = "agy_cli";

  const runId = "SA-20261211-404";
  const ws = path.join(tmp, runId);
  const fakeRepoDir = path.join(ws, ".dev", "demo");
  fs.mkdirSync(path.join(fakeRepoDir, ".git"), { recursive: true });

  store.createWorkflowRun({
    run_id: runId,
    project_name: "SARA双阶段测试",
    kind: "development",
    status: "研发中",
    phase: "dev_phase1",
    prompt: "实现计算器模块",
    intent_contract: null,
    workspace_dir: ws,
    repo_url: "git@github.com:windless0530/demo.git",
    repo_dir: fakeRepoDir,
    branch_name: `feat/${runId}`,
    preview_url: null,
    preview_port: null,
    research_doc_url: null,
    spec_doc_url: null,
    acceptance_doc_url: null,
    thread_a_chat_id: null,
    thread_a_root_msg_id: null,
    worker_chat_id: null,
    current_round: 0,
    spec_sha256: null,
    open_questions_json: null,
    metadata_json: null,
  });

  const specBody = `# Spec\n## 验收标准与可体验环境产物\n单测通过\n## 分支契约\n分支 feat/${runId}`;
  const expectedSha = sha256(specBody);
  let devCalls = 0;
  let devReviewerPhase2Calls = 0;

  const mockDevHandler = (ctx: HarnessExecutionContext): HarnessExecutionResult => {
    if (ctx.role === "spec_writer") {
      return {
        text: specBody,
        harness: "agy_cli",
        model: "mock",
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 5,
      };
    }
    if (ctx.role === "developer") {
      devCalls += 1;
      if (devCalls === 1) {
        // First attempt fails SelfTestHandoff (wrong hash) -> should bounce without consuming dev_reviewer
        return {
          text: '```json\n{"specVersion":"bad","branch":"feat/' + runId + '","commitSha":"abcdef1","testCases":[{"name":"t","command":"npm test","exitCode":0}],"previewRequired":false}\n```',
          harness: "agy_cli",
          model: "mock",
          finishReason: "stop",
          toolTrace: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          durationMs: 5,
        };
      }
      return {
        text:
          'Implementation ready.\n```json\n{"specVersion":"' +
          expectedSha +
          '","branch":"feat/' +
          runId +
          '","commitSha":"abcdef1234","testCases":[{"name":"unit","command":"npm test","exitCode":0}],"previewRequired":false}\n```',
        harness: "agy_cli",
        model: "mock",
        finishReason: "stop",
        toolTrace: [],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        durationMs: 5,
      };
    }
    // dev_reviewer
    const promptStr = String(ctx.messages[0]?.content ?? "");
    if (promptStr.includes("SelfTestHandoff")) {
      devReviewerPhase2Calls += 1;
    }
    return {
      text: '```json\n{"approved": true, "summary": "LGTM", "issues": []}\n```',
      harness: "agy_cli",
      model: "mock",
      finishReason: "stop",
      toolTrace: [],
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      durationMs: 5,
    };
  };

  const harnesses = new HarnessRegistry();
  harnesses.register(new MockHarness("agy_cli", mockDevHandler));
  const agents = createAgentRegistryFromConfig({ config, harnesses });

  const fakeProvisioner = new RepoProvisioner(config);
  fakeProvisioner.provisionRepo = async () => ({
    ok: true,
    repo: {
      repoUrl: "git@github.com:windless0530/demo.git",
      repoName: "demo",
      repoDir: fakeRepoDir,
      branchName: `feat/${runId}`,
    },
  });

  const fakeDelivery = new DevDeliveryGate(config, async (args) => {
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
      return { stdout: `feat/${runId}\n`, stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] === "HEAD") {
      return { stdout: "abcdef1234567890\n", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });

  const orch = new DevelopmentOrchestrator(
    config,
    store,
    agents,
    fakeProvisioner,
    fakeDelivery,
    undefined,
    { getGitDiff: async () => "+export const ok = true;" },
  );

  try {
    const res = await orch.run({
      runId,
      prompt: "实现计算器模块",
      repoHint: "windless0530/demo",
      workspaceDir: ws,
    });
    assert.equal(res.status, "awaiting_acceptance");
    assert.equal(devCalls, 2);
    assert.equal(devReviewerPhase2Calls, 1); // first bad handoff did not consume review round
    assert.equal(store.getWorkflowRun(runId)?.status, "研发待验收");
    assert.equal(store.getWorkflowRun(runId)?.spec_sha256, expectedSha);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ResearchWorkflow saves mid-round checkpoint after planner and resumes directly at plan_reviewer on retry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-res-resume-"));
  const store = new SqliteStore(path.join(tmp, "sa.db"));
  const config = loadRuntimeConfig();
  let plannerCalls = 0;
  let reviewerCalls = 0;

  const mockHandler = (ctx: HarnessExecutionContext): HarnessExecutionResult => {
    if (ctx.role === "planner") {
      plannerCalls += 1;
      return {
        text: "<title>方案</title><h1 seq=\"auto\">核心结论</h1><p>证据内容</p>",
        harness: "agy_cli",
        model: "mock",
        finishReason: "stop",
        toolTrace: [
          {
            tool: "mcp:web_search_prime",
            input: { search_query: "vibe coding" },
            outputPreview: "verified",
            timestamp: new Date().toISOString(),
          },
        ],
        usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300 },
        durationMs: 20,
      };
    }
    reviewerCalls += 1;
    if (reviewerCalls === 1) {
      throw new Error("agy_cli idle-timed out after 600000ms");
    }
    return {
      text: '```json\n{"approved": true, "evidenceAuditPassed": true, "summary": "通过", "issues": []}\n```',
      harness: "agy_cli",
      model: "mock",
      finishReason: "stop",
      toolTrace: [],
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
      durationMs: 15,
    };
  };

  const harnesses = new HarnessRegistry();
  harnesses.register(new MockHarness("agy_cli", mockHandler));
  harnesses.register(new MockHarness("claude_code", mockHandler));
  const agents = createAgentRegistryFromConfig({ config, harnesses });
  const wf = new ResearchWorkflow(config, store, agents);

  try {
    const runId = "SA-20261215-901";
    const ws = path.join(tmp, runId);
    fs.mkdirSync(ws, { recursive: true });
    store.createWorkflowRun({
      run_id: runId,
      project_name: "断点恢复评审测试",
      kind: "research",
      status: "调研中",
      phase: "research",
      prompt: "调研断点恢复",
      intent_contract: null,
      workspace_dir: ws,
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
      current_round: 0,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    // First run: planner succeeds, reviewer fails -> mid-round checkpoint persisted
    await assert.rejects(
      wf.run({ runId, prompt: "调研断点恢复", workspaceDir: ws }),
      /idle-timed out/,
    );
    assert.equal(plannerCalls, 1);
    assert.equal(reviewerCalls, 1);

    // Second run (resume): MUST reuse round-1 draft without re-running planner
    const resumed = await wf.run({ runId, prompt: "调研断点恢复", workspaceDir: ws });
    assert.equal(plannerCalls, 1);
    assert.equal(reviewerCalls, 2);
    assert.equal(resumed.consensusReached, true);
    assert.equal(resumed.roundsExecuted, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgyCliHarness retries automatically on idle timeout when maxTimeoutRetries >= 1", async () => {
  let spawnCount = 0;
  const fakeSpawn = (() => {
    spawnCount += 1;
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.pid = 0; // avoid killing test runner process group
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;

    if (spawnCount === 1) {
      // Simulate silent hang -> idleTimer kills and triggers close(null)
      setTimeout(() => child.emit("close", null), 120);
    } else {
      // Second attempt succeeds cleanly
      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({ event: "result", result: { status: "DONE", response: "recovered-ok" } })}\n`,
        );
        child.emit("close", 0);
      }, 15);
    }
    return child;
  }) as unknown as typeof spawn;

  const harness = new AgyCliHarness(new Semaphore(2), { spawnImpl: fakeSpawn });
  const ac = new AbortController();
  const res = await harness.execute({
    sessionId: "sess-retry-1",
    agentId: "plan_reviewer",
    role: "plan_reviewer",
    displayName: "SA-方案-圣裁",
    model: "gemini-4-carbon-high",
    roleConfig: {
      model: "gemini-4-carbon-high",
      effort: "high",
      max_turns: 15,
      context_budget_tokens: 500000,
      model_context_window: 1000000,
    },
    budgets: {
      maxTurns: 15,
      contextBudgetTokens: 500000,
      modelContextWindow: 1000000,
      idleTimeoutMs: 60,
      hardTimeoutMs: 10_000,
      maxTimeoutRetries: 1,
      maxLengthContinuations: 1,
    },
    toolPolicy: { allowWrite: false, allowShell: true },
    toolScope: { role: "plan_reviewer", workspaceDir: os.tmpdir(), allowWrite: false, allowShell: true },
    defaultSkills: [],
    workspaceRoot: os.tmpdir(),
    systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    signal: ac.signal,
  } as unknown as HarnessExecutionContext);

  assert.equal(spawnCount, 2);
  assert.equal(res.text, "recovered-ok");
});
