"""Phase 1-3 重构验收回归测试:覆盖 14 项 P0/P1/P2 修复与故障注入。"""

import concurrent.futures
import importlib.machinery
import importlib.util
import io
import json
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from services.coordinator import db, outbox
from services.coordinator.cli import LockHeld, acquire_lock, release_lock, serve_in_thread
from services.coordinator.coordinator import Coordinator
from services.coordinator.llm import DeepSeekVerdict
from services.coordinator.reconciler import reconcile
from services.coordinator.registry import get_task
from services.coordinator.sender import AmbiguousSendError, LarkCliMsgProbe, SendError
from tests.test_coordinator import FakeSender
from tests.test_fastpath_inbox import CLEAR_RD, FakeVerdict, _event
from tools import comment_watcher as cw
from tools import im_watcher as iw


def _http(url, method, path, body=None, headers=None, timeout=5):
    req_headers = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url + path, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def _make_server(tmp_path, *, verdict=None, configure_dev=False,
                 control_token=None, worker_token=None):
    conn = db.connect(str(tmp_path / "tasks.db"))
    db.init_schema(conn)
    db.seed_task_types(conn)
    conn.execute("UPDATE task_types SET group_chat_id='oc_rd' WHERE type_code='RD'")
    if configure_dev:
        conn.execute("UPDATE task_types SET group_chat_id='oc_dev' WHERE type_code='DEV'")
    conn.commit()
    sender = FakeSender()
    co = Coordinator(conn, sender)
    wakes = []
    holder = {}
    v = verdict or FakeVerdict()
    th = serve_in_thread(
        co, port=0, ready=lambda p: holder.__setitem__("p", p),
        verdict=v, wake_outbox=lambda: wakes.append(1),
        control_token=control_token, worker_token=worker_token,
    )
    return f"http://127.0.0.1:{holder['p']}", co, sender, v, wakes, th


# ==================== Phase 1 ====================


def test_p1_concurrent_threads_zero_sqlite_errors(tmp_path):
    """20 个并发线程混合打 /inbox、GET /tasks 与 process_due_outbox,零 SQLite 锁/事务异常。"""
    url, co, _, _, _, th = _make_server(tmp_path)
    errors = []
    try:
        def worker(i):
            try:
                if i % 3 == 0:
                    st, _ = _http(url, "POST", "/inbox", _event(f"om_conc_{i}", text=f"并发任务 {i}"))
                    assert st == 200
                elif i % 3 == 1:
                    st, _ = _http(url, "GET", "/tasks")
                    assert st == 200
                else:
                    co.process_due_outbox()
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            list(pool.map(worker, range(20)))
        assert errors == []
    finally:
        th.join(timeout=5)


