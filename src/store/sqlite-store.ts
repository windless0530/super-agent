import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queryAll, queryGet } from "./sqlite-helpers.js";

export type DashboardStatus =
  | "等待澄清"
  | "调研中"
  | "调研待验收"
  | "调研成功"
  | "调研失败"
  | "研发中"
  | "研发待验收"
  | "研发成功"
  | "研发失败";

export type WorkflowKind =
  | "research"
  | "development"
  | "research_then_development";

export interface WorkflowRunRow {
  run_id: string;
  project_name: string;
  kind: WorkflowKind;
  status: DashboardStatus;
  phase: string;
  prompt: string;
  intent_contract: string | null;
  workspace_dir: string;
  repo_url: string | null;
  repo_dir: string | null;
  branch_name: string | null;
  preview_url: string | null;
  preview_port: number | null;
  research_doc_url: string | null;
  spec_doc_url: string | null;
  acceptance_doc_url: string | null;
  thread_a_chat_id: string | null;
  thread_a_root_msg_id: string | null;
  worker_chat_id: string | null;
  current_round: number;
  spec_sha256: string | null;
  open_questions_json: string | null;
  metadata_json: string | null;
  requester_user_id?: string | null;
  requester_union_id?: string | null;
  requester_open_id?: string | null;
  rework_count?: number;
  created_at: string;
  updated_at: string;
}

