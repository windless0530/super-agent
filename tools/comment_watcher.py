#!/usr/bin/env python3
"""评论 watcher:文档评论事件不可用时的轮询降级(P0 探针失败才启用)。

依据:落地方案 v1.2「文档评论回路」(D5)与 P0 第 8 项:
- 完整处理评论分页与 reply_list 分页,读取 reaction 与 is_solved;
- 以 (reply_id, 内容+update_time hash) 去重,重复评论不重复唤醒;
- 过滤责任 bot 自己的回复,防止自回复死循环;
- 活动/空闲分频 + 失败退避,单轮异常不退出。
"""

import hashlib
import json
import logging
import os
import shlex
import subprocess
import threading
import urllib.error
import urllib.request
from typing import Callable, Protocol, runtime_checkable
from urllib.parse import urlparse

import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services.coordinator import outbox  # noqa: E402
from services.coordinator.registry import get_task  # noqa: E402

logger = logging.getLogger("comment_watcher")

DEFAULT_LIST_CMD = (
    "lark-cli drive +list-comments --token {doc_token} --type {doc_type} "
    "--solved-status all --need-reaction --as bot {page_token_arg}"
)
DEFAULT_GET_CMD = (
    "lark-cli drive +list-replies --token {doc_token} --type {doc_type} "
    "--comment-id {comment_id} --need-reaction --as bot {page_token_arg}"
)


def parse_doc_link(link: str) -> tuple[str, str]:
    """从飞书文档 URL 或裸 token 提取 (doc_token, doc_type);兼容 query 与末尾斜杠。"""
    raw = (link or "").strip()
    if "://" in raw:
        path = urlparse(raw).path.rstrip("/")
        parts = [p for p in path.split("/") if p]
        token = parts[-1] if parts else ""
        doc_type = "docx"
        if len(parts) >= 2 and parts[-2] in ("docx", "doc", "wiki", "sheet", "sheets", "slides", "file"):
            doc_type = "sheet" if parts[-2] == "sheets" else parts[-2]
        return token, doc_type
    return raw.split("?", 1)[0].rstrip("/").rsplit("/", 1)[-1], "docx"


def dedup_key(reply_id: str, content: str, update_time: str) -> tuple[str, str]:
    """(reply_id, sha256(content+update_time) 前 16 位)。"""
    h = hashlib.sha256((content + update_time).encode("utf-8")).hexdigest()[:16]
    return reply_id, h


@runtime_checkable
class CommentReader(Protocol):
    def list_comments(self, doc_token: str, page_token: str | None = None) -> dict: ...

    def get_comment(self, doc_token: str, comment_id: str,
                    page_token: str | None = None) -> dict: ...


def _page_token_arg(page_token: str | None) -> str:
    """渲染为 `--page-token xxx` 或空串(空串元素稍后过滤)。"""
    return f"--page-token {shlex.quote(page_token)}" if page_token else ""


def _content_text(content) -> str:
    """Drive 实际返回 content.elements;统一成通知用的纯文本。"""
    if isinstance(content, str):
        return content
    if not isinstance(content, dict):
        return ""
    texts = []
    for element in content.get("elements", []):
        if not isinstance(element, dict):
            continue
        text_run = element.get("text_run")
        if isinstance(text_run, dict):
            texts.append(str(text_run.get("text", "")))
        elif element.get("type") == "text":
            texts.append(str(element.get("text", "")))
    return "".join(texts)


def _normalize_reactions(reply: dict) -> list[dict]:
    """聚合 reaction 展开成用户级记录;count=0 是删除残留,忽略。"""
    out = []
    for reaction in reply.get("reactions", []) or []:
        if int(reaction.get("count", 0)) <= 0:
            continue
        for user_id in reaction.get("ahead_users", []) or []:
            out.append({
                "emoji_type": reaction.get("reaction_key", reaction.get("emoji_type")),
                "user_id": user_id,
                "reply_id": reply.get("reply_id"),
            })
    return out


