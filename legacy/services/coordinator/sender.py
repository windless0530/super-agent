"""飞书发送适配器:所有外发副作用的唯一出口。

依据:落地方案 v1.2 sa-coordinator 职责 3(sender)与 D3/D4。
- 以指定 bot 身份(botmux 多 bot)向群/会话发消息、回复线程、加表情。
- 命令模板可用环境变量覆盖(SA_SEND_CMD / SA_REACTION_CMD),
  P0 实测校准参数时不改代码。默认参数对齐 botmux send 已实测形态:
  --chat-id / --top-level / --into / --mention。
- 失败语义二分:SendError=确定未发出,可安全重试;
  AmbiguousSendError=不确定(超时/被杀),调用方必须先对账再重发。
"""

import json
import logging
import os
import shlex
import subprocess
from typing import Protocol, runtime_checkable

logger = logging.getLogger("coordinator")

DEFAULT_SEND_CMD = (
    "lark-cli --profile sa-router im +messages-send --chat-id {chat_id} "
    "--msg-type text --text {text} --as bot"
)
DEFAULT_REPLY_CMD = (
    "lark-cli --profile sa-router im +messages-reply --message-id {root} "
    "--reply-in-thread --msg-type text --text {text} --as bot"
)
DEFAULT_SEED_SEND_CMD = (
    "lark-cli --profile sa-router im +messages-send --chat-id {chat_id} "
    "--msg-type text --text {text} --as bot"
)
DEFAULT_REACTION_CMD = (
    "lark-cli --profile sa-router im reactions create --message-id {msg_id} "
    "--data {reaction_body} --as bot"
)
DEFAULT_PROBE_CHAT_CMD = (
    "lark-cli --profile sa-router api GET /open-apis/im/v1/messages "
    "--params {params_json} --as bot"
)
DEFAULT_PROBE_MSG_CMD = (
    "lark-cli --profile sa-router api GET /open-apis/im/v1/messages/{message_id} --as bot"
)
DEFAULT_PROBE_THREAD_CMD = (
    "lark-cli --profile sa-router api GET /open-apis/im/v1/messages "
    "--params {params_json} --as bot"
)

_TIMEOUT_SECONDS = 30


class SendError(Exception):
    """确定失败:消息未发出。"""

    def __init__(self, cmd: list[str], rc: int, stderr: str):
        self.cmd = cmd
        self.rc = rc
        self.stderr = stderr
        super().__init__(f"发送失败 rc={rc}: {' '.join(cmd[:6])}… stderr={stderr[:200]}")


class AmbiguousSendError(SendError):
    """模糊失败:超时或进程被杀,消息可能已发出;重发前必须对账。"""