export interface UserRow {
  id: string;
  union_id: string;
  open_id: string | null;
  display_name: string;
  avatar_url: string | null;
  role: "owner" | "developer" | "member";
  status: "active" | "disabled";
  is_external: number;
  quota_json: string | null;
  profile_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserUsageLedgerRow {
  id: string;
  user_id: string;
  run_id: string | null;
  agent_role: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  created_at: string;
}

export interface ArbitrationRow {
  id: string;
  run_id: string;
  phase: string;
  round: number;
  summary: string;
  options_json: string;
  status: "pending" | "resolved" | "cancelled";
  decision: string | null;
  decided_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface InboxEventRow {
  event_id: string;
  source: string;
  bot_role: string;
  chat_id: string;
  message_id: string;
  root_id: string | null;
  parent_id: string | null;
  sender_open_id: string;
  sender_union_id?: string | null;
  text_content: string;
  raw_json: string;
  status: "received" | "processing" | "done" | "ignored" | "failed";
  created_at: string;
}

export interface TransitionAuditContext {
  triggerSource: string;
  actor: string;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface WorkflowStatusTransitionRow {
  id: string;
  run_id: string;
  from_status: string | null;
  to_status: string;
  from_phase: string | null;
  to_phase: string;
  trigger_source: string;
  actor: string;
  reason: string | null;
  metadata_json: string | null;
  created_at: string;
}

export interface OutboxMessageRow {
  id: string;
  idempotency_key: string;
  run_id: string | null;
  bot_role: string;
  target_type: "reply" | "chat" | "chat_card" | "card" | "dm_card" | "dm_text" | "reaction";
  target_id: string;
  payload_json: string;
  priority: number;
  depends_on_id: string | null;
  status: "pending" | "sent" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface ChannelBindingRow {
  id: string;
  run_id: string;
  binding_type: "thread_a" | "worker_group";
  chat_id: string;
  root_message_id: string | null;
  created_at: string;
}

export interface DocumentBindingRow {
  file_token: string;
  run_id: string;
  doc_type: "research" | "spec" | "acceptance";
  author_role: string;
  title: string;
  url: string;
  last_comment_poll_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommentEditTaskRow {
  id: string;
  file_token: string;
  run_id: string;
  author_role: string;
  comment_id: string;
  comment_text: string;
  requester_open_id: string;
  status: "queued" | "running" | "done" | "failed";
  result_summary: string | null;
  created_at: string;
  updated_at: string;
}

export interface PendingDevSetupRow {
  run_id: string;
  chat_id: string;
  root_message_id: string | null;
  reason: string;
  status: "waiting" | "resolved" | "cancelled";
  created_at: string;
  updated_at: string;
}

export type StageDecisionKind =
  | "approve"
  | "rework"
  | "fail"
  | "override_approve"
  | "reopen"
  | "start_dev";

export interface ProjectStageReviewRow {
  id: string;
  run_id: string;
  stage: "research" | "development";
  decision: StageDecisionKind;
  feedback: string | null;
  decided_by: string;
  created_at: string;
}

export interface PendingClarificationRow {
  id: string;
  run_id: string;
  chat_id: string;
  root_message_id: string;
  round: number;
  questions_json: string;
  defaults_json: string;
  answers_json: string | null;
  status: "waiting" | "resolved" | "skipped" | "cancelled";
  created_at: string;
  updated_at: string;
}

export interface ServiceRuntimeStateRow {
  service_name: string;
  pid: number;
  status: "running" | "stopped";
  started_at: string;
  updated_at: string;
  payload_json: string;
}

export type ControlCommandType =
  | "stage_decision"
  | "agent_abort"
  | "create_workflow"
  | "resolve_arbitration"
  | "apply_comments"
  | "chat"
  | "feishu_replay";

export interface ControlCommandRow {
  id: string;
  command_type: ControlCommandType;
  target_id: string | null;
  payload_json: string;
  status: "pending" | "processing" | "done" | "failed";
  result_json: string | null;
  error_text: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export class SqliteStore {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private txDepth = 0;
  private stmtDashboardFp: ReturnType<DatabaseSync["prepare"]> | null = null;
  private stmtDataVersion: ReturnType<DatabaseSync["prepare"]> | null = null;
  private stmtTotalChanges: ReturnType<DatabaseSync["prepare"]> | null = null;

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.txDepth += 1;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore savepoint rollback error
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.txDepth = 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        prompt TEXT NOT NULL,
        intent_contract TEXT,
        workspace_dir TEXT NOT NULL,
        repo_url TEXT,
        repo_dir TEXT,
        branch_name TEXT,
        preview_url TEXT,
        preview_port INTEGER,
        research_doc_url TEXT,
        spec_doc_url TEXT,
        acceptance_doc_url TEXT,
        thread_a_chat_id TEXT,
        thread_a_root_msg_id TEXT,
        worker_chat_id TEXT,
        current_round INTEGER NOT NULL DEFAULT 0,
        spec_sha256 TEXT,
        open_questions_json TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS arbitrations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        round INTEGER NOT NULL,
        summary TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        decided_by TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS inbox_events (
        event_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        bot_role TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        root_id TEXT,
        parent_id TEXT,
        sender_open_id TEXT NOT NULL,
        text_content TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'received',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_chat_root ON inbox_events(chat_id, root_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_message_id ON inbox_events(message_id);

      CREATE TABLE IF NOT EXISTS outbox_messages (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        run_id TEXT,
        bot_role TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        depends_on_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status_priority ON outbox_messages(status, priority, created_at);

      CREATE TABLE IF NOT EXISTS channel_bindings (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        binding_type TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        root_message_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(binding_type, chat_id, root_message_id),
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS document_bindings (
        file_token TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        author_role TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        last_comment_poll_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS comment_handled (
        file_token TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        reply_id TEXT,
        action TEXT NOT NULL,
        handled_at TEXT NOT NULL,
        PRIMARY KEY (file_token, comment_id)
      );

      CREATE TABLE IF NOT EXISTS pending_dev_setups (
        run_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        root_message_id TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'waiting',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS comment_edit_tasks (
        id TEXT PRIMARY KEY,
        file_token TEXT NOT NULL,
        run_id TEXT NOT NULL,
        author_role TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        comment_text TEXT NOT NULL,
        requester_open_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        result_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(file_token, comment_id),
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_comment_edits_doc_status ON comment_edit_tasks(file_token, status, created_at);

      CREATE TABLE IF NOT EXISTS project_stage_reviews (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        decision TEXT NOT NULL,
        feedback TEXT,
        decided_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pending_clarifications (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        root_message_id TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        questions_json TEXT NOT NULL,
        defaults_json TEXT NOT NULL,
        answers_json TEXT,
        status TEXT NOT NULL DEFAULT 'waiting',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS workflow_status_transitions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        from_phase TEXT,
        to_phase TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_transitions_run_time
        ON workflow_status_transitions(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_created
        ON workflow_runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_channel_bindings_chat_root
        ON channel_bindings(chat_id, root_message_id);
      CREATE INDEX IF NOT EXISTS idx_arbitrations_run_status
        ON arbitrations(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_document_bindings_run
        ON document_bindings(run_id);

      CREATE TABLE IF NOT EXISTS service_runtime_state (
        service_name TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS control_commands (
        id TEXT PRIMARY KEY,
        command_type TEXT NOT NULL,
        target_id TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_json TEXT,
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_control_commands_status_created
        ON control_commands(status, created_at ASC);

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        union_id TEXT NOT NULL UNIQUE,
        open_id TEXT,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        is_external INTEGER NOT NULL DEFAULT 0,
        quota_json TEXT,
        profile_synced_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_users_open_id ON users(open_id);

      CREATE TABLE IF NOT EXISTS user_usage_ledger (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        run_id TEXT,
        agent_role TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_user_time
        ON user_usage_ledger(user_id, created_at DESC);
    `);

    // Idempotent column migrations
    const SAFE_SQL_IDENT_RE = /^[a-z_][a-z0-9_]*$/;
    const addColumnIfMissing = (table: string, col: string, defSql: string) => {
      if (!SAFE_SQL_IDENT_RE.test(table) || !SAFE_SQL_IDENT_RE.test(col)) {
        throw new Error(`Invalid SQLite identifier: ${table}.${col}`);
      }
      const cols = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
      }
    };
    addColumnIfMissing("outbox_messages", "next_retry_at", "TEXT");
    addColumnIfMissing("workflow_runs", "requester_user_id", "TEXT");
    addColumnIfMissing("workflow_runs", "requester_union_id", "TEXT");
    addColumnIfMissing("workflow_runs", "requester_open_id", "TEXT");
    addColumnIfMissing("workflow_runs", "rework_count", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing("inbox_events", "sender_union_id", "TEXT");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_workflow_runs_requester ON workflow_runs(requester_user_id, created_at DESC);",
    );

    // Deduplicate and normalize NULL root_message_id in channel_bindings so UNIQUE constraint holds
    this.db.exec(`
      DELETE FROM channel_bindings
      WHERE root_message_id IS NULL
        AND rowid NOT IN (
          SELECT MIN(rowid) FROM channel_bindings
          WHERE root_message_id IS NULL
          GROUP BY binding_type, chat_id
        );
      UPDATE OR IGNORE channel_bindings SET root_message_id = '' WHERE root_message_id IS NULL;
    `);
  }

  listTableNames(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  // ---- Run ID generation (SA-YYYYMMDD-NNN) ----
  nextRunId(now = new Date()): string {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    const prefix = `SA-${y}${m}${d}-`;
    const row = this.db
      .prepare("SELECT run_id FROM workflow_runs WHERE run_id LIKE ? ORDER BY run_id DESC LIMIT 1")
      .get(`${prefix}%`) as { run_id: string } | undefined;
    const lastSeq = row ? Number(row.run_id.slice(prefix.length)) || 0 : 0;
    return `${prefix}${String(lastSeq + 1).padStart(3, "0")}`;
  }

  // ---- workflow_runs ----
  createWorkflowRun(
    run: Omit<WorkflowRunRow, "created_at" | "updated_at">,
    audit?: Partial<TransitionAuditContext>,
  ): WorkflowRunRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workflow_runs (
          run_id, project_name, kind, status, phase, prompt, intent_contract, workspace_dir,
          repo_url, repo_dir, branch_name, preview_url, preview_port,
          research_doc_url, spec_doc_url, acceptance_doc_url,
          thread_a_chat_id, thread_a_root_msg_id, worker_chat_id,
          current_round, spec_sha256, open_questions_json, metadata_json,
          requester_user_id, requester_union_id, requester_open_id, rework_count,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?
        )`,
      )
      .run(
        run.run_id,
        run.project_name,
        run.kind,
        run.status,
        run.phase,
        run.prompt,
        run.intent_contract,
        run.workspace_dir,
        run.repo_url,
        run.repo_dir,
        run.branch_name,
        run.preview_url,
        run.preview_port,
        run.research_doc_url,
        run.spec_doc_url,
        run.acceptance_doc_url,
        run.thread_a_chat_id,
        run.thread_a_root_msg_id,
        run.worker_chat_id,
        run.current_round,
        run.spec_sha256,
        run.open_questions_json,
        run.metadata_json,
        run.requester_user_id ?? null,
        run.requester_union_id ?? null,
        run.requester_open_id ?? null,
        run.rework_count ?? 0,
        now,
        now,
      );
    this.recordStatusTransition({
      run_id: run.run_id,
      from_status: null,
      to_status: run.status,
      from_phase: null,
      to_phase: run.phase,
      trigger_source: audit?.triggerSource ?? "create",
      actor: audit?.actor ?? "system",
      reason: audit?.reason ?? `创建任务 (${run.kind})`,
      metadata_json: audit?.metadata ? JSON.stringify(audit.metadata) : null,
    });
    const created = this.getWorkflowRun(run.run_id);
    if (!created) throw new Error(`Failed to reload workflow_run ${run.run_id}`);
    return created;
  }

  getWorkflowRun(runId: string): WorkflowRunRow | undefined {
    return this.db
      .prepare("SELECT * FROM workflow_runs WHERE run_id = ?")
      .get(runId) as WorkflowRunRow | undefined;
  }

  listWorkflowRuns(filters?: {
    date?: string;
    days?: number;
    q?: string;
    status?: string;
    requesterUserId?: string;
  }): WorkflowRunRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters?.requesterUserId) {
      clauses.push("requester_user_id = ?");
      params.push(filters.requesterUserId);
    }
    if (filters?.date) {
      clauses.push("date(created_at, 'localtime') = ?");
      params.push(filters.date);
    } else if (filters?.days && Number.isFinite(filters.days) && filters.days > 0) {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - Math.max(0, Math.floor(filters.days) - 1));
      clauses.push("created_at >= ?");
      params.push(start.toISOString());
    }
    if (filters?.status) {
      const groupMap: Record<string, string[]> = {
        "待验收": ["调研待验收", "研发待验收"],
        "进行中": ["等待澄清", "调研中", "研发中"],
        "已交付": ["调研成功", "研发成功"],
        "异常": ["调研失败", "研发失败"],
        "已归档": ["调研成功", "研发成功", "调研失败", "研发失败"],
      };
      const grouped = groupMap[filters.status];
      if (grouped) {
        clauses.push(`status IN (${grouped.map(() => "?").join(", ")})`);
        params.push(...grouped);
      } else {
        clauses.push("status = ?");
        params.push(filters.status);
      }
    }
    if (filters?.q) {
      clauses.push("(run_id LIKE ? OR project_name LIKE ? OR prompt LIKE ?)");
      const like = `%${filters.q}%`;
      params.push(like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return queryAll<WorkflowRunRow>(
      this.db,
      `SELECT * FROM workflow_runs ${where} ORDER BY created_at DESC`,
      ...params,
    );
  }

  private static readonly UPDATABLE_WORKFLOW_COLUMNS = new Set<string>([
    "project_name",
    "kind",
    "status",
    "phase",
    "prompt",
    "intent_contract",
    "workspace_dir",
    "repo_url",
    "repo_dir",
    "branch_name",
    "preview_url",
    "preview_port",
    "research_doc_url",
    "spec_doc_url",
    "acceptance_doc_url",
    "thread_a_chat_id",
    "thread_a_root_msg_id",
    "worker_chat_id",
    "current_round",
    "spec_sha256",
    "open_questions_json",
    "metadata_json",
    "requester_user_id",
    "requester_union_id",
    "requester_open_id",
    "rework_count",
    "updated_at",
  ]);

  updateWorkflowRun(
    runId: string,
    patch: Partial<Omit<WorkflowRunRow, "run_id" | "created_at">>,
    audit?: Partial<TransitionAuditContext>,
  ): WorkflowRunRow | undefined {
    const keys = (Object.keys(patch) as Array<keyof typeof patch>).filter((k) =>
      SqliteStore.UPDATABLE_WORKFLOW_COLUMNS.has(String(k)),
    );
    if (keys.length === 0) return this.getWorkflowRun(runId);

    return this.transaction(() => {
      const before = this.getWorkflowRun(runId);
      if (!before) return undefined;

      const sets = keys.map((k) => `${k} = ?`);
      const values: Array<string | number | null> = keys.map((k) => {
        const v = patch[k];
        return v === undefined ? null : v;
      });
      sets.push("updated_at = ?");
      values.push(new Date().toISOString());
      values.push(runId);
      this.db
        .prepare(`UPDATE workflow_runs SET ${sets.join(", ")} WHERE run_id = ?`)
        .run(...values);

      const nextStatus = patch.status ?? before.status;
      const nextPhase = patch.phase ?? before.phase;
      if (nextStatus !== before.status || nextPhase !== before.phase) {
        this.recordStatusTransition({
          run_id: runId,
          from_status: before.status,
          to_status: nextStatus,
          from_phase: before.phase,
          to_phase: nextPhase,
          trigger_source: audit?.triggerSource ?? "workflow",
          actor: audit?.actor ?? "system",
          reason: audit?.reason ?? null,
          metadata_json: audit?.metadata ? JSON.stringify(audit.metadata) : null,
        });
      }

      return this.getWorkflowRun(runId);
    });
  }

  recordStatusTransition(
    t: Omit<WorkflowStatusTransitionRow, "id" | "created_at">,
  ): string {
    const id = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workflow_status_transitions (
          id, run_id, from_status, to_status, from_phase, to_phase,
          trigger_source, actor, reason, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        t.run_id,
        t.from_status,
        t.to_status,
        t.from_phase,
        t.to_phase,
        t.trigger_source,
        t.actor,
        t.reason,
        t.metadata_json,
        now,
      );
    return id;
  }

  listStatusTransitions(runId?: string, limit = 100): WorkflowStatusTransitionRow[] {
    if (runId) {
      return queryAll<WorkflowStatusTransitionRow>(
        this.db,
        "SELECT * FROM workflow_status_transitions WHERE run_id = ? ORDER BY created_at ASC LIMIT ?",
        runId,
        limit,
      );
    }
    return queryAll<WorkflowStatusTransitionRow>(
      this.db,
      "SELECT * FROM workflow_status_transitions ORDER BY created_at DESC LIMIT ?",
      limit,
    );
  }

  /**
   * Atomic stage transition + audit trace + outbox message enqueue in one SQLite transaction.
   */
  transitionStageWithOutbox(
    runId: string,
    patch: Partial<Omit<WorkflowRunRow, "run_id" | "created_at">>,
    outbox: Omit<OutboxMessageRow, "status" | "attempts" | "last_error" | "created_at" | "sent_at">,
    audit?: Partial<TransitionAuditContext>,
  ): { run: WorkflowRunRow; outboxId: string } {
    return this.transaction(() => {
      const run = this.updateWorkflowRun(runId, patch, audit);
      if (!run) throw new Error(`Workflow run not found: ${runId}`);
      const outboxId = this.enqueueOutbox(outbox);
      return { run, outboxId };
    });
  }

  // ---- inbox_events ----
  recordInboxEvent(
    evt: Omit<InboxEventRow, "status" | "created_at">,
  ): { inserted: boolean; row: InboxEventRow } {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox_events (
          event_id, source, bot_role, chat_id, message_id, root_id, parent_id,
          sender_open_id, sender_union_id, text_content, raw_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)`,
      )
      .run(
        evt.event_id,
        evt.source,
        evt.bot_role,
        evt.chat_id,
        evt.message_id,
        evt.root_id,
        evt.parent_id,
        evt.sender_open_id,
        evt.sender_union_id ?? null,
        evt.text_content,
        evt.raw_json,
        now,
      );
    const row = queryGet<InboxEventRow>(
      this.db,
      "SELECT * FROM inbox_events WHERE event_id = ?",
      evt.event_id,
    );
    if (!row) throw new Error(`Failed to reload inbox_event ${evt.event_id}`);
    return { inserted: Number(res.changes) > 0, row };
  }

  updateInboxStatus(eventId: string, status: InboxEventRow["status"]): void {
    this.db
      .prepare("UPDATE inbox_events SET status = ? WHERE event_id = ?")
      .run(status, eventId);
  }

  getThreadInboxHistory(chatId: string, rootMessageId: string): InboxEventRow[] {
    return queryAll<InboxEventRow>(
      this.db,
      `SELECT * FROM inbox_events
       WHERE chat_id = ? AND (message_id = ? OR root_id = ?)
       ORDER BY created_at ASC`,
      chatId,
      rootMessageId,
      rootMessageId,
    );
  }

  // ---- outbox_messages ----
  enqueueOutbox(
    msg: Omit<
      OutboxMessageRow,
      "status" | "attempts" | "last_error" | "created_at" | "sent_at"
    >,
  ): string {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox_messages (
          id, idempotency_key, run_id, bot_role, target_type, target_id,
          payload_json, priority, depends_on_id, status, attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(
        msg.id,
        msg.idempotency_key,
        msg.run_id,
        msg.bot_role,
        msg.target_type,
        msg.target_id,
        msg.payload_json,
        msg.priority,
        msg.depends_on_id,
        now,
      );
    if (Number(res.changes) === 0) {
      const existing = this.db
        .prepare("SELECT id FROM outbox_messages WHERE idempotency_key = ?")
        .get(msg.idempotency_key) as { id: string } | undefined;
      return existing?.id ?? msg.id;
    }
    return msg.id;
  }

  listReadyOutbox(limit = 20): OutboxMessageRow[] {
    const nowIso = new Date().toISOString();
    return queryAll<OutboxMessageRow>(
      this.db,
      `SELECT o.* FROM outbox_messages o
       WHERE o.status = 'pending'
         AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?)
         AND (
           o.depends_on_id IS NULL
           OR EXISTS (
             SELECT 1 FROM outbox_messages dep
             WHERE dep.id = o.depends_on_id AND dep.status = 'sent'
           )
         )
       ORDER BY o.priority ASC, o.created_at ASC
       LIMIT ?`,
      nowIso,
      limit,
    );
  }

  listOutbox(limit = 100): OutboxMessageRow[] {
    return queryAll<OutboxMessageRow>(
      this.db,
      "SELECT * FROM outbox_messages ORDER BY created_at DESC LIMIT ?",
      limit,
    );
  }

  markOutboxSent(id: string): void {
    this.db
      .prepare(
        "UPDATE outbox_messages SET status = 'sent', sent_at = ?, next_retry_at = NULL, attempts = attempts + 1 WHERE id = ?",
      )
      .run(new Date().toISOString(), id);
  }

  markOutboxRetry(id: string, error: string, maxAttempts = 5): void {
    const BACKOFF_SECONDS = [5, 15, 60, 300] as const;
    this.transaction(() => {
      const row = this.db
        .prepare("SELECT attempts FROM outbox_messages WHERE id = ?")
        .get(id) as { attempts: number } | undefined;
      const nextAttempts = (row?.attempts ?? 0) + 1;
      const isFailed = nextAttempts >= maxAttempts;
      const nextStatus = isFailed ? "failed" : "pending";
      const delaySec =
        BACKOFF_SECONDS[Math.min(nextAttempts - 1, BACKOFF_SECONDS.length - 1)] ?? 300;
      const nextRetryAt = isFailed
        ? null
        : new Date(Date.now() + delaySec * 1000).toISOString();

      this.db
        .prepare(
          "UPDATE outbox_messages SET status = ?, attempts = ?, last_error = ?, next_retry_at = ? WHERE id = ?",
        )
        .run(nextStatus, nextAttempts, error.slice(0, 1000), nextRetryAt, id);

      if (isFailed) {
        // Cascade-fail dependent pending messages so they never deadlock forever
        this.cascadeFailDependentOutbox(id, `Upstream dependency ${id} failed`);
      }
    });
  }

  private cascadeFailDependentOutbox(failedId: string, reason: string): void {
    const queue = [failedId];
    while (queue.length > 0) {
      const parentId = queue.shift();
      if (parentId === undefined) continue;
      const children = this.db
        .prepare(
          "SELECT id FROM outbox_messages WHERE depends_on_id = ? AND status = 'pending'",
        )
        .all(parentId) as Array<{ id: string }>;
      for (const child of children) {
        this.db
          .prepare(
            "UPDATE outbox_messages SET status = 'failed', last_error = ?, next_retry_at = NULL WHERE id = ?",
          )
          .run(reason.slice(0, 1000), child.id);
        queue.push(child.id);
      }
    }
  }

  // ---- channel_bindings ----
  bindChannel(binding: Omit<ChannelBindingRow, "created_at">): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_bindings (id, run_id, binding_type, chat_id, root_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        binding.id,
        binding.run_id,
        binding.binding_type,
        binding.chat_id,
        binding.root_message_id ?? "",
        new Date().toISOString(),
      );
  }

  findRunByChannel(chatId: string, rootMessageId?: string | null): WorkflowRunRow | undefined {
    if (rootMessageId) {
      const b = this.db
        .prepare(
          `SELECT run_id FROM channel_bindings
           WHERE chat_id = ? AND root_message_id = ? LIMIT 1`,
        )
        .get(chatId, rootMessageId) as { run_id: string } | undefined;
      if (b) return this.getWorkflowRun(b.run_id);
    }
    const g = this.db
      .prepare(
        `SELECT run_id FROM channel_bindings
         WHERE binding_type = 'worker_group' AND chat_id = ? LIMIT 1`,
      )
      .get(chatId) as { run_id: string } | undefined;
    return g ? this.getWorkflowRun(g.run_id) : undefined;
  }

  // ---- document_bindings ----
  upsertDocumentBinding(
    doc: Omit<DocumentBindingRow, "last_comment_poll_at" | "created_at" | "updated_at">,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO document_bindings (file_token, run_id, doc_type, author_role, title, url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(file_token) DO UPDATE SET
           title = excluded.title,
           url = excluded.url,
           updated_at = excluded.updated_at`,
      )
      .run(
        doc.file_token,
        doc.run_id,
        doc.doc_type,
        doc.author_role,
        doc.title,
        doc.url,
        now,
        now,
      );
  }

  getDocumentBinding(fileToken: string): DocumentBindingRow | undefined {
    return this.db
      .prepare("SELECT * FROM document_bindings WHERE file_token = ?")
      .get(fileToken) as DocumentBindingRow | undefined;
  }

  findDocumentBindingByRunAndType(
    runId: string,
    docType: DocumentBindingRow["doc_type"],
  ): DocumentBindingRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM document_bindings WHERE run_id = ? AND doc_type = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(runId, docType) as DocumentBindingRow | undefined;
  }

  listDocumentBindingsForRun(runId: string): DocumentBindingRow[] {
    return queryAll<DocumentBindingRow>(
      this.db,
      "SELECT * FROM document_bindings WHERE run_id = ? ORDER BY updated_at DESC",
      runId,
    );
  }

  findLatestDocumentBindingForActor(params: {
    actorUserId?: string | null;
    actorOpenId?: string | null;
    isAdmin?: boolean;
    docType?: DocumentBindingRow["doc_type"];
  }): { binding: DocumentBindingRow; run: WorkflowRunRow } | undefined {
    const where: string[] = [];
    const args: string[] = [];
    if (params.docType) {
      where.push("d.doc_type = ?");
      args.push(params.docType);
    }
    if (!params.isAdmin) {
      const ownerClauses: string[] = [];
      if (params.actorUserId) {
        ownerClauses.push("w.requester_user_id = ?");
        args.push(params.actorUserId);
      }
      if (params.actorOpenId) {
        ownerClauses.push("w.requester_open_id = ?");
        args.push(params.actorOpenId);
      }
      if (ownerClauses.length === 0) return undefined;
      where.push(`(${ownerClauses.join(" OR ")})`);
    }
    const sql =
      `SELECT d.* FROM document_bindings d
       INNER JOIN workflow_runs w ON w.run_id = d.run_id` +
      (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY d.updated_at DESC, w.updated_at DESC LIMIT 1";
    const binding = this.db.prepare(sql).get(...args) as DocumentBindingRow | undefined;
    if (!binding) return undefined;
    const run = this.getWorkflowRun(binding.run_id);
    if (!run) return undefined;
    return { binding, run };
  }

  listDocumentBindings(): DocumentBindingRow[] {
    return queryAll<DocumentBindingRow>(
      this.db,
      "SELECT * FROM document_bindings ORDER BY updated_at DESC",
    );
  }

  /**
   * Lists document bindings belonging to non-terminal runs or runs updated within recentDays.
   * Prevents comment polling from growing linearly with historical archived documents.
   */
  listActiveDocumentBindings(recentDays = 14): DocumentBindingRow[] {
    const cutoffIso = new Date(
      Date.now() - Math.max(1, recentDays) * 24 * 60 * 60 * 1000,
    ).toISOString();
    return queryAll<DocumentBindingRow>(
      this.db,
      `SELECT d.* FROM document_bindings d
       LEFT JOIN workflow_runs w ON w.run_id = d.run_id
       WHERE w.run_id IS NULL
          OR w.status NOT IN ('调研成功', '研发成功', '调研失败', '研发失败')
          OR w.updated_at >= ?
          OR d.updated_at >= ?
       ORDER BY d.updated_at DESC`,
      cutoffIso,
      cutoffIso,
    );
  }

  touchDocumentPollTime(fileToken: string): void {
    this.db
      .prepare("UPDATE document_bindings SET last_comment_poll_at = ? WHERE file_token = ?")
      .run(new Date().toISOString(), fileToken);
  }

  // ---- comment_handled ----
  isCommentHandled(fileToken: string, commentId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM comment_handled WHERE file_token = ? AND comment_id = ?")
      .get(fileToken, commentId);
    return Boolean(row);
  }

  markCommentHandled(
    fileToken: string,
    commentId: string,
    action: string,
    replyId?: string,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO comment_handled (file_token, comment_id, reply_id, action, handled_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(fileToken, commentId, replyId ?? null, action, new Date().toISOString());
  }

  // ---- comment_edit_tasks ----
  enqueueCommentEditTask(
    task: Omit<CommentEditTaskRow, "status" | "result_summary" | "created_at" | "updated_at">,
  ): { inserted: boolean; id: string } {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO comment_edit_tasks (
          id, file_token, run_id, author_role, comment_id, comment_text,
          requester_open_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      )
      .run(
        task.id,
        task.file_token,
        task.run_id,
        task.author_role,
        task.comment_id,
        task.comment_text,
        task.requester_open_id,
        now,
        now,
      );
    return { inserted: Number(res.changes) > 0, id: task.id };
  }

  listQueuedCommentEdits(fileToken?: string): CommentEditTaskRow[] {
    if (fileToken) {
      return queryAll<CommentEditTaskRow>(
        this.db,
        "SELECT * FROM comment_edit_tasks WHERE file_token = ? AND status IN ('queued','running') ORDER BY created_at ASC",
        fileToken,
      );
    }
    return queryAll<CommentEditTaskRow>(
      this.db,
      "SELECT * FROM comment_edit_tasks WHERE status IN ('queued','running') ORDER BY created_at ASC",
    );
  }

  listAllCommentEdits(limit = 100): CommentEditTaskRow[] {
    return queryAll<CommentEditTaskRow>(
      this.db,
      "SELECT * FROM comment_edit_tasks ORDER BY created_at DESC LIMIT ?",
      limit,
    );
  }

  resetRunningCommentEditsToQueued(): number {
    const res = this.db
      .prepare(
        "UPDATE comment_edit_tasks SET status = 'queued', updated_at = ? WHERE status = 'running'",
      )
      .run(new Date().toISOString());
    return Number(res.changes);
  }

  updateCommentEditTask(
    id: string,
    status: CommentEditTaskRow["status"],
    resultSummary?: string,
  ): void {
    this.db
      .prepare(
        "UPDATE comment_edit_tasks SET status = ?, result_summary = COALESCE(?, result_summary), updated_at = ? WHERE id = ?",
      )
      .run(status, resultSummary ?? null, new Date().toISOString(), id);
  }

  // ---- arbitrations ----
  createArbitration(
    arb: Omit<ArbitrationRow, "status" | "decision" | "decided_by" | "created_at" | "resolved_at">,
  ): ArbitrationRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO arbitrations (id, run_id, phase, round, summary, options_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(arb.id, arb.run_id, arb.phase, arb.round, arb.summary, arb.options_json, now);
    const created = this.getArbitration(arb.id);
    if (!created) throw new Error(`Failed to reload arbitration ${arb.id}`);
    return created;
  }

  getArbitration(id: string): ArbitrationRow | undefined {
    return this.db
      .prepare("SELECT * FROM arbitrations WHERE id = ?")
      .get(id) as ArbitrationRow | undefined;
  }

  listArbitrations(status?: ArbitrationRow["status"]): ArbitrationRow[] {
    if (status) {
      return queryAll<ArbitrationRow>(
        this.db,
        "SELECT * FROM arbitrations WHERE status = ? ORDER BY created_at DESC",
        status,
      );
    }
    return queryAll<ArbitrationRow>(
      this.db,
      "SELECT * FROM arbitrations ORDER BY created_at DESC",
    );
  }

  findPendingArbitrationForRun(runId: string): ArbitrationRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM arbitrations WHERE run_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      )
      .get(runId) as ArbitrationRow | undefined;
  }

  resolveArbitration(id: string, decision: string, decidedBy: string): ArbitrationRow | undefined {
    this.db
      .prepare(
        "UPDATE arbitrations SET status = 'resolved', decision = ?, decided_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(decision, decidedBy, new Date().toISOString(), id);
    return this.getArbitration(id);
  }

  /**
   * Computes a lightweight, cross-process fingerprint of Dashboard-visible state
   * (workflow runs, status transitions, and arbitrations) for real-time SSE change detection.
   */
  /**
   * Ultra-cheap (~15us) version key combining PRAGMA data_version (cross-process commits)
   * and total_changes() (same-connection writes). Zero staleness window.
   */
  getVersionKey(): string {
    if (!this.stmtDataVersion) {
      this.stmtDataVersion = this.db.prepare("PRAGMA data_version");
    }
    if (!this.stmtTotalChanges) {
      this.stmtTotalChanges = this.db.prepare("SELECT total_changes() AS tc");
    }
    const dv = (this.stmtDataVersion.get() as { data_version?: number } | undefined)?.data_version ?? 0;
    const tc = (this.stmtTotalChanges.get() as { tc?: number } | undefined)?.tc ?? 0;
    return `${dv}:${tc}`;
  }

  getDashboardStateFingerprint(): string {
    if (!this.stmtDashboardFp) {
      this.stmtDashboardFp = this.db.prepare(
        `SELECT
          (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM workflow_runs) AS runs_fp,
          (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at), '') FROM workflow_status_transitions) AS trans_fp,
          (SELECT COUNT(*) || ':' || COALESCE(MAX(resolved_at), '') || ':' || COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END), 0) FROM arbitrations) AS arb_fp,
          (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM users) AS users_fp`,
      );
    }
    const row = this.stmtDashboardFp.get() as
      | { runs_fp?: string; trans_fp?: string; arb_fp?: string; users_fp?: string }
      | undefined;
    return `${row?.runs_fp ?? "0:"}|${row?.trans_fp ?? "0:"}|${row?.arb_fp ?? "0::0"}|${row?.users_fp ?? "0:"}`;
  }

  // ---- pending_dev_setups ----
  upsertPendingDevSetup(
    setup: Omit<PendingDevSetupRow, "status" | "created_at" | "updated_at">,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_dev_setups (run_id, chat_id, root_message_id, reason, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'waiting', ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           reason = excluded.reason,
           status = 'waiting',
           updated_at = excluded.updated_at`,
      )
      .run(setup.run_id, setup.chat_id, setup.root_message_id, setup.reason, now, now);
  }

  getPendingDevSetup(runId: string): PendingDevSetupRow | undefined {
    return this.db
      .prepare("SELECT * FROM pending_dev_setups WHERE run_id = ? AND status = 'waiting'")
      .get(runId) as PendingDevSetupRow | undefined;
  }

  resolvePendingDevSetup(runId: string, status: "resolved" | "cancelled" = "resolved"): void {
    this.db
      .prepare("UPDATE pending_dev_setups SET status = ?, updated_at = ? WHERE run_id = ?")
      .run(status, new Date().toISOString(), runId);
  }

  // ---- project_stage_reviews ----
  recordStageReview(review: Omit<ProjectStageReviewRow, "created_at">): void {
    this.db
      .prepare(
        `INSERT INTO project_stage_reviews (id, run_id, stage, decision, feedback, decided_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        review.id,
        review.run_id,
        review.stage,
        review.decision,
        review.feedback,
        review.decided_by,
        new Date().toISOString(),
      );
  }

  listStageReviews(runId: string): ProjectStageReviewRow[] {
    return queryAll<ProjectStageReviewRow>(
      this.db,
      "SELECT * FROM project_stage_reviews WHERE run_id = ? ORDER BY created_at DESC",
      runId,
    );
  }

  // ---- pending_clarifications ----
  upsertPendingClarification(
    item: Omit<PendingClarificationRow, "answers_json" | "status" | "created_at" | "updated_at">,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_clarifications (
          id, run_id, chat_id, root_message_id, round, questions_json, defaults_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          round = excluded.round,
          questions_json = excluded.questions_json,
          defaults_json = excluded.defaults_json,
          status = 'waiting',
          updated_at = excluded.updated_at`,
      )
      .run(
        item.id,
        item.run_id,
        item.chat_id,
        item.root_message_id,
        item.round,
        item.questions_json,
        item.defaults_json,
        now,
        now,
      );
  }

  getWaitingClarificationForRun(runId: string): PendingClarificationRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM pending_clarifications WHERE run_id = ? AND status = 'waiting' ORDER BY created_at DESC LIMIT 1",
      )
      .get(runId) as PendingClarificationRow | undefined;
  }

  resolvePendingClarification(
    id: string,
    status: "resolved" | "skipped" | "cancelled",
    answersJson?: string,
  ): void {
    this.db
      .prepare(
        "UPDATE pending_clarifications SET status = ?, answers_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(status, answersJson ?? null, new Date().toISOString(), id);
  }

  // ---- service_runtime_state (Worker -> Web telemetry via SQLite) ----
  upsertRuntimeState(row: Omit<ServiceRuntimeStateRow, "updated_at">): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO service_runtime_state (service_name, pid, status, started_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(service_name) DO UPDATE SET
           pid = excluded.pid,
           status = excluded.status,
           started_at = excluded.started_at,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(
        row.service_name,
        row.pid,
        row.status,
        row.started_at,
        now,
        row.payload_json,
      );
  }

  getRuntimeState(serviceName: string): ServiceRuntimeStateRow | undefined {
    return this.db
      .prepare("SELECT * FROM service_runtime_state WHERE service_name = ?")
      .get(serviceName) as ServiceRuntimeStateRow | undefined;
  }

  // ---- control_commands (Web -> Worker command bus via SQLite) ----
  enqueueControlCommand(cmd: {
    id: string;
    command_type: ControlCommandType;
    target_id?: string | null;
    payload_json: string;
  }): ControlCommandRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO control_commands (
          id, command_type, target_id, payload_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        cmd.id,
        cmd.command_type,
        cmd.target_id ?? null,
        cmd.payload_json,
        now,
        now,
      );
    const created = this.getControlCommand(cmd.id);
    if (!created) throw new Error(`Failed to reload control_command ${cmd.id}`);
    return created;
  }

  getControlCommand(id: string): ControlCommandRow | undefined {
    return this.db
      .prepare("SELECT * FROM control_commands WHERE id = ?")
      .get(id) as ControlCommandRow | undefined;
  }

  claimPendingControlCommands(limit = 20): ControlCommandRow[] {
    return this.transaction(() => {
      const rows = queryAll<ControlCommandRow>(
        this.db,
        `SELECT * FROM control_commands
         WHERE status = 'pending'
         ORDER BY created_at ASC
         LIMIT ?`,
        limit,
      );
      const now = new Date().toISOString();
      const upd = this.db.prepare(
        "UPDATE control_commands SET status = 'processing', updated_at = ? WHERE id = ?",
      );
      for (const r of rows) {
        upd.run(now, r.id);
        r.status = "processing";
        r.updated_at = now;
      }
      return rows;
    });
  }

  completeControlCommand(id: string, resultJson: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE control_commands
         SET status = 'done', result_json = ?, error_text = NULL, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(resultJson, now, now, id);
  }

  failControlCommand(id: string, errorText: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE control_commands
         SET status = 'failed', error_text = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(errorText.slice(0, 2000), now, now, id);
  }

  resetStaleProcessingCommands(): number {
    const res = this.db
      .prepare(
        "UPDATE control_commands SET status = 'pending', updated_at = ? WHERE status = 'processing'",
      )
      .run(new Date().toISOString());
    return Number(res.changes);
  }

  // ---- Users & Quota Usage Ledger ----
  upsertUser(user: {
    id: string;
    union_id: string;
    open_id?: string | null;
    display_name: string;
    avatar_url?: string | null;
    role: "owner" | "developer" | "member";
    status?: "active" | "disabled";
    is_external?: boolean;
    quota_json?: string | null;
  }): UserRow {
    const now = new Date().toISOString();
    const existing = this.getUserById(user.id) ?? this.getUserByFeishuIdentity(user.open_id, user.union_id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE users
           SET union_id = ?, open_id = COALESCE(?, open_id), display_name = ?,
               avatar_url = COALESCE(?, avatar_url), role = ?, status = ?,
               is_external = ?, quota_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          user.union_id,
          user.open_id ?? null,
          user.display_name,
          user.avatar_url ?? null,
          user.role,
          user.status ?? "active",
          user.is_external ? 1 : 0,
          user.quota_json ?? null,
          now,
          existing.id,
        );
      const updated = this.getUserById(existing.id);
      if (!updated) throw new Error(`Failed to reload user ${existing.id}`);
      return updated;
    }

    this.db
      .prepare(
        `INSERT INTO users (
          id, union_id, open_id, display_name, avatar_url, role, status,
          is_external, quota_json, profile_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        user.id,
        user.union_id,
        user.open_id ?? null,
        user.display_name,
        user.avatar_url ?? null,
        user.role,
        user.status ?? "active",
        user.is_external ? 1 : 0,
        user.quota_json ?? null,
        now,
        now,
      );
    const created = this.getUserById(user.id);
    if (!created) throw new Error(`Failed to reload user ${user.id}`);
    return created;
  }

  getUserById(id: string): UserRow | undefined {
    return this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(id) as UserRow | undefined;
  }

  getUserByFeishuIdentity(
    openId?: string | null,
    unionId?: string | null,
  ): UserRow | undefined {
    if (unionId?.trim()) {
      const byUnion = this.db
        .prepare("SELECT * FROM users WHERE union_id = ?")
        .get(unionId.trim()) as UserRow | undefined;
      if (byUnion) return byUnion;
    }
    if (openId?.trim()) {
      const byOpen = this.db
        .prepare("SELECT * FROM users WHERE open_id = ?")
        .get(openId.trim()) as UserRow | undefined;
      if (byOpen) return byOpen;
    }
    return undefined;
  }

  listUsers(): UserRow[] {
    return queryAll<UserRow>(
      this.db,
      "SELECT * FROM users ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'developer' THEN 1 ELSE 2 END, created_at ASC",
    );
  }

  updateUserProfile(
    userId: string,
    profile: { display_name?: string; avatar_url?: string | null; open_id?: string | null },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE users
         SET display_name = COALESCE(?, display_name),
             avatar_url = COALESCE(?, avatar_url),
             open_id = COALESCE(?, open_id),
             profile_synced_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        profile.display_name ?? null,
        profile.avatar_url ?? null,
        profile.open_id ?? null,
        now,
        now,
        userId,
      );
  }

  backfillLegacyRunRequester(owner: {
    id: string;
    union_id: string;
    open_id?: string | null;
  }): number {
    const res = this.db
      .prepare(
        `UPDATE workflow_runs
         SET requester_user_id = ?, requester_union_id = ?, requester_open_id = ?
         WHERE requester_user_id IS NULL OR requester_user_id = ''`,
      )
      .run(owner.id, owner.union_id, owner.open_id ?? null);
    return Number(res.changes);
  }

  incrementRunReworkCount(runId: string): number {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE workflow_runs SET rework_count = COALESCE(rework_count, 0) + 1, updated_at = ? WHERE run_id = ?",
      )
      .run(now, runId);
    const row = this.db
      .prepare("SELECT rework_count FROM workflow_runs WHERE run_id = ?")
      .get(runId) as { rework_count?: number } | undefined;
    return Number(row?.rework_count ?? 0);
  }

  countUserRunsSince(userId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as cnt FROM workflow_runs WHERE requester_user_id = ? AND created_at >= ?",
      )
      .get(userId, sinceIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countUserActiveRuns(userId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as cnt FROM workflow_runs WHERE requester_user_id = ? AND status IN ('等待澄清', '调研中', '研发中')",
      )
      .get(userId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  recordUserTokenUsage(entry: {
    user_id: string;
    run_id?: string | null;
    agent_role: string;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  }): void {
    const total = Math.max(0, Math.floor(entry.total_tokens || 0));
    if (total === 0 && entry.input_tokens === 0 && entry.output_tokens === 0) return;
    const id = `ulg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_usage_ledger (
          id, user_id, run_id, agent_role, input_tokens, output_tokens, total_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.user_id,
        entry.run_id ?? null,
        entry.agent_role,
        Math.max(0, Math.floor(entry.input_tokens || 0)),
        Math.max(0, Math.floor(entry.output_tokens || 0)),
        total,
        now,
      );
  }

  sumUserTokensSince(userId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(total_tokens), 0) as total FROM user_usage_ledger WHERE user_id = ? AND created_at >= ?",
      )
      .get(userId, sinceIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  // ---- Crash Recovery Snapshot ----
  getRecoverySnapshot(): {
    interruptedRuns: WorkflowRunRow[];
    pendingArbitrations: ArbitrationRow[];
    unfinishedCommentEdits: CommentEditTaskRow[];
    readyOutbox: OutboxMessageRow[];
  } {
    // Reset any 'running' comment edits back to 'queued' on startup crash recovery
    this.db
      .prepare("UPDATE comment_edit_tasks SET status = 'queued' WHERE status = 'running'")
      .run();

    const interruptedRuns = queryAll<WorkflowRunRow>(
      this.db,
      "SELECT * FROM workflow_runs WHERE status IN ('调研中', '研发中') ORDER BY updated_at ASC",
    );
    const pendingArbitrations = this.listArbitrations("pending");
    const unfinishedCommentEdits = this.listQueuedCommentEdits();
    const readyOutbox = this.listReadyOutbox(100);

    return {
      interruptedRuns,
      pendingArbitrations,
      unfinishedCommentEdits,
      readyOutbox,
    };
  }
}