def _normalize_reply(reply: dict) -> dict:
    out = dict(reply)
    out["content"] = _content_text(reply.get("content"))
    out["update_time"] = str(reply.get("update_time", ""))
    return out


def _normalize_comment(item: dict) -> dict:
    """根回复即评论正文;提到 item 层,避免同步时根评论为空。"""
    out = dict(item)
    replies = (item.get("reply_list") or {}).get("replies", []) or []
    root = replies[0] if replies else {}
    out["content"] = _content_text(root.get("content", item.get("content", "")))
    out["user_id"] = root.get("user_id", item.get("user_id", ""))
    out["update_time"] = str(root.get("update_time", item.get("update_time", "")))
    out["reactions"] = _normalize_reactions(root)
    return out


class LarkCliCommentReader:
    """经 lark-cli 读取评论;命令模板可用环境变量覆盖(P0 现场校准)。

    分页:list/get 均带 {page_token_arg} 占位,渲染为 --page-token <t>
    或空;调用方按返回的 has_more/page_token 逐页展开。
    """

    def _run(self, template_env: str, default: str, **kw) -> dict:
        template = os.environ.get(template_env, default)
        argv = [a for a in shlex.split(template.format(**kw)) if a]
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=30)
        if proc.returncode != 0:
            raise RuntimeError(f"评论读取失败: {proc.stderr[:200]}")
        return json.loads(proc.stdout)

    def list_comments(self, doc_token: str, page_token: str | None = None,
                      doc_type: str = "docx") -> dict:
        raw = self._run(
            "SA_COMMENT_LIST_CMD", DEFAULT_LIST_CMD,
            doc_token=shlex.quote(doc_token),
            doc_type=shlex.quote(doc_type),
            page_token_arg=_page_token_arg(page_token),
        )
        data = raw.get("data", raw)
        return {**raw, "data": {
            **data, "items": [_normalize_comment(i) for i in data.get("items", [])]
        }}

    def get_comment(self, doc_token: str, comment_id: str,
                    page_token: str | None = None, doc_type: str = "docx") -> dict:
        raw = self._run(
            "SA_COMMENT_GET_CMD", DEFAULT_GET_CMD,
            doc_token=shlex.quote(doc_token),
            doc_type=shlex.quote(doc_type),
            comment_id=shlex.quote(comment_id),
            page_token_arg=_page_token_arg(page_token),
        )
        data = raw.get("data", raw)
        items = data.get("items", [])
        # 只有第一页 items[0] 是根回复;根评论已由 list_comments 处理。
        replies = items[1:] if page_token is None else items
        reactions = []
        for reply in items:
            reactions.extend(_normalize_reactions(reply))
        return {
            "replies": [_normalize_reply(r) for r in replies],
            "reactions": reactions,
            "has_more": data.get("has_more", False),
            "page_token": data.get("page_token"),
        }


def _seen(conn, key: tuple[str, str, str]) -> bool:
    row = conn.execute(
        "SELECT 1 FROM comment_inbox WHERE reply_id=? AND content_hash=? AND kind=?",
        key,
    ).fetchone()
    return row is not None


def _record(conn, key: tuple[str, str, str], doc_token: str, taskid: str,
            payload: dict, *, commit: bool = True) -> bool:
    cur = conn.execute(
        "INSERT OR IGNORE INTO comment_inbox"
        " (reply_id, content_hash, kind, taskid, doc_token, payload, first_seen_at)"
        " VALUES (?,?,?,?,?,?,datetime('now'))",
        (*key, taskid, doc_token, json.dumps(payload, ensure_ascii=False)),
    )
    if commit:
        conn.commit()
    return cur.rowcount == 1


def _emit_notify(conn, taskid: str, text: str, *, commit: bool = True) -> bool:
    task = get_task(conn, taskid)
    if task is None or not task.group_chat_id or not task.topic_root_msg_id:
        logger.warning("任务 %s 无话题锚点,notify 未入队", taskid)
        return False
    outbox.enqueue(
        conn, taskid=taskid, kind="notify",
        payload={
            "chat_id": task.group_chat_id,
            "root": task.topic_root_msg_id,
            "text": text,
            "mentions": [task.active_role] if task.active_role else [],
        },
        commit=commit,
    )
    return True


