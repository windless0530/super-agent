"""控制会话快路径:单次 inbox claim、锁外 Get/verdict、thread 级完整状态分类。"""

import inspect
import logging
import threading
from dataclasses import dataclass

from . import outbox
from .context import task_context
from .coordinator import ConfirmRejected
from .inbox import bind_taskid, claim_event
from .registry import cas_update, create_task, get_task

logger = logging.getLogger("coordinator")

_ACCEPT_WORDS = {"验收", "完成", "通过", "OK", "ok", "确认完成"}
_CANCEL_WORDS = {"取消", "放弃"}
_DERIVE_DEV_KEYWORDS = ("开始实现", "转开发", "进入开发")


class InvalidInbox(ValueError):
    """控制消息缺少必要字段。"""


@dataclass
class _Prepared:
    action: str
    event: dict
    taskid: str | None
    duplicate: bool
    react: bool
    kind: str


def _status_hint(task) -> str:
    if task.status == "running":
        return f"任务 [{task.taskid}] 正在工场执行中，当前不接收控制指令；如需补充请前往工场话题或等待本轮汇报。"
    if task.status == "report_pending":
        return f"任务 [{task.taskid}] 正在回投汇报，请稍候片刻再操作。"
    if task.status == "awaiting_user_review":
        return (
            f"任务 [{task.taskid}] 待你审阅：可在飞书文档直接评论，"
            "在本话题回「验收」归档完成，或回「开始实现」进入开发。"
        )
    if task.status == "done":
        return f"任务 [{task.taskid}] 已完成归档；如需基于该方案开发，请回「开始实现」，或另起新消息发起新任务。"
    return f"任务 [{task.taskid}] 当前状态为 {task.status}，请稍候重试。"