def test_p1_im_watcher_idle_no_repeat_4xx_skip_and_thread_pruning(tmp_path):
    """空闲连续多轮不重投末条消息;409/422 跳过不阻塞;非活跃 thread 被淘汰。"""
    t0 = datetime.fromtimestamp(1_800_000_000, timezone.utc)
    iso = lambda s: datetime.fromtimestamp(1_800_000_000 + s, timezone.utc).isoformat()

    msg1 = {
        "message_id": "om_1", "msg_type": "text", "content": "任务一",
        "create_time": iso(10),
        "sender": {"sender_id": {"open_id": "ou_u"}, "sender_type": "user"},
        "deleted": False,
    }
    msg2 = {
        "message_id": "om_2", "msg_type": "text", "content": "任务二",
        "create_time": iso(11),
        "sender": {"sender_id": {"open_id": "ou_u"}, "sender_type": "user"},
        "deleted": False,
    }

    class Reader:
        def __init__(self):
            self.thread_calls = []

        def list_messages(self, chat_id, start, page_token=None):
            return {"messages": [msg1, msg2], "has_more": False}

        def list_thread_messages(self, thread_id, page_token=None):
            self.thread_calls.append(thread_id)
            return {"messages": [], "has_more": False}

        def get_message(self, message_id):
            if message_id == "om_2":
                return {"message_id": "om_2", "thread_id": "omt_active"}
            return {}

    reader = Reader()
    posted = []

    def post(ev):
        posted.append(ev["message_id"])
        if ev["message_id"] == "om_1":
            raise iw.PermanentInboxError("inbox HTTP 409")

    threads = {"omt_stale": "om_done_old"}
    recent = []
    # 第 1 轮:om_1 被 409 隔离跳过,om_2 正常受理;stale thread 被剪枝,om_2 通过 get_message 补齐 thread_id
    c1 = iw.sync_once(
        reader, post, chat_id="oc_c", start=iso(0), bot_ids=(),
        round_started=iso(20), threads=threads, recent_ids=recent,
        active_roots={"om_2"},
    )
    assert posted == ["om_1", "om_2"]
    assert "omt_stale" not in threads
    assert threads == {"omt_active": "om_2"}
    assert "omt_stale" not in reader.thread_calls

    # 连续 5 轮空闲:不再重复 POST om_1/om_2,且游标平稳推进
    cursor = c1
    for step in range(1, 6):
        cursor = iw.sync_once(
            reader, post, chat_id="oc_c", start=cursor, bot_ids=(),
            round_started=iso(20 + step * 10), threads=threads, recent_ids=recent,
            active_roots={"om_2"},
        )
    assert posted == ["om_1", "om_2"]
    assert cursor == iso(68)


def test_p1_llm_truncates_overlong_title_and_supports_dynamic_types(monkeypatch):
    """超 60 字标题安全截断不抛 503;支持动态任务类型。"""
    long_title = "测" * 80

    class Resp:
        def __init__(self, content):
            self.payload = json.dumps({"choices": [{"message": {"content": json.dumps(content)}}]}).encode()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return self.payload

    captured = {}

    def opener(req, timeout):
        captured["body"] = json.loads(req.data)
        return Resp({"ambiguous": False, "task_type": "OPS", "title": long_title})

    client = DeepSeekVerdict(base_url="https://api.example.com", key="k", opener=opener)
    verdict = client.decide(
        mode="task", context="排查告警",
        task_types=[{"type_code": "OPS", "name": "运维排障"}],
    )
    assert verdict["task_type"] == "OPS"
    assert len(verdict["title"]) == 60
    assert "OPS=运维排障" in captured["body"]["messages"][0]["content"]


def test_p1_reconcile_backfills_confirmed_running_dispatch_and_dlq(tmp_path):
    """confirm_task 先置 running 后在 mark_sent→_post_send 崩溃可补写锚点;10 次失败转 dead。"""
    conn = db.connect(str(tmp_path / "t.db"))
    db.init_schema(conn)
    db.seed_task_types(conn)
    conn.execute("UPDATE task_types SET group_chat_id='oc_rd' WHERE type_code='RD'")
    conn.commit()
    sender = FakeSender()
    co = Coordinator(conn, sender)
    r = co.ingest_task(event_id="ev_1", message_id="om_1", text="t",
                       task_type="RD", title="T", thread_chat_id="oc_r")
    from services.coordinator.registry import cas_update
    cas_update(conn, r.taskid, get_task(conn, r.taskid).version, status="awaiting_go")
    co.confirm_task(r.taskid)
    assert get_task(conn, r.taskid).status == "running"
    assert get_task(conn, r.taskid).topic_root_msg_id is None
    # 模拟 mark_sent 后、_post_send 前崩溃
    oid = conn.execute("SELECT id FROM outbox WHERE kind='dispatch'").fetchone()[0]
    outbox.mark_sent(conn, oid, sent_msg_id="om_seed_99")
    reconcile(conn, sender, now="2999-01-01T00:00:00", co=co)
    t = get_task(conn, r.taskid)
    assert t.topic_root_msg_id == "om_seed_99"
    assert t.group_chat_id == "oc_rd"

    # Outbox 连续确定失败 10 次进入 dead 死信,并支持人工 revive_dead
    oid2 = outbox.enqueue(conn, taskid=r.taskid, kind="relay",
                          payload={"chat_id": "oc_r", "root": "om_1", "text": "x"})
    for i in range(outbox.MAX_ATTEMPTS):
        outbox.mark_failed_attempt(conn, oid2, next_retry_at="2026-01-01T00:00:00",
                                   error=f"err-{i}")
    row = conn.execute("SELECT status, attempts, last_error FROM outbox WHERE id=?", (oid2,)).fetchone()
    assert row["status"] == "dead" and row["attempts"] == outbox.MAX_ATTEMPTS
    assert row["last_error"] == f"err-{outbox.MAX_ATTEMPTS - 1}"
    assert outbox.pending_due(conn, now="2999-01-01T00:00:00") == []
    assert outbox.revive_dead(conn, oid2) is True
    assert len(outbox.pending_due(conn, now="2999-01-01T00:00:00")) == 1


