"""maya: Maya's own abilities, from a script she runs.

    import maya
    print(maya.find("passport photo"))           # the matching tools, one line each
    print(maya.help("photo_id_photo"))           # its parameters and its manual section
    print(maya.call("whatsapp_send_file", recipient="Ritik", file_path=r"C:\\...\\a.pdf"))
    print(maya.whatsapp_send_file(recipient="Ritik", file_path=r"C:\\...\\a.pdf"))   # the same call

Every call runs INSIDE the running Maya, through the same checks her own call of that tool goes through, and
returns that tool's reply text (`Reply`, a str; `.ok` is False when the reply says it failed). What a script
cannot do is said, never hidden:

    NotRunning    no Maya to reach (she is closed, or this script was not started by her)
    Refused       the call did not run: "refused: <why>" (a guard, a tool this plan or Settings has off,
                  a name she has no tool for, another script or worker from inside a script)
    StillRunning  the tool started and did not finish in time; it was NOT stopped, so do not start it again

Standard library only: it runs on whatever Python the script runs on (3.8 and up). It finds Maya through the
environment she starts the script with: MAYA_HUD_WS_PORT and MAYA_SCRIPT_TOKEN (that script's own token,
good only for these calls and only while it runs). Maya's side: server/script_tools.py.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import time

__all__ = ["find", "help", "call", "Reply", "MayaError", "NotRunning", "Refused", "StillRunning"]

#: Seconds a call may take when the script does not say (Maya's own cap is 600).
DEFAULT_TIMEOUT = 60.0
_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class MayaError(Exception):
    """Something between this script and Maya went wrong."""


class NotRunning(MayaError):
    """There is no Maya to reach."""


class Refused(MayaError):
    """Maya did not run the call; the message says why ("refused: ...")."""


class StillRunning(MayaError):
    """The tool was started and did not finish in time. It was not stopped: do not start it again."""


class Reply(str):
    """A tool's reply text. ``ok`` is False when the reply itself says the tool failed."""

    ok = True