class Fastpath:
    def __init__(self, co, verdict, db_lock, wake_outbox=None):
        self.co = co
        self.verdict = verdict
        self.db_lock = db_lock
        self.wake_outbox = wake_outbox or (lambda: None)
        self._thread_locks: dict[tuple[str, str], list] = {}
        self._thread_locks_guard = threading.Lock()

    def handle(self, event: dict) -> dict:
        event = self._validate(event)
        key = (event["chat_id"], event["root_msg_id"])
        with self._thread_locks_guard:
            entry = self._thread_locks.get(key)
            if entry is None:
                entry = [threading.Lock(), 0]
                self._thread_locks[key] = entry
            entry[1] += 1
            thread_lock = entry[0]
        try:
            with thread_lock:
                return self._handle_serialized(event)
        finally:
            with self._thread_locks_guard:
                entry[1] -= 1
                if entry[1] == 0:
                    self._thread_locks.pop(key, None)

    def _handle_serialized(self, event: dict) -> dict:
        prepared = self._prepare(event)
        if prepared.react:
            try:
                self.co.sender.add_reaction(event["chat_id"], event["message_id"], "Get")
            except Exception:  # noqa: BLE001
                logger.exception("控制消息 Get 表情失败(继续): %s", event["message_id"])

        if prepared.duplicate:
            with self.db_lock:
                task = get_task(self.co.conn, prepared.taskid) if prepared.taskid else None
            retryable = task is not None and (
                task.status == "received"
                or (prepared.action == "clarified" and task.status == "clarifying")
                or (prepared.action in ("confirm", "cancel") and task.status == "awaiting_go")
                or (prepared.action == "decision" and task.status == "awaiting_decision")
                or (prepared.action == "accept" and task.status == "awaiting_user_review")
                or (prepared.action in ("derive_dev", "derive_dev_go")
                    and task.status in ("awaiting_user_review", "done"))
            )
            if not retryable:
                return {"ok": True, "action": prepared.action,
                        "taskid": prepared.taskid, "duplicate": True,
                        "state": task.status if task else None}

        if prepared.action == "confirm":
            with self.db_lock:
                result = self.co.confirm_task(prepared.taskid)
            self.wake_outbox()
            return {"ok": True, "action": "confirm", "taskid": prepared.taskid,
                    "duplicate": prepared.duplicate, **result}

        if prepared.action == "cancel":
            with self.db_lock:
                result = self.co.cancel_task(prepared.taskid)
            self.wake_outbox()
            return {"ok": True, "action": "cancel", "taskid": prepared.taskid,
                    "duplicate": prepared.duplicate, **result}

        if prepared.action == "decision":
            with self.db_lock:
                result = self.co.relay_decision(
                    prepared.taskid, event["text"], notify_thread_a=True,
                )
            self.wake_outbox()
            return {"ok": True, "action": "decision", "taskid": prepared.taskid,
                    "duplicate": prepared.duplicate, **result}

        if prepared.action == "accept":
            with self.db_lock:
                result = self.co.accept_review(prepared.taskid)
            self.wake_outbox()
            return {"ok": True, "action": "accept", "taskid": prepared.taskid,
                    "duplicate": prepared.duplicate, **result}

        if prepared.action in ("derive_dev", "derive_dev_go"):
            with self.db_lock:
                try:
                    result = self.co.derive_dev_task(
                        prepared.taskid,
                        event_id=f"msg:{event['message_id']}",
                        message_id=event["message_id"],
                        text=event["text"],
                        chat_id=event["chat_id"],
                        root_msg_id=event["root_msg_id"],
                        auto_confirm=(prepared.action == "derive_dev_go"),
                    )
                except ConfirmRejected as e:
                    reason = e.body.get("reason")
                    hint = (
                        "开发工场(DEV)尚未配置群聊，暂无法派生开发任务。"
                        if reason == "group_not_configured"
                        else f"任务 [{prepared.taskid}] 类型不支持直接派生开发任务。"
                    )
                    outbox.enqueue(
                        self.co.conn, taskid=prepared.taskid or "CONTROL", kind="relay",
                        payload={
                            "chat_id": event["chat_id"],
                            "root": event["root_msg_id"],
                            "text": hint,
                            "outcome": None,
                        },
                    )
                    self.wake_outbox()
                    return {"ok": True, "action": "get", "taskid": prepared.taskid,
                            "duplicate": prepared.duplicate, "reason": reason}
            self.wake_outbox()
            return {"ok": True, "action": prepared.action, "duplicate": prepared.duplicate, **result}

        if prepared.action == "get":
            if not prepared.duplicate:
                self.wake_outbox()
            return {"ok": True, "action": "get", "taskid": prepared.taskid,
                    "duplicate": prepared.duplicate}

        result = self._verdict_and_route(prepared)
        return {"ok": True, "action": prepared.action,
                "taskid": result["taskid"], "duplicate": prepared.duplicate,
                "state": result["state"]}

    @staticmethod
    def _validate(event):
        if not isinstance(event, dict):
            raise InvalidInbox("body 必须是 JSON 对象")
        out = dict(event)
        for key in ("message_id", "chat_id", "text"):
            out[key] = str(out.get(key) or "").strip()
            if not out[key]:
                raise InvalidInbox(f"缺少 {key}")
        out["root_msg_id"] = str(out.get("root_msg_id") or out["message_id"]).strip()
        out["sender_open_id"] = str(out.get("sender_open_id") or "")
        return out

    def _bound_task(self, event):
        row = self.co.conn.execute(
            "SELECT taskid FROM tasks WHERE thread_a_chat_id=?"
            " AND thread_a_msg_id=? ORDER BY created_at DESC LIMIT 1",
            (event["chat_id"], event["root_msg_id"]),
        ).fetchone()
        return get_task(self.co.conn, row[0]) if row else None

    @staticmethod
    def _kind(task, text):
        if task is None:
            return "control" if text == "开工" else "task"
        if task.status == "awaiting_go":
            if text == "开工":
                return "confirm"
            if text in _CANCEL_WORDS:
                return "cancel"
            return "revise"
        if task.status == "clarifying":
            return "clarify"
        if task.status == "awaiting_decision":
            return "decision"
        if task.status == "awaiting_user_review":
            if text in _ACCEPT_WORDS:
                return "accept"
            if text == "开工":
                return "derive_dev_go"
            if any(k in text for k in _DERIVE_DEV_KEYWORDS):
                return "derive_dev"
            return "control"
        if task.status == "done":
            if text == "开工":
                return "derive_dev_go"
            if any(k in text for k in _DERIVE_DEV_KEYWORDS):
                return "derive_dev"
            return "control"
        return "control"

    def _prepare(self, event) -> _Prepared:
        with self.db_lock:
            try:
                bound = self._bound_task(event)
                kind = self._kind(bound, event["text"])
                claim = claim_event(
                    self.co.conn, event_id=f"msg:{event['message_id']}",
                    message_id=event["message_id"], kind=kind,
                    payload=event, commit=False,
                )
                if not claim.new:
                    return self._resume_duplicate(event, kind)
                taskid = None
                action = "get"
                react = False
                if bound is not None:
                    taskid = bound.taskid
                    bind_taskid(self.co.conn, f"msg:{event['message_id']}", taskid,
                                commit=False)
                    if kind in ("confirm", "cancel", "decision", "accept",
                                "derive_dev", "derive_dev_go"):
                        action = kind
                        react = True
                    elif kind == "revise":
                        cas_update(
                            self.co.conn, taskid, bound.version,
                            status="received",
                            decisions=list(bound.decisions) + [{"text": event["text"]}],
                            commit=False,
                        )
                        action = "ingest"
                        react = True
                    elif kind == "clarify":
                        action = "clarified"
                        react = True
                    else:
                        # 不可处理状态绝不贴假 Get 后静默吞掉:入队明确状态说明
                        outbox.enqueue(
                            self.co.conn, taskid=taskid, kind="relay",
                            payload={
                                "chat_id": event["chat_id"],
                                "root": event["root_msg_id"],
                                "text": _status_hint(bound),
                                "outcome": None,
                            },
                            commit=False,
                        )
                elif kind == "task":
                    created = self.co.ingest_task(
                        event_id=f"msg:{event['message_id']}",
                        message_id=event["message_id"], text=event["text"],
                        task_type="PENDING", title=event["text"][:60],
                        thread_chat_id=event["chat_id"],
                        thread_root_msg_id=event["root_msg_id"],
                        allow_placeholder_type=True, commit=False,
                    )
                    taskid = created.taskid
                    action = "ingest"
                    react = True
                else:
                    # 顶层孤立「开工」经 outbox 可靠回投提示,不绕过队列直发
                    outbox.enqueue(
                        self.co.conn, taskid="CONTROL", kind="relay",
                        payload={
                            "chat_id": event["chat_id"],
                            "root": event["root_msg_id"],
                            "text": "请在对应任务的 thread A(话题)回复开工,避免多任务串单。",
                            "outcome": None,
                        },
                        commit=False,
                    )
                self.co.conn.commit()
                return _Prepared(action, event, taskid, False, react, kind)
            except Exception:
                self.co.conn.rollback()
                raise

    def _resume_duplicate(self, event, attempted_kind) -> _Prepared:
        event_id = f"msg:{event['message_id']}"
        row = self.co.conn.execute(
            "SELECT kind, taskid FROM inbox_events WHERE event_id=?", (event_id,)
        ).fetchone()
        kind = row["kind"] if row else attempted_kind
        taskid = row["taskid"] if row else None
        task = get_task(self.co.conn, taskid) if taskid else None
        if task is None and kind == "task":
            created = self.co.ingest_task(
                event_id=event_id, message_id=event["message_id"], text=event["text"],
                task_type="PENDING", title=event["text"][:60],
                thread_chat_id=event["chat_id"],
                thread_root_msg_id=event["root_msg_id"],
                allow_placeholder_type=True, commit=False,
            )
            self.co.conn.commit()
            return _Prepared("ingest", event, created.taskid, True, False, kind)
        action = {
            "task": "ingest", "revise": "ingest", "clarify": "clarified",
            "confirm": "confirm", "cancel": "cancel", "decision": "decision",
            "accept": "accept", "derive_dev": "derive_dev",
            "derive_dev_go": "derive_dev_go", "control": "get",
        }.get(kind, "get")
        if task is not None and task.status == "received":
            action = "clarified" if kind == "clarify" else "ingest"
        return _Prepared(action, event, taskid, True, False, kind)

    def _enabled_task_types(self) -> list[dict]:
        rows = self.co.conn.execute(
            "SELECT type_code, name FROM task_types WHERE enabled=1 ORDER BY type_code"
        ).fetchall()
        return [{"type_code": r["type_code"], "name": r["name"]} for r in rows]

    def _call_verdict(self, *, mode: str, context: str, task_types: list[dict]) -> dict:
        params = inspect.signature(self.verdict.decide).parameters
        if "task_types" in params:
            return self.verdict.decide(mode=mode, context=context, task_types=task_types)
        return self.verdict.decide(mode=mode, context=context)

    def _verdict_and_route(self, prepared):
        from .cli import RouteRejected, _handle_route

        event = prepared.event
        taskid = prepared.taskid
        use_top_level = False
        with self.db_lock:
            task = get_task(self.co.conn, taskid)
            if task is None:
                raise InvalidInbox("无法绑定任务")
            is_clarify = prepared.action == "clarified" and task.status == "clarifying"
            ctx = (task_context(self.co.conn, taskid, event["text"])
                   if is_clarify else task_context(self.co.conn, taskid))
            enabled_types = self._enabled_task_types()
            # 崩溃恢复:已是 is_new_task 建出的无根锚点任务
            use_top_level = task.thread_a_msg_id is None
        if is_clarify:
            verdict = self._call_verdict(mode="clarification", context=ctx, task_types=enabled_types)
            with self.db_lock:
                if verdict["is_new_task"]:
                    old_taskid = taskid
                    new_task = create_task(
                        self.co.conn, type="PENDING", title=event["text"][:60],
                        message_id=event["message_id"],
                        event_id=f"msg:{event['message_id']}",
                        thread_a_msg_id=None,
                        thread_a_chat_id=event["chat_id"],
                        payload={"text": event["text"]}, placeholder=True,
                        commit=False,
                    )
                    bind_taskid(self.co.conn, f"msg:{event['message_id']}",
                                new_task.taskid, commit=False)
                    outbox.enqueue(
                        self.co.conn, taskid=old_taskid, kind="relay",
                        payload={
                            "chat_id": event["chat_id"],
                            "root": event["root_msg_id"],
                            "text": (
                                f"已识别为独立新任务 [{new_task.taskid}]，"
                                "已为你另开新话题输出结论卡，请在新话题下回复「开工」；原任务保持待澄清。"
                            ),
                            "outcome": None,
                        },
                        commit=False,
                    )
                    self.co.conn.commit()
                    taskid = new_task.taskid
                    use_top_level = True
                else:
                    self.co.handle_clarified({
                        "taskid": taskid, "answer": event["text"],
                        "is_new_task": False, "message_id": "",
                    })
        else:
            verdict = self._call_verdict(mode="task", context=ctx, task_types=enabled_types)
        with self.db_lock:
            try:
                result = _handle_route(self.co, {"taskid": taskid, **{
                    k: v for k, v in verdict.items() if k != "is_new_task"
                }}, top_level=use_top_level)
            except RouteRejected as e:
                if e.body.get("reason") == "group_not_configured":
                    tcode = e.body.get("type", "")
                    self.co.set_clarifying(
                        taskid,
                        f"类型 {tcode} 的工场群尚未配置，请确认是否改为其他已启用类型，或待群配置后重试。",
                        top_level=use_top_level,
                    )
                    result = {"ok": True, "taskid": taskid, "state": "clarifying"}
                else:
                    raise
        self.wake_outbox()
        return result