def test_p1_flock_lock_release_and_reacquire(tmp_path):
    lock_file = str(tmp_path / "coordinator.lock")
    fd = acquire_lock(lock_file)
    with pytest.raises(LockHeld):
        acquire_lock(lock_file)
    release_lock(fd)
    fd2 = acquire_lock(lock_file)
    release_lock(fd2)


# ==================== Phase 2 ====================


def test_p2_report_persists_docs_and_comment_watcher_http_sink_e2e(tmp_path):
    """RD 自动派单 → completed 带文档进入 awaiting_user_review → HttpCommentSink 通知工场 → 验收 done。"""
    url, co, sender, _, wakes, th = _make_server(tmp_path, verdict=FakeVerdict([CLEAR_RD]))
    try:
        _, created = _http(url, "POST", "/inbox", _event("om_r1", text="调研缓存"))
        taskid = created["taskid"]
        assert created["state"] == "running"  # RD 自动派单,无需开工
        co.process_due_outbox()

        st, _ = _http(url, "POST", "/report", {
            "event_id": "ev_rep_1", "taskid": taskid, "outcome": "completed",
            "phase": "designing", "source_msg_id": "om_w", "doc_version": "1",
            "payload": {
                "summary": "方案定稿",
                "doc_links": ["https://my.feishu.cn/docx/DocToken123?from=copylink",
                              "https://my.feishu.cn/wiki/WikiTok456/"],
                "repo_commit": "abc1234",
                "worktree": "tasks/20261129-001",
            },
        })
        assert st == 200
        co.process_due_outbox()
        task = get_task(co.conn, taskid)
        assert task.status == "awaiting_user_review"
        assert task.doc_links == [
            "https://my.feishu.cn/docx/DocToken123?from=copylink",
            "https://my.feishu.cn/wiki/WikiTok456/",
        ]
        assert task.repo_commit == "abc1234"
        assert task.worktree == "tasks/20261129-001"

        # HttpCommentSink 通过 HTTP 发现文档(含 query 与 wiki 类型)并提交 /notify
        sink = cw.HttpCommentSink(url)
        docs_fn = cw.build_docs_fn(sink, ("ou_bot",))
        targets = docs_fn()
        assert [(d["doc_token"], d["doc_type"]) for d in targets] == [
            ("DocToken123", "docx"), ("WikiTok456", "wiki"),
        ]

        class FlakyMultiDocReader:
            def list_comments(self, doc_token, page_token=None, doc_type="docx"):
                if doc_token == "DocToken123":
                    raise RuntimeError("403 forbidden")
                return {"data": {"items": [{
                    "comment_id": "c_wiki", "user_id": "ou_elio",
                    "content": "wiki 评论请补充", "update_time": "t1",
                }], "has_more": False}}

            def get_comment(self, doc_token, comment_id, page_token=None, doc_type="docx"):
                return {"replies": [], "is_solved": False, "reactions": []}

        # 单篇文档报错不饿死第二篇文档
        wakes_before = len(wakes)
        cw.watch_loop(
            sink, FlakyMultiDocReader(), docs_fn, active_interval=0, idle_interval=0,
            stop=threading.Event(), max_rounds=lambda: 0,
        )
        assert len(wakes) > wakes_before
        co.process_due_outbox()
        assert any("wiki 评论请补充" in r["text"] for r in sender.replies)

        # 用户在 thread A 回复「验收」进入终态 done
        st, acc = _http(url, "POST", "/inbox", _event("om_acc", "om_r1", "验收"))
        assert st == 200 and acc["action"] == "accept" and acc["state"] == "done"
        assert get_task(co.conn, taskid).status == "done"
    finally:
        th.join(timeout=5)


