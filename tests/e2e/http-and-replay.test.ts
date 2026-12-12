import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadRuntimeConfig } from "../../src/config/loader.js";
import { createSuperAgentApp } from "../../src/index.js";

test("E2E HTTP Server: dashboard, SVG asset fallback, skills API, workflows, replay, decision, and arbitrations", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-e2e-"));
  const config = loadRuntimeConfig();
  config.server.port = 0; // ephemeral free port
  config.server.host = "127.0.0.1";
  config.server.db_path = path.join(tmp, "e2e.db");
  config.server.workspace_root = tmp;

  const app = createSuperAgentApp(config, {
    enableFeishu: false,
    enableCommentPolling: false,
  });

  const { host, port } = await app.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    // 1. Healthz
    const hz = await fetch(`${baseUrl}/healthz`).then((r) => r.json() as Promise<any>);
    assert.equal(hz.ok, true);
    assert.ok(hz.memory.rssMb > 0 && hz.memory.rssMb < 512);

    // 2. Dashboard HTML works both on / and /super-agent/ with Metro 5-column & 4-summary layout
    const html1 = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html1.includes("项目总数与全局分布"));
    assert.ok(html1.includes("项目与关联产物"));
    assert.ok(html1.includes("执行流水线"));
    const html2 = await fetch(`${baseUrl}/super-agent/dashboard`).then((r) => r.text());
    assert.ok(html2.includes("border-radius: 0 !important"));

    // 3. Banner & favicon return 200 OK (real PNG from assets/web/ or SVG fallback)
    const bannerRes = await fetch(`${baseUrl}/assets/banner.png`);
    assert.equal(bannerRes.status, 200);
    assert.ok(/image\/(png|svg\+xml)/.test(bannerRes.headers.get("content-type") || ""));
    const favRes = await fetch(`${baseUrl}/assets/favicon.png`);
    assert.equal(favRes.status, 200);
    assert.ok(/image\/(png|svg\+xml)/.test(favRes.headers.get("content-type") || ""));

    // 4. Skills API exposes host skills with realPath & updatedAt
    const skillsRes = await fetch(`${baseUrl}/api/skills`).then((r) => r.json() as Promise<any>);
    assert.ok(skillsRes.count > 0);
    assert.ok(skillsRes.skills[0].realPath);
    assert.ok(skillsRes.skills[0].updatedAt);

    // 5. Create workflow (autoStart=false for deterministic API test) & inspect dashboard projects
    const createRes = await fetch(`${baseUrl}/api/workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "调研分布式调度架构",
        projectName: "分布式调度调研",
        kind: "research",
        autoStart: false,
      }),
    }).then((r) => r.json() as Promise<any>);
    assert.equal(createRes.ok, true);
    const runId = createRes.workflow.run_id as string;
    assert.match(runId, /^SA-\d{8}-\d{3}$/);

    // Simulate transitioning to awaiting acceptance & approve via Dashboard API
    app.store.updateWorkflowRun(runId, { status: "调研待验收" });
    const projList = await fetch(
      `${baseUrl}/api/dashboard/projects?status=${encodeURIComponent("调研待验收")}`,
    ).then((r) => r.json() as Promise<any>);
    assert.equal(projList.projects.length, 1);
    assert.equal(projList.projects[0].canAccept, true);

    const decRes = await fetch(
      `${baseUrl}/api/dashboard/projects/${encodeURIComponent(runId)}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", decidedBy: "e2e_owner" }),
      },
    ).then((r) => r.json() as Promise<any>);
    assert.equal(decRes.ok, true);
    assert.equal(decRes.project.status, "调研成功");

    // 6. Feishu replay endpoint (greeting) + outbox inspection
    const replayRes = await fetch(`${baseUrl}/api/feishu/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt_e2e_greet_1",
        botRole: "commander",
        chatId: "oc_e2e",
        messageId: "om_e2e_1",
        text: "你好",
      }),
    }).then((r) => r.json() as Promise<any>);
    assert.equal(replayRes.accepted, true);

    const outboxRes = await fetch(`${baseUrl}/api/outbox`).then((r) => r.json() as Promise<any>);
    assert.ok(outboxRes.messages.length >= 1);

    // 7. Arbitrations & comment-edits endpoints
    const arbRes = await fetch(`${baseUrl}/api/arbitrations`).then((r) => r.json() as Promise<any>);
    assert.ok(Array.isArray(arbRes.arbitrations));
    const ceRes = await fetch(`${baseUrl}/api/feishu/comment-edits`).then((r) => r.json() as Promise<any>);
    assert.ok(Array.isArray(ceRes.tasks));
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