def _record_and_notify(conn, key: tuple[str, str, str], doc_token: str,
                       taskid: str, payload: dict, notify_text: str | None) -> bool:
    """单事务原子写入 comment_inbox + outbox(notify),消除崩溃丢通知窗口。"""
    if hasattr(conn, "post_notify"):
        resp = conn.post_notify({
            "taskid": taskid, "doc_token": doc_token,
            "reply_id": key[0], "content_hash": key[1], "kind": key[2],
            "payload": payload, "notify_text": notify_text or "",
        })
        return bool(resp.get("notified"))
    if _seen(conn, key):
        return False
    try:
        inserted = _record(conn, key, doc_token, taskid, payload, commit=False)
        notified = False
        if inserted and notify_text:
            notified = _emit_notify(conn, taskid, notify_text, commit=False)
        conn.commit()
        return notified
    except Exception:
        conn.rollback()
        raise


class HttpCommentSink:
    """单写者模式:经 coordinator HTTP 接口查活跃文档并原子提交评论通知。"""

    def __init__(self, base_url: str, token: str | None = None):
        self.base_url = base_url.rstrip("/")
        self.token = token if token is not None else os.environ.get("SA_CONTROL_TOKEN", "")

    def _headers(self, content_type: str | None = None) -> dict[str, str]:
        h: dict[str, str] = {}
        if content_type:
            h["Content-Type"] = content_type
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        return h

    def list_doc_tasks(self) -> list[dict]:
        req = urllib.request.Request(
            self.base_url + "/tasks?has_docs=1", headers=self._headers(), method="GET",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = json.loads(resp.read() or b"{}")
        return list(body.get("tasks") or [])

    def post_notify(self, event: dict) -> dict:
        req = urllib.request.Request(
            self.base_url + "/notify",
            data=json.dumps(event, ensure_ascii=False).encode(),
            headers=self._headers("application/json"), method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read() or b"{}")


def _comment_signature(item: dict) -> tuple:
    """评论级变化信号:list 载荷里能看到的全部会变字段。

    含卡片本体(update_time/is_solved/solver/作者)、卡片 reaction 数、
    内嵌回复的 (reply_id, update_time, reaction 数)。编辑、新回复、
    解决状态、点赞任一变化都会改变签名。
    """
    replies = (item.get("reply_list") or {}).get("replies", []) or []
    return (
        item.get("comment_id"),
        str(item.get("update_time") or ""),
        item.get("is_solved"),
        item.get("solver_user_id"),
        item.get("user_id"),
        len(item.get("reactions", []) or []),
        tuple(
            (r.get("reply_id"), str(r.get("update_time") or ""),
             len(r.get("reactions") or []))
            for r in replies
        ),
    )


def _call_list(reader: CommentReader, doc_token: str, page_token: str | None, doc_type: str) -> dict:
    try:
        return reader.list_comments(doc_token, page_token, doc_type=doc_type)  # type: ignore[call-arg]
    except TypeError:
        return reader.list_comments(doc_token, page_token)


def _call_get(reader: CommentReader, doc_token: str, comment_id: str,
              page_token: str | None, doc_type: str) -> dict:
    try:
        return reader.get_comment(doc_token, comment_id, page_token, doc_type=doc_type)  # type: ignore[call-arg]
    except TypeError:
        return reader.get_comment(doc_token, comment_id, page_token)


def _walk_comments(reader: CommentReader, doc_token: str, state: dict | None = None,
                   doc_type: str = "docx"):
    """展开评论分页与每条评论的 reply 分页;返回 [(comment, replies, meta)]。

    state 非空时启用稳态跳过:签名与上轮一致且未标记截断的评论,
    不再调用 detail 接口(每轮 1 次 list 调用/文档)。
    detail 展开后发现比内嵌更多的回复 → 标记 unstable,永久展开。
    """
    results = []
    page_token = None
    while True:
        page = _call_list(reader, doc_token, page_token, doc_type)
        data = page.get("data", page)
        for item in data.get("items", []):
            cid = item["comment_id"]
            if state is not None:
                sig = _comment_signature(item)
                if (state.get("sigs", {}).get(cid) == sig
                        and cid not in state.get("unstable", set())):
                    continue
            replies, meta = _all_replies(reader, doc_token, item, doc_type=doc_type)
            if state is not None:
                state.setdefault("sigs", {})[cid] = sig
                embedded = len((item.get("reply_list") or {}).get("replies", []) or [])
                # 内嵌含根回复、detail 的 replies 不含根:detail 更多即截断。
                if len(replies) > max(embedded - 1, 0):
                    state.setdefault("unstable", set()).add(cid)
                else:
                    state.get("unstable", set()).discard(cid)
            results.append((item, replies, meta))
        if not data.get("has_more"):
            break
        page_token = data.get("page_token")
        if not page_token:
            break
    return results


def _all_replies(reader: CommentReader, doc_token: str, item: dict, doc_type: str = "docx"):
    """展开评论的 reply_list 分页;合并卡片与回复上的 reaction/is_solved。"""
    comment_id = item["comment_id"]
    replies = []
    meta = {
        "is_solved": item.get("is_solved"),
        "reactions": list(item.get("reactions", []) or []),
    }
    page_token = None
    while True:
        full = _call_get(reader, doc_token, comment_id, page_token, doc_type)
        replies.extend(full.get("replies", []))
        if meta["is_solved"] is None:
            meta["is_solved"] = full.get("is_solved")
        meta["reactions"].extend(full.get("reactions", []) or [])
        if not full.get("has_more"):
            break
        page_token = full.get("page_token")
        if not page_token:
            break
    return replies, meta


def sync_doc(
    conn,
    reader: CommentReader,
    *,
    doc_token: str,
    taskid: str,
    bot_ids: tuple[str, ...],
    state: dict | None = None,
    doc_type: str = "docx",
) -> int:
    """同步一篇文档的评论;返回新增 notify 条数(去重后用户侧新内容)。

    conn 可为 sqlite3.Connection(测试/本地兼容)或 HttpCommentSink(单写者生产形态)。
    """
    if not hasattr(conn, "post_notify"):
        task = get_task(conn, taskid)
        if task is None or not task.group_chat_id or not task.topic_root_msg_id:
            logger.warning("任务 %s 无话题锚点,本轮评论暂不同步", taskid)
            return 0
    notified = 0
    for item, replies, meta in _walk_comments(reader, doc_token, state, doc_type=doc_type):
        comment_id = item["comment_id"]
        author = item.get("user_id", "")
        content = item.get("content", "")
        update_time = item.get("update_time", "")
        if author not in bot_ids:
            key = (*dedup_key(comment_id, content, update_time), "comment")
            if _record_and_notify(
                conn, key, doc_token, taskid,
                {"user_id": author, "content": content},
                f"文档评论({author}): {content}",
            ):
                notified += 1
        for reply in replies:
            if reply.get("user_id", "") in bot_ids:
                continue
            key = (*dedup_key(reply["reply_id"], reply.get("content", ""),
                              reply.get("update_time", "")), "reply")
            if _record_and_notify(
                conn, key, doc_token, taskid,
                {"user_id": reply.get("user_id"), "content": reply.get("content")},
                f"评论回复({reply.get('user_id')}): {reply.get('content')}",
            ):
                notified += 1
        for reaction in meta.get("reactions", []):
            if str(reaction.get("user_id", "")) in bot_ids:
                continue
            rkey = (*dedup_key(
                reaction.get("reply_id") or comment_id,
                f"{reaction.get('user_id')}:{reaction.get('emoji_type')}",
                str(reaction.get("update_time", update_time))), "reaction")
            _record_and_notify(conn, rkey, doc_token, taskid, reaction, None)
        solved = meta.get("is_solved")
        if solved is not None:
            skey = (*dedup_key(comment_id, str(solved), update_time), "solved")
            _record_and_notify(conn, skey, doc_token, taskid, {"is_solved": solved}, None)
    return notified


def watch_loop(
    conn,
    reader: CommentReader,
    docs: Callable[[], list[dict]],
    *,
    active_interval: float = 3.0,
    idle_interval: float = 60.0,
    stop: threading.Event | None = None,
    max_rounds: Callable[[], int] | None = None,
) -> None:
    """活动/空闲分频轮询骨架:单篇文档异常隔离,不饿死其余文档。"""
    stop = stop or threading.Event()
    backoff = 1.0
    states: dict[str, dict] = {}
    while not stop.is_set():
        try:
            targets = docs()
            any_ok = not targets
            for d in targets:
                st = states.setdefault(
                    d["doc_token"], {"sigs": {}, "unstable": set()})
                try:
                    sync_doc(conn, reader, **d, state=st)
                    any_ok = True
                except Exception:  # noqa: BLE001 — 单文档故障隔离
                    logger.exception("评论轮询文档 %s(task=%s) 异常(跳过本篇)",
                                     d.get("doc_token"), d.get("taskid"))
            if any_ok:
                backoff = 1.0
                interval = active_interval if targets else idle_interval
            else:
                interval = backoff
                backoff = min(backoff * 2, 300.0)
        except Exception:  # noqa: BLE001
            logger.exception("评论轮询单轮异常(退避 %.1fs)", backoff)
            interval = backoff
            backoff = min(backoff * 2, 300.0)
        if max_rounds is not None and max_rounds() <= 0:
            break
        stop.wait(interval)


def build_docs_fn(conn, bot_ids: tuple[str, ...]):
    """构造 docs() 目标列表:非 done 且带文档链接的任务 × 其文档。"""

    def docs():
        if hasattr(conn, "list_doc_tasks"):
            out = []
            for t in conn.list_doc_tasks():
                if not t.get("group_chat_id") or not t.get("topic_root_msg_id"):
                    continue
                for link in (t.get("doc_links") or []):
                    token, dtype = parse_doc_link(link)
                    if token:
                        out.append({"doc_token": token, "doc_type": dtype,
                                    "taskid": t["taskid"], "bot_ids": bot_ids})
            return out
        rows = conn.execute(
            "SELECT t.taskid, t.doc_links FROM tasks t"
            " WHERE t.status != 'done' AND t.doc_links != '[]'"
        ).fetchall()
        out = []
        for r in rows:
            for link in json.loads(r[1]):
                token, dtype = parse_doc_link(link)
                if token:
                    out.append({"doc_token": token, "doc_type": dtype,
                                "taskid": r[0], "bot_ids": bot_ids})
        return out

    return docs


def main(argv=None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=os.environ.get("SA_COORDINATOR_URL"),
                        help="coordinator HTTP 地址(单写者推荐模式)")
    parser.add_argument("--db", default=None,
                        help="本地 SQLite 路径(仅兼容旧模式;指定 --url 时不直连 DB)")
    parser.add_argument("--bot-id", action="append", default=[],
                        help="责任 bot 的 open_id/user_id,可重复;"
                             "缺失则自回复过滤失效,程序拒绝启动")
    parser.add_argument("--active-interval", type=float, default=3.0)
    parser.add_argument("--idle-interval", type=float, default=60.0)
    args = parser.parse_args(argv)
    if not args.bot_id:
        print("错误: 至少一个 --bot-id(否则 bot 会被自己的回复唤醒,死循环)",
              file=sys.stderr)
        return 2

    if args.url:
        sink = HttpCommentSink(args.url)
    else:
        from services.coordinator import db as db_mod
        sink = db_mod.connect(args.db or "registry/tasks.db")
        db_mod.init_schema(sink)

    docs = build_docs_fn(sink, tuple(args.bot_id))
    logging.basicConfig(level=logging.INFO)
    watch_loop(sink, LarkCliCommentReader(), docs,
               active_interval=args.active_interval,
               idle_interval=args.idle_interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