def test_p2_escalated_disputes_and_decision_via_fastpath_and_http(tmp_path):
    """escalated 渲染 disputes 卡片;thread A 回复拍板经 Fastpath 转发至工场;POST /decision 幂等。"""
    url, co, sender, _, _, th = _make_server(tmp_path, verdict=FakeVerdict([CLEAR_RD]))
    try:
        _, created = _http(url, "POST", "/inbox", _event("om_e1", text="调研重试"))
        taskid = created["taskid"]
        assert created["state"] == "running"  # RD 自动派单
        co.process_due_outbox()

        _http(url, "POST", "/report", {
            "event_id": "ev_esc_1", "taskid": taskid, "outcome": "escalated",
            "phase": "reviewing", "source_msg_id": "om_w", "doc_version": "2",
            "payload": {
                "summary": "超时策略分歧",
                "disputes": [{
                    "viewpoint_a": "固定 60s", "viewpoint_b": "指数退避",
                    "evidence": "压测数据", "impact": "下游雪崩风险", "suggestion": "选 B",
                }],
            },
        })
        co.process_due_outbox()
        assert get_task(co.conn, taskid).status == "awaiting_decision"
        assert "分歧清单" in sender.replies[-1]["text"]
        assert "指数退避" in sender.replies[-1]["text"]

        # 用户在 thread A 回复拍板
        st, dec = _http(url, "POST", "/inbox", _event("om_dec", "om_e1", "拍板选 B 指数退避"))
        assert st == 200 and dec["action"] == "decision" and dec["state"] == "running"
        co.process_due_outbox()
        assert any(r["chat_id"] == "oc_rd" and "拍板选 B 指数退避" in r["text"] for r in sender.replies)

        # 再次 escalated 验证 HTTP POST /decision 幂等
        _http(url, "POST", "/report", {
            "event_id": "ev_esc_2", "taskid": taskid, "outcome": "escalated",
            "phase": "reviewing", "source_msg_id": "om_w2", "doc_version": "3",
        })
        co.process_due_outbox()
        st1, b1 = _http(url, "POST", "/decision", {
            "taskid": taskid, "decision": "继续方案 C", "message_id": "om_d2",
        })
        st2, b2 = _http(url, "POST", "/decision", {
            "taskid": taskid, "decision": "继续方案 C", "message_id": "om_d2",
        })
        assert st1 == 200 and b1["duplicate"] is False
        assert st2 == 200 and b2["duplicate"] is True
    finally:
        th.join(timeout=5)


