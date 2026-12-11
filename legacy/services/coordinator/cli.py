"""sa-coordinator CLI 与 HTTP 服务。

用法:
  python3 -m services.coordinator init-db          # 建库 + 类型种子
  python3 -m services.coordinator serve [--port N] # 常驻 HTTP + 后台推进 outbox
  python3 -m services.coordinator once             # 单次对账 + 推进(systemd timer 形态)
"""

import argparse
import fcntl
import hmac
import json
import logging
import os
import signal
import sys
import threading
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import db, outbox
from .coordinator import (
    ClarifyRejected,
    ConfirmRejected,
    Coordinator,
    InvalidClarified,
    ReportRejected,
    utcnow_iso,
)
from .registry import StaleVersion, TaskNotFound, get_task
from .state import InvalidTransition
from .reconciler import reconcile, scan_stuck
from .report import InvalidReport
from .fastpath import Fastpath, InvalidInbox
from .llm import VerdictError
from .sender import LarkCliMsgProbe, LarkCliSender

DEFAULT_DB_PATH = "registry/tasks.db"
POLL_INTERVAL_SECONDS = 5
MAX_BODY_BYTES = 1_048_576  # 1 MiB

_WORKER_GET_PATHS = {"/tasks", "/types"}
_WORKER_POST_PATHS = {"/report"}
_CONTROL_GET_PATHS = {"/threads/active"}
_CONTROL_POST_PATHS = {
    "/inbox", "/ingest", "/route", "/clarified",
    "/confirm", "/decision", "/notify", "/types",
}

logger = logging.getLogger("coordinator")


class LockHeld(Exception):
    """单写者锁已被存活进程持有。"""


