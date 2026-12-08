"""reconciler:启动对账、崩溃窗口恢复与卡死任务巡检。

依据:落地方案 v1.2 sa-coordinator 职责 5 与独立 Watchdog 超时口径——
running 超 4 小时未推进、report_pending 超 10 分钟未回投、
awaiting_decision 超 24 小时未拍板;received/clarifying 属前置阶段,
超过 30 分钟视为卡死(派单/澄清未推进)。Phase A 只报告不改状态,
告警外发由独立 Watchdog/systemd 承担;例外:dispatch 行已发出但
CAS 未落(发送后崩溃窗口)用已存 sent_msg_id 幂等补迁移。
"""

import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from .coordinator import Coordinator
from .registry import cas_update, get_task, list_non_terminal
from . import outbox

_THRESHOLDS = {
    "received": timedelta(minutes=30),
    "clarifying": timedelta(minutes=30),
    "awaiting_go": timedelta(hours=24),
    "running": timedelta(hours=4),
    "report_pending": timedelta(minutes=10),
    "awaiting_decision": timedelta(hours=24),
    "awaiting_user_review": timedelta(days=7),
}


@dataclass
class ReconcileReport:
    non_terminal: int
    resent: int
    stuck: list  # [{taskid, status, reason}]


def _parse_iso(s: str) -> datetime:
    dt = datetime.fromisoformat(s)
    return dt.replace(tzinfo=dt.tzinfo or timezone.utc)  # naive 视为 UTC


def _backfill_sent_dispatches(conn) -> int:
    """崩溃窗口恢复:dispatch 行已 sent 但 topic_root_msg_id 未落 → 幂等补写。

    覆盖旧流(status='received')与新确认流(confirm_task 先置 status='running'),
    绝不重发种子消息。
    """
    fixed = 0
    rows = conn.execute(
        "SELECT o.taskid, o.sent_msg_id, o.payload FROM outbox o"
        " JOIN tasks t ON t.taskid = o.taskid"
        " WHERE o.kind='dispatch' AND o.status='sent'"
        " AND t.status IN ('received', 'running') AND t.topic_root_msg_id IS NULL"
    ).fetchall()
    for row in rows:
        payload = json.loads(row["payload"])
        task = get_task(conn, row["taskid"])
        if task is None:
            continue
        fields = {"topic_root_msg_id": row["sent_msg_id"],
                  "group_chat_id": payload.get("chat_id")}
        if payload.get("active_role"):
            fields["active_role"] = payload["active_role"]
        try:
            if task.status == "received":
                cas_update(conn, task.taskid, task.version,
                           status="running", **fields)
            else:
                cas_update(conn, task.taskid, task.version, **fields)
            fixed += 1
        except Exception:  # noqa: BLE001 — 状态已被并发推进等,以现状为准
            continue
    return fixed


def _backfill_sent_relays(conn) -> int:
    """relay 已发出但 report_pending CAS 未落时,按最新 relay 幂等补迁移。"""
    fixed = 0
    rows = conn.execute(
        "SELECT o.taskid, o.payload FROM outbox o"
        " JOIN tasks t ON t.taskid=o.taskid"
        " WHERE o.kind='relay' AND o.status='sent' AND t.status='report_pending'"
        " AND o.id=(SELECT MAX(o2.id) FROM outbox o2"
        "           WHERE o2.taskid=o.taskid AND o2.kind='relay')"
    ).fetchall()
    for row in rows:
        payload = json.loads(row["payload"])
        outcome = payload.get("outcome")
        task = get_task(conn, row["taskid"])
        if task is None:
            continue
        if outcome == "completed":
            has_docs = bool(payload.get("has_docs")) or bool(task.doc_links)
            status = "awaiting_user_review" if has_docs else "done"
        elif outcome == "escalated":
            status = "awaiting_decision"
        else:
            continue
        try:
            cas_update(conn, task.taskid, task.version, status=status)
            fixed += 1
        except Exception:  # noqa: BLE001 — 并发推进后以登记表现状为准
            continue
    return fixed


def _backfill_sent_top_level(conn) -> int:
    """top_level 独立话题已发出但 thread_a_msg_id 未落时幂等补写。"""
    fixed = 0
    rows = conn.execute(
        "SELECT o.taskid, o.sent_msg_id FROM outbox o"
        " JOIN tasks t ON t.taskid=o.taskid"
        " WHERE o.kind='top_level' AND o.status='sent'"
        " AND o.sent_msg_id IS NOT NULL AND t.thread_a_msg_id IS NULL"
    ).fetchall()
    for row in rows:
        task = get_task(conn, row["taskid"])
        if task is None:
            continue
        try:
            cas_update(conn, task.taskid, task.version,
                       thread_a_msg_id=row["sent_msg_id"])
            fixed += 1
        except Exception:  # noqa: BLE001
            continue
    return fixed


def scan_stuck(conn, now: str) -> list[dict]:
    """检出卡死任务(只报告不改状态);供 reconciler 与 serve 周期巡检共用。"""
    now_dt = _parse_iso(now)
    stuck = []
    for t in list_non_terminal(conn):
        threshold = _THRESHOLDS.get(t.status)
        if threshold is None:
            continue
        age = now_dt - _parse_iso(t.updated_at)
        if age > threshold:
            stuck.append({
                "taskid": t.taskid,
                "status": t.status,
                "reason": f"{t.status} 停留 {age} 超过 {threshold}",
            })
    return stuck


def reconcile(conn, sender, now: str, *, co: Coordinator | None = None,
              db_lock=None) -> ReconcileReport:
    """启动/定时对账:崩溃窗口恢复 + 重发到期 outbox + 检出卡死任务(只报告)。

    传入已有 co 时复用其 db_lock 与 probe,避免与常驻线程并发操作同一连接。
    """
    if co is None:
        co = Coordinator(conn, sender, db_lock=db_lock)
    lock = co.db_lock
    with lock:
        _backfill_sent_dispatches(conn)
        _backfill_sent_relays(conn)
        _backfill_sent_top_level(conn)
    # needs_reconcile 行与普通 pending 行统一交给 process_due_outbox;
    # 其内部只在短事务持 co.db_lock,发送在锁外执行
    resent = co.process_due_outbox(now=now)
    with lock:
        tasks = list_non_terminal(conn)
        stuck = scan_stuck(conn, now)
    return ReconcileReport(non_terminal=len(tasks), resent=resent, stuck=stuck)