def test_p2_no_fake_get_on_running_and_dev_derivation_and_unconfigured_group(tmp_path):
    """running 消息不贴假 Get 并回状态提示;RD 完成后回「开始实现」派生独立 DEV 任务;未配群不 409 死锁。"""
    verdict = FakeVerdict([
        CLEAR_RD,
        {"ambiguous": False, "task_type": "DEV", "title": "开发未配群测试"},
    ])
    url, co, sender, _, _, th = _make_server(tmp_path, verdict=verdict, configure_dev=False)
    try:
        # 1) 未配群 DEV 不返 409 阻塞 im_watcher,而是转 clarifying 给明确提示
        _, t1 = _http(url, "POST", "/inbox", _event("om_rd1", text="调研 A"))
        st_dev, b_dev = _http(url, "POST", "/inbox", _event("om_dev_unconf", text="开发 B"))
        assert st_dev == 200 and b_dev["state"] == "clarifying"
        co.process_due_outbox()
        assert any("尚未配置" in r["text"] for r in sender.replies)

        # 2) RD 已自动派单(running),发噪音消息不贴假 Get,并收到状态说明
        co.process_due_outbox()
        reactions_before = len(sender.reactions)
        st_run, b_run = _http(url, "POST", "/inbox", _event("om_noise", "om_rd1", "进度怎么样"))
        assert st_run == 200 and b_run["action"] == "get"
        assert len(sender.reactions) == reactions_before  # 未贴假 Get
        co.process_due_outbox()
        assert any("正在工场执行中" in r["text"] for r in sender.replies)

        # 3) 配置 DEV 群后,RD 完成后回「开始实现」派生独立 DEV 子任务
        with co.db_lock:
            co.conn.execute("UPDATE task_types SET group_chat_id='oc_dev' WHERE type_code='DEV'")
            co.conn.commit()
        _http(url, "POST", "/report", {
            "event_id": "ev_rd_done", "taskid": t1["taskid"], "outcome": "completed",
            "phase": "designing", "source_msg_id": "om_w", "doc_version": "1",
            "payload": {"summary": "完成", "doc_links": ["https://my.feishu.cn/docx/Plan1"]},
        })
        co.process_due_outbox()
        st_d, b_d = _http(url, "POST", "/inbox", _event("om_start_dev", "om_rd1", "开始实现"))
        assert st_d == 200 and b_d["action"] == "derive_dev"
        child_id = b_d["taskid"]
        assert b_d["parent_task_id"] == t1["taskid"]
        assert get_task(co.conn, t1["taskid"]).status == "done"
        co.process_due_outbox()
        child = get_task(co.conn, child_id)
        assert child.type == "DEV" and child.parent_task_id == t1["taskid"]
        assert child.doc_links == ["https://my.feishu.cn/docx/Plan1"]
        assert child.thread_a_msg_id is not None and child.thread_a_msg_id != "om_rd1"
    finally:
        th.join(timeout=5)


def test_p2_clarified_endpoint_new_task_no_fake_root_id(tmp_path):
    """/clarified is_new_task=True 不再写入伪造字符串 clarify-answer:... 作为 thread_a_msg_id。"""
    url, co, _, _, _, th = _make_server(tmp_path)
    try:
        r = co.ingest_task(event_id="ev_c", message_id="om_c", text="模糊",
                           task_type="RD", title="模糊", thread_chat_id="oc_r")
        co.set_clarifying(r.taskid, "请问目标?")
        st, body = _http(url, "POST", "/clarified", {
            "taskid": r.taskid, "answer": "全新需求", "is_new_task": True,
            "message_id": "om_new_m", "chat_id": "oc_r", "root_msg_id": "om_real_root",
        })
        assert st == 200
        new_task = get_task(co.conn, body["new_taskid"])
        assert new_task.thread_a_msg_id == "om_real_root"
        assert not (new_task.thread_a_msg_id or "").startswith("clarify-answer:")
    finally:
        th.join(timeout=5)


# ==================== Phase 3 ====================


