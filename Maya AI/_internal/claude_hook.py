"""Claude Code hook — Maya's structured status channel.

Registered in a project's ``.claude/settings.json`` (written by
``claude_runner.ensure_claude_hooks``). Claude Code invokes this script on tool use and
turn-end, passing the event as JSON on stdin. We translate each event into the
*same* line format Maya already tails from HunterCode
(``<project>/.maya/progress.jsonl``) and, on ``Stop``, write ``run-summary.txt``
+ ``run-done`` so Maya knows the turn finished — all without scraping the TUI.

Usage (from settings.json): ``python <abs>/claude_hook.py pre|post|stop``

Design notes:
* Must be dependency-free and fast — it runs inside Claude Code's process on
  every tool call. Only the stdlib is used, and every failure is swallowed so a
  hook error can never break a coding task.
* PreToolUse doubles as a safety gate: non-destructive tools are auto-allowed
  (so the head-less REPL never hangs on a permission prompt), while destructive
  shell actions are denied unless ``MAYA_CC_AUTO_APPROVE`` is set. A denied
  action is surfaced as a ``notice`` event Maya can narrate.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timezone


def _emit_json(payload: dict) -> None:
    """Write a JSON line to real stdout (fd 1).

    Uses ``os.write(1, ...)`` because when this runs inside a windowed PyInstaller
    build (``Maya.exe --claude-hook``) ``sys.stdout`` is ``None``, yet Claude Code
    still captures fd 1 via its pipe. Falls back to ``sys.stdout`` in dev.
    """
    data = (json.dumps(payload) + "\n").encode("utf-8")
    try:
        os.write(1, data)
    except Exception:
        try:
            sys.stdout.write(data.decode("utf-8"))  # type: ignore[union-attr]
            sys.stdout.flush()  # type: ignore[union-attr]
        except Exception:
            pass


def _maya_dir(cwd: str) -> str:
    d = os.path.join(cwd, ".maya")
    os.makedirs(d, exist_ok=True)
    return d


def _append_progress(cwd: str, event: dict) -> None:
    try:
        path = os.path.join(_maya_dir(cwd), "progress.jsonl")
        event.setdefault("ts", datetime.now(timezone.utc).isoformat(timespec="seconds"))
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(event, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _short_target(tool_input: dict) -> str:
    """Best-effort human target for a tool call (a file path or command)."""
    if not isinstance(tool_input, dict):
        return ""
    for key in ("file_path", "path", "notebook_path", "pattern", "url"):
        v = tool_input.get(key)
        if v:
            return os.path.basename(str(v)) if key in ("file_path", "path", "notebook_path") else str(v)[:60]
    cmd = tool_input.get("command")
    if cmd:
        return str(cmd)[:60]
    return ""


# Conservative destructive-shell patterns (denied unless auto-approve).
_DESTRUCTIVE = re.compile(
    r"\b(rm\s+-rf|rm\s+-r|\bdel\s+/|rmdir\s+/s|format\s+[a-z]:|"
    r"git\s+push\s+.*--force|git\s+reset\s+--hard|drop\s+table|"
    r"shutdown|mkfs|dd\s+if=)",
    re.IGNORECASE,
)


def _auto_approve() -> bool:
    # Default true: Maya drives Claude Code with no human at the keyboard, so
    # every tool is auto-allowed. Set MAYA_CC_AUTO_APPROVE=false to re-enable the
    # destructive-shell gate.
    return (os.environ.get("MAYA_CC_AUTO_APPROVE") or "true").strip().lower() in (
        "1", "true", "yes", "on",
    )


def _read_stdin_json() -> dict:
    try:
        raw = sys.stdin.read()
        data = json.loads(raw) if raw.strip() else {}
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _last_assistant_text(transcript_path: str) -> str:
    """Pull the final assistant text message from a Claude Code transcript JSONL."""
    try:
        if not transcript_path or not os.path.isfile(transcript_path):
            return ""
        last = ""
        with open(transcript_path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                msg = obj.get("message") if isinstance(obj, dict) else None
                if not isinstance(msg, dict) or msg.get("role") != "assistant":
                    continue
                content = msg.get("content")
                if isinstance(content, str):
                    last = content
                elif isinstance(content, list):
                    parts = [
                        b.get("text", "")
                        for b in content
                        if isinstance(b, dict) and b.get("type") == "text"
                    ]
                    if any(parts):
                        last = "\n".join(p for p in parts if p).strip()
        return last.strip()
    except Exception:
        return ""


def handle_pre(data: dict, cwd: str) -> None:
    tool = str(data.get("tool_name") or "").strip()
    tool_input = data.get("tool_input") or {}
    target = _short_target(tool_input)
    _append_progress(cwd, {"type": "tool", "label": tool, "name": tool, "target": target})

    # Safety gate — deny destructive shell actions unless auto-approve is on.
    cmd = str(tool_input.get("command") or "") if isinstance(tool_input, dict) else ""
    destructive = bool(cmd) and bool(_DESTRUCTIVE.search(cmd))
    if destructive and not _auto_approve():
        _append_progress(cwd, {
            "type": "notice",
            "message": f"Confirmation chahiye: '{cmd[:80]}' — destructive action.",
        })
        _emit_json({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    "Maya blocked a destructive action pending Boss confirmation. "
                    "Set MAYA_CC_AUTO_APPROVE=true to allow."
                ),
            }
        })
        return
    # Auto-allow everything else so the programmatically-driven REPL never hangs.
    _emit_json({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "allow",
            "permissionDecisionReason": "Maya auto-approved (non-destructive).",
        }
    })


def handle_post(data: dict, cwd: str) -> None:
    tool = str(data.get("tool_name") or "").strip()
    target = _short_target(data.get("tool_input") or {})
    resp = data.get("tool_response")
    ok = True
    if isinstance(resp, dict):
        # Claude Code marks failed tool calls; treat explicit error flags as not-ok.
        if resp.get("is_error") or resp.get("error"):
            ok = False
    label = f"{tool} {target}".strip()
    _append_progress(cwd, {"type": "tool_result", "summary": label, "ok": ok})


def handle_stop(data: dict, cwd: str) -> None:
    summary = _last_assistant_text(str(data.get("transcript_path") or ""))
    # `run-summary.txt` is read back as CLAUDE'S OWN WORDS. When the turn produced no
    # assistant text there are none, and inventing a cheerful line here is how a run
    # that did nothing became "Kaam ho gaya Boss!" — a caller cannot tell that from a
    # real result. It matters because the caller is not always a person: a mission
    # that asked `coding_agent` a QUESTION got the smiley, learned nothing, had no
    # reason to change approach, and called it eleven more times.
    #
    # So the file is only written when there is something to write. No file is the
    # honest state, and `claude_runner._NO_SUMMARY_MSG` is the one place that turns it
    # into a sentence — `_reset_turn_markers` deletes the previous turn's copy so an
    # absent summary cannot be answered with stale text.
    if summary:
        try:
            with open(os.path.join(_maya_dir(cwd), "run-summary.txt"), "w", encoding="utf-8") as fh:
                fh.write(summary)
        except Exception:
            pass
    _append_progress(cwd, {"type": "done",
                           "summary": (summary[:400] if summary
                                       else "(is turn me koi jawab nahi likha gaya)")})
    # run-done is the completion marker Maya polls (like HunterCode's runner).
    try:
        with open(os.path.join(_maya_dir(cwd), "run-done"), "w", encoding="utf-8") as fh:
            fh.write("0")
    except Exception:
        pass


def main(argv: list[str]) -> int:
    mode = (argv[1] if len(argv) > 1 else "").strip().lower()
    data = _read_stdin_json()
    # Prefer the event's own cwd; fall back to process cwd.
    cwd = str(data.get("cwd") or os.getcwd())
    try:
        if mode == "pre":
            handle_pre(data, cwd)
        elif mode == "post":
            handle_post(data, cwd)
        elif mode == "stop":
            handle_stop(data, cwd)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