# ── the socket: a WebSocket client in the standard library ───────────────────
class _Socket:
    def __init__(self, port: int, timeout: float) -> None:
        try:
            self.s = socket.create_connection(("127.0.0.1", port), timeout=min(10.0, timeout))
        except OSError as e:
            raise NotRunning(f"Maya is not running (nothing answers on 127.0.0.1:{port}: {e}). Start Maya, "
                             "or run this from a script Maya starts.") from None
        self.buf = b""
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.s.sendall((f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
                        f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
                        ).encode("ascii"))
        head = b""
        while b"\r\n\r\n" not in head:
            try:
                chunk = self._recv()
            except socket.timeout:
                raise NotRunning(f"127.0.0.1:{port} did not answer as Maya's bridge") from None
            if not chunk:
                raise NotRunning(f"Maya is not running (127.0.0.1:{port} closed the connection)")
            head += chunk
            if len(head) > 65536:
                raise NotRunning(f"127.0.0.1:{port} is not Maya's bridge")
        head, self.buf = head.split(b"\r\n\r\n", 1)
        want = base64.b64encode(hashlib.sha1((key + _GUID).encode("ascii")).digest())
        if b" 101 " not in head.split(b"\r\n", 1)[0] + b" " or want not in head:
            raise NotRunning(f"127.0.0.1:{port} is not Maya's bridge")
        self.s.settimeout(timeout)

    def _recv(self) -> bytes:
        try:
            return self.s.recv(65536)
        except socket.timeout:
            raise
        except OSError:
            return b""

    def _read(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self._recv()
            if not chunk:
                raise _Closed(1006, "")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _frame(self, op: int, data: bytes) -> None:
        n = len(data)
        head = bytes([0x80 | op])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack("!H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack("!Q", n)
        mask = os.urandom(4)
        body = (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big") \
            if n else b""
        self.s.sendall(head + mask + body)

    def send(self, obj: dict) -> None:
        self._frame(0x1, json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8"))

    def recv(self) -> dict:
        parts: list = []
        while True:
            b0, b1 = self._read(2)
            op, n = b0 & 0x0F, b1 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            mask = self._read(4) if b1 & 0x80 else b""
            data = self._read(n)
            if mask:
                data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
            if op == 0x9:                          # ping: Maya's bridge checks the line is alive
                self._frame(0xA, data)
                continue
            if op == 0xA:
                continue
            if op == 0x8:
                code = struct.unpack("!H", data[:2])[0] if len(data) >= 2 else 1005
                raise _Closed(code, data[2:].decode("utf-8", "replace"))
            parts.append(data)
            if b0 & 0x80:
                try:
                    msg = json.loads(b"".join(parts).decode("utf-8"))
                except ValueError:
                    msg = None
                parts = []
                if isinstance(msg, dict):
                    return msg

    def close(self) -> None:
        try:
            self._frame(0x8, struct.pack("!H", 1000))
        except OSError:
            pass
        try:
            self.s.close()
        except OSError:
            pass


class _Closed(Exception):
    def __init__(self, code: int, reason: str) -> None:
        super().__init__(code, reason)
        self.code, self.reason = code, reason


# ── the calls ────────────────────────────────────────────────────────────────
def _port() -> int:
    raw = (os.environ.get("MAYA_HUD_WS_PORT") or "").strip()
    return int(raw) if raw.isdigit() else 7070


def _token() -> str:
    """This script's own token; a source run's shell may hold Maya's launch token instead."""
    return (os.environ.get("MAYA_SCRIPT_TOKEN") or os.environ.get("MAYA_HUD_TOKEN") or "").strip()


def _limit(asked) -> float:
    """The call's time limit: asked, or the default; never past the script's own end (MAYA_RP_DEADLINE)."""
    try:
        t = float(asked) if asked else DEFAULT_TIMEOUT
    except (TypeError, ValueError):
        t = DEFAULT_TIMEOUT
    try:
        end = float(os.environ.get("MAYA_RP_DEADLINE") or 0)
    except ValueError:
        end = 0.0
    if end:
        t = min(t, end - time.time() - 1.0)
    return max(1.0, min(600.0, t))


_CLOSED = {
    4401: "refused: this script's token is not this Maya's (its run has ended, or Maya was restarted)",
    1008: "refused: Maya's bridge does not take this call from a script",
    4403: "refused: Maya's bridge does not take calls from a web page",
}


def _rpc(method: str, payload: dict, timeout: float) -> dict:
    token = _token()
    if not token:
        raise NotRunning("Maya is not running for this script: it has no MAYA_SCRIPT_TOKEN, so Maya did not start "
                         "it (run it with run_python, or from Maya's own shell)")
    ws = _Socket(_port(), timeout + 15.0)
    rid = f"script-{os.getpid()}-{time.monotonic_ns()}"
    try:
        ws.send({"type": "auth", "token": token})
        ws.send({"type": "rpc", "rid": rid, "method": method, "payload": payload})
        while True:
            msg = ws.recv()
            if msg.get("type") == "rpc_result" and msg.get("rid") == rid:
                break
    except _Closed as e:
        raise Refused(_CLOSED.get(e.code, f"refused: Maya's bridge closed the call ({e.code} {e.reason})".strip())) \
            from None
    except socket.timeout:
        raise StillRunning(f"no answer from Maya in {timeout + 15.0:.0f} s; the call may still be running there. "
                           "Do not start it again.") from None
    finally:
        ws.close()
    if not msg.get("ok"):
        err = str(msg.get("error") or "")
        if err == "free_trial":
            raise Refused("refused: this is Maya's free trial, which runs no tools")
        if err == "unknown_rpc_method":
            raise MayaError("this Maya is older than the library: it has no tools for scripts")
        raise MayaError(f"Maya could not answer: {err or msg}")
    res = msg.get("result")
    return res if isinstance(res, dict) else {"ok": True, "result": str(res)}


def _text(res: dict) -> str:
    text = str(res.get("result") or "")
    if res.get("refused"):
        raise Refused(text if text.startswith("refused") else "refused: " + text)
    if res.get("still_running"):
        raise StillRunning(text)
    return text


def find(text: str, n: int = 8) -> str:
    """Maya's tools for what you need, best first, one line each: "name: what it does"."""
    return _text(_rpc("script_tool_find", {"text": str(text), "n": int(n)}, 30.0))


def help(name: str) -> str:  # noqa: A001 — maya.help(name), as the plan names it
    """One tool's parameters, its manual section, and how to call it."""
    return _text(_rpc("script_tool_help", {"tool": str(name)}, 30.0))


def call(name: str, *args, _timeout=None, **kwargs) -> Reply:
    """Run Maya's tool ``name`` with these arguments (by name) and return its reply text."""
    if args:
        raise TypeError(f"maya.call('{name}', ...): pass the tool's arguments by name; maya.help('{name}') lists them")
    limit = _limit(_timeout)
    res = _rpc("script_tool", {"tool": str(name), "args": kwargs, "timeout": limit}, limit)
    out = Reply(_text(res))
    out.ok = bool(res.get("ok", True))
    return out


class _Tool:
    def __init__(self, name: str) -> None:
        self.__name__ = name

    def __call__(self, *args, _timeout=None, **kwargs) -> Reply:
        return call(self.__name__, *args, _timeout=_timeout, **kwargs)

    def help(self) -> str:
        return help(self.__name__)

    def __repr__(self) -> str:
        return f"<Maya tool {self.__name__}: maya.help('{self.__name__}')>"


def __getattr__(name: str):
    """``maya.<tool>(**args)`` is ``maya.call("<tool>", **args)``."""
    if name.startswith("_"):
        raise AttributeError(name)
    return _Tool(name)