def test_p3_dual_token_auth_and_body_size_limit(tmp_path):
    """无 Token→401;Worker 调控制端点→403;Control 全通;超 1 MiB→413。"""
    url, co, _, _, _, th = _make_server(
        tmp_path, control_token="ctrl-secret", worker_token="work-secret",
    )
    try:
        # /healthz 公开
        assert _http(url, "GET", "/healthz")[0] == 200
        # 无 Token → 401
        assert _http(url, "GET", "/tasks")[0] == 401
        assert _http(url, "POST", "/inbox", _event())[0] == 401
        # Worker Token:允许 GET /tasks、GET /types、POST /report;禁止 /confirm、/inbox、POST /types
        w_hdr = {"Authorization": "Bearer work-secret"}
        c_hdr = {"Authorization": "Bearer ctrl-secret"}
        assert _http(url, "GET", "/tasks", headers=w_hdr)[0] == 200
        assert _http(url, "GET", "/types", headers=w_hdr)[0] == 200
        assert _http(url, "POST", "/confirm", {"taskid": "x"}, headers=w_hdr)[0] == 403
        assert _http(url, "POST", "/inbox", _event(), headers=w_hdr)[0] == 403
        assert _http(url, "POST", "/types", {"action": "set-group"}, headers=w_hdr)[0] == 403
        assert _http(url, "GET", "/threads/active", headers=w_hdr)[0] == 403
        # Control Token 全通
        assert _http(url, "GET", "/threads/active", headers=c_hdr)[0] == 200
        st, body = _http(url, "POST", "/inbox", _event("om_auth"), headers=c_hdr)
        assert st == 200 and body["taskid"]
        # 超大请求体 → 413(用 Content-Length 声明超限,服务端应立即拒绝不读爆内存)
        import http.client
        from urllib.parse import urlparse
        parsed = urlparse(url)
        conn_http = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
        conn_http.putrequest("POST", "/inbox")
        conn_http.putheader("Authorization", "Bearer ctrl-secret")
        conn_http.putheader("Content-Type", "application/json")
        conn_http.putheader("Content-Length", str(1_048_576 + 10))
        conn_http.endheaders()
        resp = conn_http.getresponse()
        assert resp.status == 413
        conn_http.close()
    finally:
        th.join(timeout=5)


def test_p3_task_show_single_done_task_and_types_http(tmp_path, capsys):
    """GET /tasks?taskid=... 返回含 done 在内的单任务详情;sactl types HTTP 模式可用。"""
    url, co, _, _, _, th = _make_server(tmp_path)
    try:
        r = co.ingest_task(event_id="ev_t", message_id="om_t", text="t",
                           task_type="RD", title="已完结任务", thread_chat_id="oc_r")
        co.dispatch(r.taskid, seed_text="s", mentions=("design",))
        co.process_due_outbox()
        co.handle_report({
            "event_id": "ev_done", "taskid": r.taskid, "outcome": "completed",
            "phase": "designing", "source_msg_id": "om_w", "doc_version": "1",
        })
        co.process_due_outbox()
        assert get_task(co.conn, r.taskid).status == "done"

        st, detail = _http(url, "GET", f"/tasks?taskid={r.taskid}")
        assert st == 200
        assert detail["task"]["taskid"] == r.taskid
        assert detail["task"]["status"] == "done"
        assert _http(url, "GET", "/tasks?taskid=20990101-999")[0] == 404

        # sactl types HTTP 模式
        spec = importlib.util.spec_from_file_location(
            "sactl_p3", "tools/sactl",
            loader=importlib.machinery.SourceFileLoader("sactl_p3", "tools/sactl"),
        )
        sactl = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sactl)
        assert sactl.main(["types", "set-group", "DEV", "oc_dev_http", "--url", url]) == 0
        capsys.readouterr()
        assert sactl.main(["types", "show", "--url", url]) == 0
        types_out = json.loads(capsys.readouterr().out)
        assert next(x for x in types_out if x["type_code"] == "DEV")["group_chat_id"] == "oc_dev_http"
    finally:
        th.join(timeout=5)


def test_p3_lark_cli_msg_probe_reconciles_dispatch_and_relay(monkeypatch, tmp_path):
    """LarkCliMsgProbe 可对 dispatch 与 relay 的 needs_reconcile 行完成自动对账。"""
    def fake_run(argv, **kw):
        if "/open-apis/im/v1/messages/om_root" in argv:
            out = {"ok": True, "data": {"items": [{"message_id": "om_root", "thread_id": "omt_r1"}]}}
        else:
            params = json.loads(argv[argv.index("--params") + 1])
            if params["container_id_type"] == "chat":
                out = {"ok": True, "data": {"items": [{
                    "message_id": "om_found_seed",
                    "body": {"content": json.dumps({"text": "[20261129-001] 标题"})},
                    "sender": {"sender_type": "app"},
                }]}}
            else:
                out = {"ok": True, "data": {"items": [{
                    "message_id": "om_found_relay",
                    "body": {"content": json.dumps({"text": "任务 [20261129-001] completed: 方案完成"})},
                    "sender": {"sender_type": "app"},
                }]}}
        return SimpleNamespace(returncode=0, stdout=json.dumps(out), stderr="")

    monkeypatch.setattr("services.coordinator.sender.subprocess.run", fake_run)
    probe = LarkCliMsgProbe()
    assert probe.find_sent("dispatch", {"chat_id": "oc_g"}, "20261129-001") == "om_found_seed"
    assert probe.find_sent(
        "relay", {"root": "om_root", "text": "任务 [20261129-001] completed: 方案完成"},
        "20261129-001",
    ) == "om_found_relay"


