import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentLoop } from "../../src/runtime/agent-loop.js";
import { trimConversationHistory } from "../../src/runtime/context-budget.js";
import { DirectHttpLLMClient } from "../../src/runtime/llm-client.js";
import { KeyedSerialQueue, Semaphore } from "../../src/runtime/semaphore.js";
import {
  defaultScopeForRole,
  isSafeReadOnlyCommand,
  ToolRegistry,
} from "../../src/runtime/tool-registry.js";
import { HostSkillCatalog } from "../../src/skills/host-skill-catalog.js";

test("Semaphore enforces max concurrency and KeyedSerialQueue preserves FIFO per key", async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    [1, 2, 3, 4, 5].map(() =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);

  const q = new KeyedSerialQueue();
  const order: number[] = [];
  await Promise.all([
    q.enqueue("docA", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
    }),
    q.enqueue("docA", async () => {
      order.push(2);
    }),
    q.enqueue("docA", async () => {
      order.push(3);
    }),
  ]);
  assert.deepEqual(order, [1, 2, 3]);
});

test("trimConversationHistory preserves initial contract, pinned evidence, and recent turns", () => {
  const msgs = [
    { role: "user" as const, content: "ORIGINAL_CONTRACT: build super agent" },
    { role: "assistant" as const, content: "PINNED_EVIDENCE: key facts", pinned: true },
    ...Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `TURN_${i}_` + "x".repeat(4000),
    })),
    { role: "user" as const, content: "LATEST_MESSAGE" },
  ];

  const trimmed = trimConversationHistory(msgs, 5000, 100);
  assert.ok(trimmed.droppedCount > 0);
  assert.equal(trimmed.messages[0]?.content, "ORIGINAL_CONTRACT: build super agent");
  assert.ok(
    trimmed.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("PINNED_EVIDENCE"),
    ),
  );
  assert.equal(trimmed.messages[trimmed.messages.length - 1]?.content, "LATEST_MESSAGE");
});

test("DirectHttpLLMClient + AgentLoop streams SSE, handles length truncation continuation, and parses base64 images", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-http-test-"));
  const settingsPath = path.join(tmpDir, "provider.json");
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://mock.local/anthropic",
        ANTHROPIC_AUTH_TOKEN: "mock-token-not-real",
        ANTHROPIC_MODEL: "glm-5.4",
      },
    }),
  );

  let calls = 0;
  const mockFetch: typeof fetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body || "{}"));
    assert.equal(body.stream, true);

    const sseLines =
      calls === 1
        ? [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":100}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PART_1_"}}',
            'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":50}}',
          ]
        : [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":120}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PART_2"}}',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":30}}',
          ];

    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const line of sseLines) {
          controller.enqueue(enc.encode(line + "\n\n"));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };

  try {
    const loop = new AgentLoop(new DirectHttpLLMClient(mockFetch));
    const res = await loop.execute({
      sessionId: "sess-sse-test",
      agentId: "planner",
      role: "planner",
      displayName: "planner",
      model: "glm-5.4",
      roleConfig: {
        harness: "builtin_loop",
        settings_file: settingsPath,
        max_turns: 4,
        context_budget_tokens: 500_000,
        model_context_window: 1_000_000,
      },
      budgets: {
        maxTurns: 4,
        contextBudgetTokens: 500_000,
        modelContextWindow: 1_000_000,
        idleTimeoutMs: 30_000,
        hardTimeoutMs: 60_000,
        maxTimeoutRetries: 1,
        maxLengthContinuations: 3,
      },
      toolPolicy: { allowWrite: false, allowShell: false },
      toolRegistry: new ToolRegistry(),
      toolScope: defaultScopeForRole("planner", tmpDir),
      defaultSkills: [],
      workspaceRoot: tmpDir,
      systemPrompt: "sys",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            { type: "image", mediaType: "image/png", base64: "iVBORw0KGgo=" },
          ],
        },
      ],
      signal: new AbortController().signal,
    });
    assert.equal(calls, 2);
    assert.equal(res.text, "PART_1_PART_2");
    assert.equal(res.continuations, 1);
    assert.equal(res.finishReason, "stop");
    assert.equal(res.usage.totalTokens, 300);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ToolRegistry enforces role write isolation, read-only CLI guard, and symlink hot-reload skills", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tool-test-"));
  const skillRoot = path.join(tmpDir, "skills-real");
  const skillLinkRoot = path.join(tmpDir, "skills-link");
  const wsDir = path.join(tmpDir, "ws");
  fs.mkdirSync(path.join(skillRoot, "demo-skill", "references"), { recursive: true });
  fs.mkdirSync(skillLinkRoot, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot, "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo\n---\n# Body",
  );
  fs.writeFileSync(
    path.join(skillRoot, "demo-skill", "references", "guide.md"),
    "ref guide",
  );
  fs.symlinkSync(
    path.join(skillRoot, "demo-skill"),
    path.join(skillLinkRoot, "demo-skill"),
  );

  try {
    const catalog = new HostSkillCatalog([skillLinkRoot], 15_000, 65_536, ["demo-skill"]);
    const skills = catalog.listSkills();
    assert.equal(skills.length, 1);
    assert.equal(skills[0]?.realPath, fs.realpathSync(path.join(skillRoot, "demo-skill")));
    assert.deepEqual(skills[0]?.references, ["references/guide.md"]);
    assert.ok(catalog.buildDefaultDocSkillsPrompt().includes("# Body"));

    const registry = new ToolRegistry(catalog);
    const plannerScope = defaultScopeForRole("planner", wsDir);
    const devScope = defaultScopeForRole("developer", wsDir);

    await assert.rejects(
      () =>
        registry.execute(
          "write_workspace_file",
          { path: "a.txt", content: "hi" },
          plannerScope,
        ),
      /does not have write permission/,
    );

    await registry.execute(
      "write_workspace_file",
      { path: "a.txt", content: "hello" },
      devScope,
    );
    const readBack = await registry.execute(
      "read_workspace_file",
      { path: "a.txt" },
      plannerScope,
    );
    assert.equal(readBack, "hello");

    assert.equal(isSafeReadOnlyCommand(["whiteboard-cli", "--check", "a.json"]), true);
    assert.equal(
      isSafeReadOnlyCommand(["lark-cli", "docs", "+script", "--command", "parse"]),
      true,
    );
    assert.equal(isSafeReadOnlyCommand(["rm", "-rf", "/"]), false);
    assert.equal(isSafeReadOnlyCommand(["git", "push"]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