@runtime_checkable
class Sender(Protocol):
    def send_seed(
        self, chat_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str: ...

    def send_top_level(
        self, chat_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str: ...

    def send_reply(
        self, chat_id: str, root_msg_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str: ...

    def add_reaction(self, chat_id: str, msg_id: str, emoji: str) -> None: ...


def parse_send_output(stdout: str) -> str | None:
    """提取 message_id;兼容 lark-cli 信封与 botmux 的混合文本/camelCase。"""
    candidates = [stdout]
    candidates.extend(reversed(stdout.splitlines()))
    for candidate in candidates:
        try:
            data = json.loads(candidate)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(data, dict):
            continue
        for key in ("message_id", "messageId"):
            if isinstance(data.get(key), str):
                return data[key]
        nested = data.get("data")
        if isinstance(nested, dict):
            for key in ("message_id", "messageId"):
                if isinstance(nested.get(key), str):
                    return nested[key]
    return None


class LarkCliSender:
    """经 botmux / lark-cli 子进程发送;文本作为单参数传递,不经 shell。"""

    def __init__(self, sender_bot: str = "router"):
        self.sender_bot = sender_bot

    def _template(self, env_key: str, default: str) -> str:
        return os.environ.get(env_key, default)

    @staticmethod
    def _clean_env() -> dict[str, str]:
        env = dict(os.environ)
        env["LARKSUITE_CLI_NO_UPDATE_NOTIFIER"] = "1"
        env["LARKSUITE_CLI_NO_SKILLS_NOTIFIER"] = "1"
        return env

    @staticmethod
    def _is_lark_cli(template: str) -> bool:
        parts = shlex.split(template)
        return bool(parts and os.path.basename(parts[0]) == "lark-cli")

    @staticmethod
    def _format_native_mentions(text: str, mentions: tuple[str, ...]) -> str:
        if not mentions:
            return text
        mention_text = []
        for mention in mentions:
            open_id, sep, name = mention.partition(":")
            if sep and open_id.startswith("ou_") and name:
                mention_text.append(f'<at user_id="{open_id}">{name}</at>')
            else:
                mention_text.append(f"@{mention}")
        return text + "\n" + " ".join(mention_text)

    def _run(self, argv: list[str]) -> str:
        try:
            proc = subprocess.run(
                argv, capture_output=True, text=True, timeout=_TIMEOUT_SECONDS,
                env=self._clean_env(),
            )
        except subprocess.TimeoutExpired as e:
            raise AmbiguousSendError(argv, -1, f"timeout after {_TIMEOUT_SECONDS}s") from e
        except OSError as e:
            raise SendError(argv, -1, str(e)) from e
        if proc.returncode != 0:
            raise SendError(argv, proc.returncode, proc.stderr)
        return proc.stdout

    def _send_template(self) -> str:
        return self._template("SA_SEND_CMD", DEFAULT_SEND_CMD)

    def _reply_template(self) -> str:
        # 回复与顶层发送的互斥参数不同,不能继承含 --chat-id 的 SA_SEND_CMD。
        return os.environ.get("SA_REPLY_CMD", DEFAULT_REPLY_CMD)

    def _base_argv(self, chat_id: str, text: str, template: str, root: str = "") -> list[str]:
        # format_map 容忍全部占位符;全部值先 shlex.quote,
        # 模板含 {text} 时空格/flag 注入被引号挡住,保持单元素
        class _Safe(dict):
            def __missing__(self, key):
                return ""

        session_id = os.environ.get("SA_BOTMUX_SESSION_ID", "")
        rendered = template.format_map(
            _Safe(bot=shlex.quote(self.sender_bot),
                  chat_id=shlex.quote(chat_id),
                  text=shlex.quote(text),
                  root=shlex.quote(root),
                  session_id=shlex.quote(session_id))
        )
        argv = [a for a in shlex.split(rendered) if a]
        if session_id and "{session_id}" not in template:
            argv += ["--session-id", session_id]
        return argv

    @staticmethod
    def _finish_send_argv(argv: list[str], text: str, template: str,
                          mentions: tuple[str, ...]) -> list[str]:
        if "{text}" not in template:
            argv.append(text)  # botmux send 正文是位置参数,不支持 --text
        if mentions:
            for mention in mentions:
                argv += ["--mention", mention]
        else:
            argv.append("--no-mention")
        return argv

    def send_seed(
        self, chat_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str:
        """工场种子用原生 text,保证话题列表标题可见;不带 botmux 参数。"""
        full_text = self._format_native_mentions(text, mentions)
        template = self._template("SA_SEED_SEND_CMD", DEFAULT_SEED_SEND_CMD)
        argv = [a for a in shlex.split(template.format(
            chat_id=shlex.quote(chat_id), text=shlex.quote(full_text),
        )) if a]
        return self._extract(self._run(argv), argv)

    def send_top_level(
        self, chat_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str:
        template = self._send_template()
        if self._is_lark_cli(template):
            full_text = self._format_native_mentions(text, mentions)
            argv = [a for a in shlex.split(template.format(
                chat_id=shlex.quote(chat_id), text=shlex.quote(full_text),
            )) if a]
            return self._extract(self._run(argv), argv)
        argv = self._base_argv(chat_id, text, template) + ["--top-level"]
        argv = self._finish_send_argv(argv, text, template, mentions)
        return self._extract(self._run(argv), argv)

    def send_reply(
        self, chat_id: str, root_msg_id: str, text: str, mentions: tuple[str, ...] = ()
    ) -> str:
        template = self._reply_template()
        if self._is_lark_cli(template):
            full_text = self._format_native_mentions(text, mentions)
            argv = [a for a in shlex.split(template.format(
                chat_id=shlex.quote(chat_id),
                root=shlex.quote(root_msg_id),
                text=shlex.quote(full_text),
            )) if a]
            return self._extract(self._run(argv), argv)
        argv = self._base_argv(chat_id, text, template, root=root_msg_id)
        if "{root}" not in template:
            argv += ["--into", root_msg_id]
        argv = self._finish_send_argv(argv, text, template, mentions)
        return self._extract(self._run(argv), argv)

    def add_reaction(self, chat_id: str, msg_id: str, emoji: str) -> None:
        template = self._template("SA_REACTION_CMD", DEFAULT_REACTION_CMD)
        reaction_body = json.dumps(
            {"reaction_type": {"emoji_type": emoji}}, ensure_ascii=False
        )
        argv = shlex.split(
            template.format(
                chat_id=shlex.quote(chat_id),
                msg_id=shlex.quote(msg_id),
                emoji=shlex.quote(emoji),
                reaction_body=shlex.quote(reaction_body),
            )
        )
        self._run(argv)

    def _extract(self, stdout: str, argv: list[str]) -> str:
        msg_id = parse_send_output(stdout)
        if msg_id is None:
            # rc=0 意味着消息大概率已发出,解析失败只是输出格式不符:
            # 归类为模糊失败(重发前必须对账),不能当确定失败盲目重发
            raise AmbiguousSendError(
                argv, 0, f"无法从输出提取 message_id: {stdout[:200]}"
            )
        return msg_id


def _extract_msg_text(raw: dict) -> str:
    content = raw.get("content")
    if content is None and isinstance(raw.get("body"), dict):
        content = raw["body"].get("content")
    if isinstance(content, dict):
        return str(content.get("text") or "")
    if isinstance(content, str):
        try:
            decoded = json.loads(content)
            if isinstance(decoded, dict) and "text" in decoded:
                return str(decoded.get("text") or "")
        except ValueError:
            pass
        return content
    return ""


class LarkCliMsgProbe:
    """通用外发对账探针:支持 dispatch / top_level / relay / decision / notify。"""

    def _run_json(self, env_key: str, default: str, **kw) -> dict | None:
        template = os.environ.get(env_key, default)
        argv = [a for a in shlex.split(template.format(**kw)) if a]
        env = dict(os.environ)
        env["LARKSUITE_CLI_NO_UPDATE_NOTIFIER"] = "1"
        env["LARKSUITE_CLI_NO_SKILLS_NOTIFIER"] = "1"
        try:
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=15, env=env)
        except Exception as e:  # noqa: BLE001
            logger.warning("probe 子进程失败: %s", e)
            return None
        if proc.returncode != 0:
            logger.warning("probe rc=%s stderr=%s", proc.returncode, proc.stderr[:160])
            return None
        try:
            raw = json.loads(proc.stdout)
        except ValueError:
            return None
        if isinstance(raw, dict) and raw.get("ok") is False:
            return None
        return raw.get("data", raw) if isinstance(raw, dict) else None

    @staticmethod
    def _match_message(messages: list, needle: str) -> str | None:
        for msg in messages:
            if not isinstance(msg, dict) or msg.get("deleted"):
                continue
            sender_type = str((msg.get("sender") or {}).get("sender_type") or "")
            if sender_type and sender_type not in ("bot", "app"):
                continue
            if needle and needle in _extract_msg_text(msg):
                mid = msg.get("message_id")
                if isinstance(mid, str) and mid:
                    return mid
        return None

    def _list_recent_chat(self, chat_id: str) -> list:
        params = {
            "container_id_type": "chat",
            "container_id": chat_id,
            "sort_type": "ByCreateTimeDesc",
            "page_size": 20,
        }
        data = self._run_json(
            "SA_PROBE_CHAT_CMD", DEFAULT_PROBE_CHAT_CMD,
            chat_id=shlex.quote(chat_id),
            params_json=shlex.quote(json.dumps(params, ensure_ascii=False)),
        )
        if not isinstance(data, dict):
            return []
        return data.get("messages", data.get("items", [])) or []

    def find_seed(self, group_chat_id: str, taskid: str) -> str | None:
        if not group_chat_id or not taskid:
            return None
        return self._match_message(self._list_recent_chat(group_chat_id), f"[{taskid}]")

    def find_sent(self, kind: str, payload: dict, taskid: str) -> str | None:
        if kind == "dispatch":
            return self.find_seed(payload.get("chat_id", ""), taskid)
        if kind == "top_level":
            chat_id = payload.get("chat_id", "")
            text = str(payload.get("text") or "").strip()
            needle = f"[{taskid}]" if f"[{taskid}]" in text else text[:32]
            if not chat_id or not needle:
                return None
            return self._match_message(self._list_recent_chat(chat_id), needle)
        if kind in ("relay", "decision", "notify"):
            root = str(payload.get("root") or "").strip()
            text = str(payload.get("text") or "").strip()
            needle = text[:32]
            if not root or not needle:
                return None
            root_data = self._run_json(
                "SA_PROBE_MSG_CMD", DEFAULT_PROBE_MSG_CMD,
                message_id=shlex.quote(root),
            )
            root_msg = root_data
            if isinstance(root_data, dict) and isinstance(root_data.get("items"), list) and root_data["items"]:
                root_msg = root_data["items"][0]
            thread_id = (root_msg or {}).get("thread_id") if isinstance(root_msg, dict) else None
            if not thread_id:
                return None
            params = {
                "container_id_type": "thread",
                "container_id": str(thread_id),
                "sort_type": "ByCreateTimeDesc",
                "page_size": 20,
            }
            data = self._run_json(
                "SA_PROBE_THREAD_CMD", DEFAULT_PROBE_THREAD_CMD,
                thread_id=shlex.quote(str(thread_id)),
                params_json=shlex.quote(json.dumps(params, ensure_ascii=False)),
            )
            if not isinstance(data, dict):
                return None
            return self._match_message(data.get("messages", data.get("items", [])) or [], needle)
        return None
