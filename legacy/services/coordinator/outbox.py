"""outbox:持久化外发队列(可靠投递的唯一出口)。

依据:落地方案 v1.2 sa-coordinator 职责 2/3——
状态迁移与 outbox 入队同事务提交;sender 发送失败按行重试,
needs_reconcile 行在重发前必须先对账(防止重复话题/重复回投)。
"""

import json
import logging
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone

logger = logging.getLogger("coordinator")

OUTBOX_KINDS = {"dispatch", "relay", "decision", "notify", "reaction", "top_level"}
MAX_ATTEMPTS = 10
BASE_RETRY_SECONDS = 30
MAX_RETRY_SECONDS = 1800


def retry_delay_seconds(attempts: int) -> int:
    """指数退避(30s 起步,上限 30min)。"""
    return min(BASE_RETRY_SECONDS * (2 ** max(attempts, 0)), MAX_RETRY_SECONDS)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class OutboxRow:
    id: int
    taskid: str
    kind: str
    payload: dict
    status: str
    attempts: int
    next_retry_at: str | None
    sent_msg_id: str | None
    needs_reconcile: bool
    created_at: str
    updated_at: str
    last_error: str | None = None

    @classmethod
    def from_row(cls, row: sqlite3.Row) -> "OutboxRow":
        keys = row.keys()
        return cls(
            id=row["id"],
            taskid=row["taskid"],
            kind=row["kind"],
            payload=json.loads(row["payload"]),
            status=row["status"],
            attempts=row["attempts"],
            next_retry_at=row["next_retry_at"],
            sent_msg_id=row["sent_msg_id"],
            needs_reconcile=bool(row["needs_reconcile"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            last_error=row["last_error"] if "last_error" in keys else None,
        )


def enqueue(
    conn: sqlite3.Connection, *, taskid: str, kind: str, payload: dict,
    commit: bool = True,
) -> int:
    """入队一行待发消息;commit=False 时并入调用方事务。"""
    if kind not in OUTBOX_KINDS:
        raise ValueError(f"未知 outbox kind: {kind}")
    now = _now()
    cur = conn.execute(
        "INSERT INTO outbox (taskid, kind, payload, status, created_at, updated_at)"
        " VALUES (?,?,?,'pending',?,?)",
        (taskid, kind, json.dumps(payload, ensure_ascii=False), now, now),
    )
    if commit:
        conn.commit()
    return cur.lastrowid


def mark_sent(conn: sqlite3.Connection, outbox_id: int, sent_msg_id: str) -> None:
    conn.execute(
        "UPDATE outbox SET status='sent', sent_msg_id=?, needs_reconcile=0,"
        " updated_at=? WHERE id=?",
        (sent_msg_id, _now(), outbox_id),
    )
    conn.commit()


def mark_inflight(
    conn: sqlite3.Connection, outbox_id: int, *, now: str, next_retry_at: str
) -> bool:
    """发送前原子认领;崩溃留下 needs_reconcile=1,重启不得盲发。"""
    cur = conn.execute(
        "UPDATE outbox SET needs_reconcile=1, next_retry_at=?, updated_at=?"
        " WHERE id=? AND status='pending'"
        " AND (next_retry_at IS NULL OR next_retry_at<=?)",
        (next_retry_at, _now(), outbox_id, now),
    )
    conn.commit()
    return cur.rowcount == 1


def mark_failed_attempt(
    conn: sqlite3.Connection,
    outbox_id: int,
    next_retry_at: str,
    needs_reconcile: bool = False,
    error: str | None = None,
    max_attempts: int = MAX_ATTEMPTS,
) -> None:
    """记一次失败:attempts+1,排下次重试;达到上限且确定失败则转 dead 死信。"""
    row = conn.execute(
        "SELECT attempts, taskid, kind FROM outbox WHERE id=?", (outbox_id,)
    ).fetchone()
    new_attempts = (row["attempts"] + 1) if row else 1
    if not needs_reconcile and new_attempts >= max_attempts:
        conn.execute(
            "UPDATE outbox SET status='dead', attempts=?, next_retry_at=NULL,"
            " needs_reconcile=0, last_error=?, updated_at=? WHERE id=?",
            (new_attempts, (error or "")[:500] or None, _now(), outbox_id),
        )
        conn.commit()
        logger.critical(
            "outbox 行 %s(task=%s, kind=%s) 连续失败 %s 次转入 dead 死信: %s",
            outbox_id, row["taskid"] if row else "?",
            row["kind"] if row else "?", new_attempts, (error or "")[:200],
        )
        return
    conn.execute(
        "UPDATE outbox SET attempts=attempts+1, next_retry_at=?,"
        " needs_reconcile=?, last_error=?, updated_at=? WHERE id=?",
        (next_retry_at, 1 if needs_reconcile else 0,
         (error or "")[:500] or None, _now(), outbox_id),
    )
    conn.commit()


def revive_dead(conn: sqlite3.Connection, outbox_id: int) -> bool:
    """人工/运维重新激活一条 dead 死信行(重置 attempts=0,立即待发)。"""
    cur = conn.execute(
        "UPDATE outbox SET status='pending', attempts=0, next_retry_at=NULL,"
        " needs_reconcile=0, updated_at=? WHERE id=? AND status='dead'",
        (_now(), outbox_id),
    )
    conn.commit()
    return cur.rowcount == 1


def defer(conn: sqlite3.Connection, outbox_id: int, next_retry_at: str) -> None:
    """推迟一行(attempts 不变):用于无 probe 时的安全滞留。"""
    conn.execute(
        "UPDATE outbox SET next_retry_at=?, updated_at=? WHERE id=?",
        (next_retry_at, _now(), outbox_id),
    )
    conn.commit()


def pending_due(conn: sqlite3.Connection, now: str) -> list[OutboxRow]:
    """status=pending 且(无重试时间或已到点)的行,按 id 升序。"""
    rows = conn.execute(
        "SELECT * FROM outbox WHERE status='pending'"
        " AND (next_retry_at IS NULL OR next_retry_at <= ?)"
        " ORDER BY id",
        (now,),
    ).fetchall()
    return [OutboxRow.from_row(r) for r in rows]