def test_rd_rs_auto_dispatch_and_completed_rd_go_spawns_independent_dev(tmp_path):
    """RD/RS 路由后直接自动派单;DEV 需回开工;RD 完成后回「开工」创建独立 DEV 任务并派单。"""
    verdict = FakeVerdict([
        {"ambiguous": False, "task_type": "RS", "title": "行业全员邮件解读"},
        CLEAR_RD,
        {"ambiguous": False, "task_type": "DEV", "title": "直接发起开发"},
    ])
    url, co, sender, _, _, th = _make_server(tmp_path, verdict=verdict, configure_dev=True)
    with co.db_lock:
        co.conn.execute("UPDATE task_types SET group_chat_id='oc_rs' WHERE type_code='RS'")
        co.conn.commit()
    try:
        # 1) RS 自动派单
        st_rs, b_rs = _http(url, "POST", "/inbox", _event("om_rs", text="解读全员邮件"))
        assert st_rs == 200 and b_rs["state"] == "running"
        co.process_due_outbox()
        assert any(s["chat_id"] == "oc_rs" for s in sender.seed_calls)

        # 2) RD 自动派单 → 完成后在调研话题回「开工」→ 创建独立 DEV 任务并立即派单开发工场
        st_rd, b_rd = _http(url, "POST", "/inbox", _event("om_rd", text="调研缓存方案"))
        assert st_rd == 200 and b_rd["state"] == "running"
        rd_id = b_rd["taskid"]
        co.process_due_outbox()
        _http(url, "POST", "/report", {
            "event_id": "ev_rd_fin", "taskid": rd_id, "outcome": "completed",
            "phase": "designing", "source_msg_id": "om_w", "doc_version": "1",
            "payload": {"summary": "方案定稿", "doc_links": ["https://my.feishu.cn/docx/RDPlan"]},
        })
        co.process_due_outbox()
        assert get_task(co.conn, rd_id).status == "awaiting_user_review"
        assert "回「开工」将创建独立开发任务" in sender.replies[-1]["text"]

        st_go, b_go = _http(url, "POST", "/inbox", _event("om_rd_go", "om_rd", "开工"))
        assert st_go == 200 and b_go["action"] == "derive_dev_go" and b_go["state"] == "running"
        dev_id = b_go["taskid"]
        assert dev_id != rd_id and b_go["parent_task_id"] == rd_id
        assert get_task(co.conn, rd_id).status == "done"
        co.process_due_outbox()
        dev_task = get_task(co.conn, dev_id)
        assert dev_task.type == "DEV" and dev_task.status == "running"
        assert dev_task.parent_task_id == rd_id
        assert dev_task.doc_links == ["https://my.feishu.cn/docx/RDPlan"]
        assert dev_task.thread_a_msg_id is not None and dev_task.thread_a_msg_id != "om_rd"
        assert any(s["chat_id"] == "oc_dev" and dev_id in s["text"] for s in sender.seed_calls)

        # 3) 直接发起 DEV 仍停 awaiting_go,未派单
        st_d, b_d = _http(url, "POST", "/inbox", _event("om_dev_direct", text="开发新模块"))
        assert st_d == 200 and b_d["state"] == "awaiting_go"
        assert not any(b_d["taskid"] in s["text"] for s in sender.seed_calls)
    finally:
        th.join(timeout=5)