def acquire_lock(lock_path: str) -> int:
    """fcntl.flock 非阻塞排他锁;进程崩溃由内核自动释放,杜绝 TOCTOU 与假死判。"""
    os.makedirs(os.path.dirname(lock_path) or ".", exist_ok=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        try:
            old_pid = os.pread(fd, 64, 0).decode(errors="ignore").strip()
        except OSError:
            old_pid = "?"
        os.close(fd)
        raise LockHeld(f"coordinator 已在运行(pid={old_pid or '?'})")
    os.ftruncate(fd, 0)
    os.pwrite(fd, str(os.getpid()).encode(), 0)
    return fd


def release_lock(fd: int) -> None:
    """释放排他锁(不 unlink 文件,避免多进程打开不同 inode 绕过 flock)。"""
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _check_auth(auth_header: str, *, allow_worker: bool,
                control_token: str, worker_token: str) -> int | None:
    """校验 Bearer Token:未配任何 token 时放行(本地测试);配了则严格分级鉴权。

    返回 None 表示通过,401 表示未认证/无效,403 表示 Worker 越权访问控制端点。
    """
    if not control_token and not worker_token:
        return None
    if not auth_header.startswith("Bearer "):
        return 401
    token = auth_header[7:].strip()
    if not token:
        return 401
    if control_token and hmac.compare_digest(token, control_token):
        return None
    if worker_token and hmac.compare_digest(token, worker_token):
        return None if allow_worker else 403
    return 401


def make_handler(co: Coordinator, lock: threading.Lock | None = None,
                 verdict=None, wake_outbox=None,
                 control_token: str | None = None,
                 worker_token: str | None = None):
    lock = lock or threading.Lock()
    fastpath = None
    ctrl_tok = control_token if control_token is not None else os.environ.get("SA_CONTROL_TOKEN", "")
    work_tok = worker_token if worker_token is not None else os.environ.get("SA_WORKER_TOKEN", "")

    class Handler(BaseHTTPRequestHandler):
        def _json(self, code: int, body: dict):
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorize(self, *, allow_worker: bool) -> bool:
            err = _check_auth(
                self.headers.get("Authorization") or "",
                allow_worker=allow_worker,
                control_token=ctrl_tok,
                worker_token=work_tok,
            )
            if err == 401:
                self._json(401, {"error": "unauthorized"})
                return False
            if err == 403:
                self._json(403, {"error": "forbidden"})
                return False
            return True

        def _inbox_handler(self):
            nonlocal fastpath
            with lock:
                if fastpath is None:
                    from .llm import DeepSeekVerdict
                    fastpath = Fastpath(co, verdict or DeepSeekVerdict(), lock,
                                        wake_outbox=wake_outbox)
                return fastpath

        def do_GET(self):  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/healthz":
                self._json(200, {"ok": True})
                return
            if parsed.path not in (_WORKER_GET_PATHS | _CONTROL_GET_PATHS):
                self._json(404, {"error": "not found"})
                return
            if not self._authorize(allow_worker=parsed.path in _WORKER_GET_PATHS):
                return
            qs = parse_qs(parsed.query)
            if parsed.path == "/tasks":
                taskid = (qs.get("taskid") or [None])[0]
                if taskid:
                    with lock:
                        task = get_task(co.conn, taskid)
                    if task is None:
                        self._json(404, {"error": f"任务不存在: {taskid}"})
                        return
                    self._json(200, {"task": asdict(task)})
                    return
                has_docs = (qs.get("has_docs") or [""])[0] in ("1", "true", "yes")
                status = (qs.get("status") or [None])[0]
                with lock:
                    rows = _list_tasks(co, status, has_docs=has_docs)
                    tasks = [
                        {
                            "taskid": t.taskid, "type": t.type, "status": t.status,
                            "title": t.title, "phase": t.phase, "updated_at": t.updated_at,
                            "doc_links": t.doc_links, "group_chat_id": t.group_chat_id,
                            "topic_root_msg_id": t.topic_root_msg_id,
                            "active_role": t.active_role,
                        }
                        for t in rows
                    ]
                self._json(200, {"tasks": tasks})
            elif parsed.path == "/types":
                with lock:
                    types_list = _list_types(co)
                self._json(200, {"types": types_list})
            elif parsed.path == "/threads/active":
                with lock:
                    roots = _active_thread_roots(co)
                self._json(200, {"root_msg_ids": roots})

        def do_POST(self):  # noqa: N802
            path = urlparse(self.path).path
            if path not in (_WORKER_POST_PATHS | _CONTROL_POST_PATHS):
                self._json(404, {"error": "not found"})
                return
            if not self._authorize(allow_worker=path in _WORKER_POST_PATHS):
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._json(422, {"error": "非法 Content-Length"})
                return
            if length > MAX_BODY_BYTES:
                self._json(413, {"error": f"请求体超过上限 {MAX_BODY_BYTES} 字节"})
                return
            try:
                event = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError as e:
                self._json(422, {"error": f"非法 JSON: {e}"})
                return
            try:
                if path == "/inbox":
                    body = self._inbox_handler().handle(event)
                else:
                    should_wake = False
                    with lock:
                        if path == "/ingest":
                            body = _handle_ingest(co, event)
                        elif path == "/route":
                            body = _handle_route(co, event)
                            should_wake = True
                        elif path == "/clarified":
                            body = co.handle_clarified(event)
                        elif path == "/confirm":
                            body = _handle_confirm(co, event)
                            should_wake = True
                        elif path == "/decision":
                            body = _handle_decision(co, event)
                            should_wake = True
                        elif path == "/notify":
                            body = co.record_comment_notify(event)
                            should_wake = bool(body.get("notified"))
                        elif path == "/types":
                            body = _handle_types_post(co, event)
                        else:
                            body = co.handle_report(event)
                            should_wake = bool(body.get("accepted"))
                    if should_wake and wake_outbox:
                        wake_outbox()
                self._json(200, body)
            except (InvalidIngest, InvalidRoute, InvalidClarified, InvalidReport,
                    InvalidInbox) as e:
                self._json(422, {"error": str(e)})
            except VerdictError as e:
                self._json(503, {"error": str(e)})
            except TaskNotFound as e:
                self._json(422, {"error": f"任务不存在: {e}"})
            except (ReportRejected, RouteRejected, ClarifyRejected, ConfirmRejected) as e:
                self._json(409, e.body)
            except (InvalidTransition, StaleVersion) as e:
                self._json(409, {"ok": False, "reason": "state_conflict",
                                 "error": str(e)})
            except Exception as e:  # noqa: BLE001 — 兜底:服务端 bug 不得伪装成断连
                logger.exception("do_POST 内部错误")
                self._json(500, {"error": f"内部错误: {e}"})

        def log_message(self, fmt, *args):  # 安静模式:交给 logging
            pass

    return Handler


class InvalidIngest(ValueError):
    """ingest 请求字段缺失或非法。"""


class InvalidRoute(ValueError):
    """route verdict 字段缺失或非法(Review Focus #2:拒绝半派单)。"""


class RouteRejected(Exception):
    """确定性拒绝(状态不可路由/群未配置);body 随异常携带。"""

    def __init__(self, body: dict):
        self.body = body
        super().__init__(str(body))


def _handle_route(co: Coordinator, event: dict, *, top_level: bool = False) -> dict:
    """v1.2 固定动作 2/3:Router verdict → 澄清提问 或 类型回填 + 结论卡(awaiting_go)。"""
    taskid = str(event.get("taskid") or "").strip()
    if not taskid:
        raise InvalidRoute("缺少 taskid")
    task = co.conn.execute("SELECT * FROM tasks WHERE taskid=?", (taskid,)).fetchone()
    if task is None:
        raise TaskNotFound(taskid)
    ambiguous = event.get("ambiguous")
    if not isinstance(ambiguous, bool):
        raise InvalidRoute("ambiguous 必须为布尔值")
    if task["status"] != "received":
        raise RouteRejected({"ok": False, "reason": "not_routeable",
                             "status": task["status"]})

    if ambiguous:
        question = str(event.get("clarify_question") or "").strip()
        if not question:
            raise InvalidRoute("ambiguous=true 时必须携带 clarify_question")
        co.set_clarifying(taskid, question, top_level=top_level)
        return {"ok": True, "taskid": taskid, "state": "clarifying"}

    task_type = str(event.get("task_type") or "").strip()
    title = str(event.get("title") or "").strip()
    if not title:
        raise InvalidRoute("缺少 title")
    if task_type == "PENDING":
        raise InvalidRoute("task_type 不能为占位符 PENDING")
    trow = co.conn.execute(
        "SELECT name, group_chat_id, roles, rounds_limit, auto_dispatch FROM task_types"
        " WHERE type_code=? AND enabled=1", (task_type,),
    ).fetchone()
    if trow is None:
        raise InvalidRoute(f"未知或未启用的 task_type: {task_type}")
    if not trow["group_chat_id"]:
        raise RouteRejected({"ok": False, "reason": "group_not_configured",
                             "type": task_type})

    import json as _json
    try:
        roles = _json.loads(trow["roles"])
    except ValueError as e:
        raise InvalidRoute(f"类型注册表 roles 损坏: {task_type} ({e})") from e
    from .context import task_context
    from .registry import cas_update
    from .seed import render_dispatched_notice, render_seed, render_verdict

    auto_dispatch = bool(trow["auto_dispatch"])
    target_state = "running" if auto_dispatch else "awaiting_go"
    try:
        task = cas_update(co.conn, taskid, task["version"],
                          type=task_type, title=title, status=target_state,
                          commit=False)
        ctx = task_context(co.conn, taskid)
        if auto_dispatch:
            mention_rows = {
                r["role"]: r["mention"]
                for r in co.conn.execute("SELECT role, mention FROM role_members")
            }
            mentions = tuple(mention_rows.get(role, role) for role in roles)
            co.dispatch(
                taskid,
                seed_text=render_seed(
                    taskid=taskid, title=title, type_name=trow["name"],
                    roles=roles, rounds_limit=trow["rounds_limit"],
                    brief=ctx,
                ),
                mentions=mentions,
                commit=False,
            )
            notice_text = render_dispatched_notice(
                taskid=taskid, title=title, type_name=trow["name"],
                roles=roles, rounds_limit=trow["rounds_limit"],
                context=ctx,
            )
        else:
            notice_text = render_verdict(
                taskid=taskid, title=title, type_name=trow["name"],
                roles=roles, rounds_limit=trow["rounds_limit"],
                context=ctx,
            )
        if top_level or not task.thread_a_msg_id:
            outbox.enqueue(
                co.conn, taskid=taskid, kind="top_level",
                payload={
                    "chat_id": task.thread_a_chat_id or "",
                    "text": notice_text,
                },
                commit=False,
            )
        else:
            outbox.enqueue(
                co.conn, taskid=taskid, kind="relay",
                payload={
                    "chat_id": task.thread_a_chat_id or "",
                    "root": task.thread_a_msg_id,
                    "text": notice_text,
                    "outcome": None,
                },
                commit=False,
            )
        co.conn.commit()
    except Exception:
        co.conn.rollback()
        raise
    return {"ok": True, "taskid": taskid, "state": target_state}


def _handle_ingest(co: Coordinator, event: dict) -> dict:
    """v1.2 固定动作 1:消息接入(幂等)。

    类型/标题此刻未知 → PENDING 占位、received 状态;由 /route 回填并派单。
    event_id 由 message_id 确定性派生:重试同一消息只算一次。
    """
    message_id = str(event.get("message_id") or "").strip()
    text = str(event.get("text") or "").strip()
    if not message_id:
        raise InvalidIngest("缺少 message_id")
    if not text:
        raise InvalidIngest("缺少 text")
    r = co.ingest_task(
        event_id=f"msg:{message_id}",
        message_id=message_id,
        text=text,
        task_type="PENDING",
        title=text[:60],
        thread_chat_id=event.get("chat_id") or None,
        thread_root_msg_id=event.get("root_msg_id") or None,
        allow_placeholder_type=True,
    )
    return {"ok": True, "taskid": r.taskid, "duplicate": not r.new}


def _handle_confirm(co: Coordinator, event: dict) -> dict:
    taskid = str(event.get("taskid") or "").strip()
    if not taskid:
        raise InvalidIngest("缺少 taskid")
    return co.confirm_task(taskid)


def _handle_decision(co: Coordinator, event: dict) -> dict:
    taskid = str(event.get("taskid") or "").strip()
    decision = str(event.get("decision") or "").strip()
    message_id = str(event.get("message_id") or "").strip() or None
    if not taskid:
        raise InvalidClarified("缺少 taskid")
    if not decision:
        raise InvalidClarified("缺少 decision")
    return co.relay_decision(
        taskid, decision, message_id=message_id,
        notify_thread_a=bool(event.get("notify_thread_a", False)),
    )


def _list_types(co: Coordinator) -> list[dict]:
    members = {
        m["role"]: m["mention"]
        for m in co.conn.execute("SELECT role, mention FROM role_members")
    }
    rows = []
    for r in co.conn.execute(
        "SELECT type_code, name, group_chat_id, roles, rounds_limit,"
        " needs_doc, can_dev, auto_dispatch, enabled FROM task_types ORDER BY type_code"
    ):
        row = dict(r)
        row["roles"] = json.loads(row["roles"])
        row["members"] = {k: v for k, v in members.items() if k in row["roles"]}
        rows.append(row)
    return rows


def _handle_types_post(co: Coordinator, event: dict) -> dict:
    action = str(event.get("action") or "").strip()
    if action == "set-group":
        code = str(event.get("type_code") or "").strip()
        chat_id = str(event.get("chat_id") or "").strip()
        if not code or not chat_id:
            raise InvalidRoute("set-group 需要 type_code 与 chat_id")
        cur = co.conn.execute(
            "UPDATE task_types SET group_chat_id=? WHERE type_code=? AND enabled=1",
            (chat_id, code),
        )
        if cur.rowcount == 0:
            raise InvalidRoute(f"未知或未启用的类型: {code}")
        co.conn.commit()
        return {"ok": True, "type_code": code, "group_chat_id": chat_id}
    if action == "set-member":
        role = str(event.get("role") or "").strip()
        mention = str(event.get("mention") or "").strip()
        if not role or not mention:
            raise InvalidRoute("set-member 需要 role 与 mention")
        co.conn.execute(
            "INSERT INTO role_members(role, mention) VALUES(?,?)"
            " ON CONFLICT(role) DO UPDATE SET mention=excluded.mention",
            (role, mention),
        )
        co.conn.commit()
        return {"ok": True, "role": role, "mention": mention}
    if action == "upsert":
        code = str(event.get("type_code") or "").strip()
        name = str(event.get("name") or "").strip()
        roles = event.get("roles")
        if not code or not name or not isinstance(roles, list) or not roles:
            raise InvalidRoute("upsert 需要 type_code、name 与非空 roles 列表")
        co.conn.execute(
            "INSERT INTO task_types"
            " (type_code, name, group_chat_id, roles, doc_template,"
            "  rounds_limit, needs_doc, can_dev, auto_dispatch, enabled)"
            " VALUES (?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(type_code) DO UPDATE SET"
            "  name=excluded.name, group_chat_id=excluded.group_chat_id,"
            "  roles=excluded.roles, doc_template=excluded.doc_template,"
            "  rounds_limit=excluded.rounds_limit, needs_doc=excluded.needs_doc,"
            "  can_dev=excluded.can_dev, auto_dispatch=excluded.auto_dispatch,"
            "  enabled=excluded.enabled",
            (
                code, name, event.get("group_chat_id") or None,
                json.dumps(roles, ensure_ascii=False),
                event.get("doc_template") or None,
                int(event.get("rounds_limit", 3)),
                1 if event.get("needs_doc", True) else 0,
                1 if event.get("can_dev", False) else 0,
                1 if event.get("auto_dispatch", False) else 0,
                1 if event.get("enabled", True) else 0,
            ),
        )
        co.conn.commit()
        return {"ok": True, "type_code": code}
    raise InvalidRoute(f"未知 types action: {action}")


def _active_thread_roots(co: Coordinator) -> list[str]:
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
    rows = co.conn.execute(
        "SELECT DISTINCT thread_a_msg_id FROM tasks"
        " WHERE thread_a_msg_id IS NOT NULL"
        " AND (status != 'done' OR updated_at >= ?)",
        (cutoff,),
    ).fetchall()
    return [r[0] for r in rows if r[0]]


def _list_tasks(co: Coordinator, status: str | None, *, has_docs: bool = False):
    from .registry import Task, list_non_terminal

    if has_docs:
        rows = co.conn.execute(
            "SELECT * FROM tasks WHERE status != 'done' AND doc_links != '[]' ORDER BY taskid"
        ).fetchall()
        return [Task.from_row(r) for r in rows]
    if status:
        rows = co.conn.execute(
            "SELECT * FROM tasks WHERE status=? ORDER BY taskid", (status,)
        ).fetchall()
        return [Task.from_row(r) for r in rows]
    return list_non_terminal(co.conn)


def serve_in_thread(co: Coordinator, port: int = 8787, ready=None,
                    startup_now: str | None = None, with_watchdog: bool = True,
                    verdict=None, wake_outbox=None,
                    control_token: str | None = None,
                    worker_token: str | None = None):
    """测试友好:启动对账 + 线程内起服务,ready(port) 回调通知端口。"""
    if with_watchdog:
        _startup_reconcile_and_log(co, startup_now or utcnow_iso())
    server = ThreadingHTTPServer(("127.0.0.1", port),
                                 make_handler(co, lock=co.db_lock, verdict=verdict,
                                              wake_outbox=wake_outbox,
                                              control_token=control_token,
                                              worker_token=worker_token))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    if ready:
        ready(server.server_address[1])
    return _Joinable(thread, server)


def _startup_reconcile_and_log(co: Coordinator, now: str):
    report = reconcile(co.conn, co.sender, now=now, co=co)
    for s in report.stuck:
        logger.error("启动对账:任务卡死 %s %s(%s)", s["taskid"], s["status"], s["reason"])


def _watchdog_loop(co: Coordinator, stop: threading.Event,
                   stuck_every_rounds: int = 12):
    """周期卡死巡检(每 N 轮 5s 即约 1 分钟一次),只记日志/告警。"""
    rounds = 0
    while not stop.is_set():
        stop.wait(POLL_INTERVAL_SECONDS)
        if stop.is_set():
            break
        rounds += 1
        if rounds % stuck_every_rounds:
            continue
        try:
            with co.db_lock:
                stuck = scan_stuck(co.conn, utcnow_iso())
            for s in stuck:
                logger.error("巡检:任务卡死 %s %s(%s)",
                             s["taskid"], s["status"], s["reason"])
        except Exception:  # noqa: BLE001
            logger.exception("卡死巡检异常(继续)")


class _Joinable:
    def __init__(self, thread, server):
        self._thread = thread
        self._server = server

    def join(self, timeout=None):
        self._server.shutdown()
        self._thread.join(timeout=timeout)


def serve(host: str, port: int, db_path: str, ready=None,
          stop_event: threading.Event | None = None, verdict=None,
          require_auth: bool = False) -> None:
    if require_auth and not (os.environ.get("SA_CONTROL_TOKEN") and os.environ.get("SA_WORKER_TOKEN")):
        raise RuntimeError("启用 --require-auth 时必须同时配置 SA_CONTROL_TOKEN 与 SA_WORKER_TOKEN")
    lock_path = os.path.join(os.path.dirname(db_path) or ".", "coordinator.lock")
    lock_fd = acquire_lock(lock_path)
    conn = db.connect(db_path)
    db.init_schema(conn)
    db.seed_task_types(conn)
    poll_lock = threading.Lock()
    co = Coordinator(conn, LarkCliSender(), probe=LarkCliMsgProbe(), db_lock=poll_lock)
    stop_event = stop_event or threading.Event()
    outbox_wake = threading.Event()

    # 注册 SIGTERM/SIGINT 优雅停机(仅主线程),保证 systemd stop 清理锁并等待在途发送完成
    prev_handlers = {}
    if threading.current_thread() is threading.main_thread():
        def _handle_signal(signum, frame):
            logger.info("收到信号 %s,开始优雅停机", signum)
            stop_event.set()
            outbox_wake.set()

        for sig in (signal.SIGTERM, signal.SIGINT):
            prev_handlers[sig] = signal.getsignal(sig)
            signal.signal(sig, _handle_signal)

    # 先完成启动对账再启动后台线程,消除并发初始化竞争
    _startup_reconcile_and_log(co, utcnow_iso())

    def poll():
        while not stop_event.is_set():
            outbox_wake.clear()
            try:
                # process_due_outbox 内部只在 DB 短事务持 poll_lock;发送在锁外。
                co.process_due_outbox()
            except Exception:  # noqa: BLE001
                logger.exception("outbox 推进异常(继续)")
            if stop_event.is_set():
                break
            outbox_wake.wait(POLL_INTERVAL_SECONDS)

    poll_thread = threading.Thread(target=poll, daemon=True)
    poll_thread.start()
    watchdog_stop = threading.Event()
    watchdog_thread = threading.Thread(
        target=_watchdog_loop, args=(co, watchdog_stop), daemon=True
    )
    watchdog_thread.start()
    server = ThreadingHTTPServer((host, port), make_handler(
        co, poll_lock, verdict=verdict, wake_outbox=outbox_wake.set,
    ))
    if ready:
        ready(server.server_address[1])

    def stop_server():
        stop_event.wait()
        server.shutdown()

    threading.Thread(target=stop_server, daemon=True).start()
    print(f"sa-coordinator serving on {host}:{port} (db={db_path})", flush=True)
    try:
        server.serve_forever()
    finally:
        stop_event.set()
        outbox_wake.set()
        watchdog_stop.set()
        server.server_close()
        poll_thread.join(timeout=10)
        watchdog_thread.join(timeout=2)
        conn.close()
        for sig, prev in prev_handlers.items():
            signal.signal(sig, prev)
        release_lock(lock_fd)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="services.coordinator")
    parser.add_argument("--db", default=DEFAULT_DB_PATH)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init-db")
    p_serve = sub.add_parser("serve")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8787)
    p_serve.add_argument("--require-auth", action="store_true",
                         help="强制要求配置 SA_CONTROL_TOKEN 与 SA_WORKER_TOKEN")
    sub.add_parser("once")
    args = parser.parse_args(argv)

    if args.cmd == "init-db":
        conn = db.connect(args.db)
        db.init_schema(conn)
        db.seed_task_types(conn)
        print(f"initialized {args.db}")
    elif args.cmd == "serve":
        serve(args.host, args.port, args.db, require_auth=args.require_auth)
    elif args.cmd == "once":
        lock_path = os.path.join(os.path.dirname(args.db) or ".", "coordinator.lock")
        lock_fd = acquire_lock(lock_path)
        try:
            conn = db.connect(args.db)
            db.init_schema(conn)
            db.seed_task_types(conn)
            co = Coordinator(conn, LarkCliSender(), probe=LarkCliMsgProbe())
            report = reconcile(conn, co.sender, now=utcnow_iso(), co=co)
            conn.close()
        finally:
            release_lock(lock_fd)
        print(json.dumps({
            "non_terminal": report.non_terminal,
            "resent": report.resent,
            "stuck": report.stuck,
        }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
