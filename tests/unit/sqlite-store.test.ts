import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SqliteStore } from "../../src/store/sqlite-store.js";

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-store-test-"));
  return { dir, dbPath: path.join(dir, "test.db") };
}

test("SqliteStore creates all required tables (core + IPC + audit) in WAL mode", () => {
  const { dir, dbPath } = makeTempDb();
  const store = new SqliteStore(dbPath);
  try {
    const tables = store.listTableNames();
    const expected = [
      "arbitrations",
      "channel_bindings",
      "comment_edit_tasks",
      "comment_handled",
      "control_commands",
      "document_bindings",
      "inbox_events",
      "outbox_messages",
      "pending_clarifications",
      "pending_dev_setups",
      "project_stage_reviews",
      "service_runtime_state",
      "user_usage_ledger",
      "users",
      "workflow_runs",
      "workflow_status_transitions",
    ];
    assert.deepEqual(tables, expected);

    const mode = store.db.prepare("PRAGMA journal_mode").get() as {
      journal_mode: string;
    };
    assert.equal(mode.journal_mode.toLowerCase(), "wal");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteStore atomic transitionStageWithOutbox + depends_on ordering + rollback", () => {
  const { dir, dbPath } = makeTempDb();
  const store = new SqliteStore(dbPath);
  try {
    const runId = store.nextRunId(new Date("2026-12-11T10:00:00Z"));
    assert.equal(runId, "SA-20261211-001");

    store.createWorkflowRun({
      run_id: runId,
      project_name: "测试项目",
      kind: "research",
      status: "调研中",
      phase: "research",
      prompt: "调研方案",
      intent_contract: null,
      workspace_dir: path.join(dir, runId),
      repo_url: null,
      repo_dir: null,
      branch_name: null,
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_1",
      thread_a_root_msg_id: "om_1",
      worker_chat_id: null,
      current_round: 1,
      spec_sha256: null,
      open_questions_json: null,
      metadata_json: null,
    });

    const { outboxId: firstId } = store.transitionStageWithOutbox(
      runId,
      { status: "调研待验收", phase: "research_review" },
      {
        id: "ob_1",
        idempotency_key: "key_1",
        run_id: runId,
        bot_role: "planner",
        target_type: "reply",
        target_id: "om_1",
        payload_json: JSON.stringify({ text: "step 1" }),
        priority: 10,
        depends_on_id: null,
      },
    );

    store.enqueueOutbox({
      id: "ob_2",
      idempotency_key: "key_2",
      run_id: runId,
      bot_role: "commander",
      target_type: "reply",
      target_id: "om_1",
      payload_json: JSON.stringify({ text: "step 2" }),
      priority: 1,
      depends_on_id: firstId,
    });

    // Only ob_1 should be ready until ob_1 is marked sent
    const readyBefore = store.listReadyOutbox(10);
    assert.equal(readyBefore.length, 1);
    assert.equal(readyBefore[0]?.id, "ob_1");

    store.markOutboxSent("ob_1");
    const readyAfter = store.listReadyOutbox(10);
    assert.equal(readyAfter.length, 1);
    assert.equal(readyAfter[0]?.id, "ob_2");

    // Failed transaction rolls back workflow_runs update AND transition audit log
    assert.throws(() => {
      store.transaction(() => {
        store.updateWorkflowRun(runId, { status: "调研失败" });
        throw new Error("simulated crash");
      });
    });
    assert.equal(store.getWorkflowRun(runId)?.status, "调研待验收");

    // Verify immutable transition audit trail recorded create + atomic stage transition only (not rolled back one)
    const transitions = store.listStatusTransitions(runId);
    assert.equal(transitions.length, 2);
    assert.equal(transitions[0]?.from_status, null);
    assert.equal(transitions[0]?.to_status, "调研中");
    assert.equal(transitions[1]?.from_status, "调研中");
    assert.equal(transitions[1]?.to_status, "调研待验收");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteStore crash recovery restores interrupted runs, pending arbitrations, and running comment edits", () => {
  const { dir, dbPath } = makeTempDb();
  let store = new SqliteStore(dbPath);
  const runId = "SA-20261211-009";
  try {
    store.createWorkflowRun({
      run_id: runId,
      project_name: "崩溃恢复验证",
      kind: "development",
      status: "研发中",
      phase: "dev_phase2",
      prompt: "实现模块",
      intent_contract: null,
      workspace_dir: path.join(dir, runId),
      repo_url: null,
      repo_dir: null,
      branch_name: `feat/${runId}`,
      preview_url: null,
      preview_port: null,
      research_doc_url: null,
      spec_doc_url: null,
      acceptance_doc_url: null,
      thread_a_chat_id: "oc_1",
      thread_a_root_msg_id: "om_9",
      worker_chat_id: "oc_w9",
      current_round: 2,
      spec_sha256: "abc",
      open_questions_json: null,
      metadata_json: null,
    });
    store.createArbitration({
      id: "arb_1",
      run_id: runId,
      phase: "dev_phase2",
      round: 3,
      summary: "满 3 轮未决",
      options_json: JSON.stringify(["继续修改", "采纳当前版本"]),
    });
    store.enqueueCommentEditTask({
      id: "ce_1",
      file_token: "doxcn123",
      run_id: runId,
      author_role: "planner",
      comment_id: "c_1",
      comment_text: "请补充架构图",
      requester_open_id: "ou_owner",
    });
    store.updateCommentEditTask("ce_1", "running");
    store.close();

    // Simulate process restart
    store = new SqliteStore(dbPath);
    const snap = store.getRecoverySnapshot();
    assert.equal(snap.interruptedRuns.length, 1);
    assert.equal(snap.interruptedRuns[0]?.run_id, runId);
    assert.equal(snap.pendingArbitrations.length, 1);
    assert.equal(snap.pendingArbitrations[0]?.id, "arb_1");
    assert.equal(snap.unfinishedCommentEdits.length, 1);
    assert.equal(snap.unfinishedCommentEdits[0]?.status, "queued");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
