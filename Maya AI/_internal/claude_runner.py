"""Maya ↔ Claude Code launcher (Windows).

Runs a coding task with Anthropic's ``claude`` CLI and lets Maya observe it via
Claude Code **hooks** (see ``claude_hook.py``) that write the same file-IPC Maya
already tails for HunterCode (``<project>/.maya/progress.jsonl`` + ``run-done`` +
``run-summary.txt``). No TUI screen-scraping.

Two visible modes (``MAYA_CLAUDE_MODE`` / ``mode=``):
  * ``console`` (default) — spawn ``claude [--continue] "<task>"`` in its OWN new
    console window (``CREATE_NEW_CONSOLE``). A real console renders the classic
    Claude Code TUI, so the work is visible (e.g. for a screen recording). Maya
    knows the turn finished from the Stop hook's ``run-done`` marker.
  * ``headless`` — run ``claude -p "<task>"`` capturing output. Deterministic,
    exits cleanly; used as a reliable fallback / for automated tests.

Multi-turn: each task after the first passes ``--continue`` so Claude Code
resumes the project's most recent conversation (context preserved) instead of us
driving a persistent REPL.

Auth: the spawned process must NOT carry ``ANTHROPIC_API_KEY`` (stripped in
``config.claude_code_config.claude_env``) so Claude Code uses the Pro/Max
subscription login and never bills metered API credits.

Standalone test:
    python claude_runner.py --dir C:/path/proj --task "create hello.txt saying hi"
    python claude_runner.py --dir C:/path/proj --task "..." --headless   # no window
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# --- IPC filenames (identical to tool/vscode_controller.py) -------------------
_PROMPT_FILE = "pending-prompt.txt"
_DONE_FILE = "run-done"
_SUMMARY_FILE = "run-summary.txt"
_PROGRESS_FILE = "progress.jsonl"
_SESSION_MARKER = "claude-session"  # presence => a prior turn exists (use --continue)

_REPO_ROOT = os.path.dirname(os.path.abspath(__file__))


# ---------------------------------------------------------------------------
# Hooks / settings
# ---------------------------------------------------------------------------
def ensure_claude_hooks(
    project_dir: str,
    *,
    python_exe: str | None = None,
    hook_script: str | None = None,
) -> str:
    """Write/merge ``<project>/.claude/settings.json`` with Maya's status hooks.

    Registers PreToolUse / PostToolUse / Stop hooks that invoke ``claude_hook.py``
    to emit ``.maya/progress.jsonl`` + ``run-done`` + ``run-summary.txt``. Only the
    ``hooks`` key is (re)written; other user settings are preserved. Returns the
    settings path.
    """
    # Packaged (PyInstaller): route hooks through Maya.exe itself
    # (`Maya.exe --claude-hook <mode>`) so no external Python is required — the
    # hook is bundled and main.py has a shim entrypoint. In dev, call the real
    # interpreter on claude_hook.py directly.
    if getattr(sys, "frozen", False):
        exe = sys.executable  # Maya.exe

        def _cmd(mode: str) -> str:
            return f'"{exe}" --claude-hook {mode}'
    else:
        python_exe = python_exe or sys.executable
        hook_script = hook_script or os.path.join(_REPO_ROOT, "claude_hook.py")

        def _cmd(mode: str) -> str:
            return f'"{python_exe}" "{hook_script}" {mode}'

    hooks = {
        "PreToolUse": [
            {"matcher": "*", "hooks": [{"type": "command", "command": _cmd("pre"), "timeout": 20}]}
        ],
        "PostToolUse": [
            {"matcher": "*", "hooks": [{"type": "command", "command": _cmd("post"), "timeout": 20}]}
        ],
        "Stop": [
            {"hooks": [{"type": "command", "command": _cmd("stop"), "timeout": 30}]}
        ],
    }

    claude_dir = Path(project_dir) / ".claude"
    claude_dir.mkdir(parents=True, exist_ok=True)
    settings_path = claude_dir / "settings.json"
    data: dict = {}
    if settings_path.is_file():
        try:
            data = json.loads(settings_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                data = {}
        except (json.JSONDecodeError, OSError):
            data = {}
    data["hooks"] = hooks
    settings_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return str(settings_path)


# ---------------------------------------------------------------------------
# Small IPC helpers
# ---------------------------------------------------------------------------
def _maya_path(project_dir: str, name: str) -> str:
    d = os.path.join(project_dir, ".maya")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, name)


def _reset_turn_markers(project_dir: str) -> None:
    """Clear ``run-done`` and ``run-summary.txt`` and truncate ``progress.jsonl``.

    The summary has to go with them. It did not used to, and that was survivable only
    because the Stop hook always wrote SOMETHING — so `_read_summary` never returned a
    previous turn's text by accident. The moment the hook stops inventing a summary for
    a turn that produced none (it now does), a left-behind file from the last turn
    would be read back as this turn's result: a worse bug than the one being fixed,
    and a silent one.
    """
    for name in (_DONE_FILE, _SUMMARY_FILE):
        try:
            Path(_maya_path(project_dir, name)).unlink(missing_ok=True)
        except OSError:
            pass
    try:
        Path(_maya_path(project_dir, _PROGRESS_FILE)).write_text("", encoding="utf-8")
    except OSError:
        pass


def has_prior_session(project_dir: str) -> bool:
    return os.path.isfile(_maya_path(project_dir, _SESSION_MARKER))


def mark_session(project_dir: str) -> None:
    try:
        Path(_maya_path(project_dir, _SESSION_MARKER)).write_text(
            str(int(time.time())), encoding="utf-8"
        )
    except OSError:
        pass


def reset_session(project_dir: str) -> None:
    """Forget the multi-turn thread (next task starts a fresh Claude conversation)."""
    try:
        Path(_maya_path(project_dir, _SESSION_MARKER)).unlink(missing_ok=True)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Launch
# ---------------------------------------------------------------------------
def ensure_project_trusted(project_dir: str) -> None:
    """Pre-accept Claude Code's "trust this folder?" dialog for *project_dir*.

    A brand-new folder makes ``claude`` show a blocking trust prompt on first
    launch (the user would otherwise have to press Enter). We seed the project's
    entry in ``~/.claude.json`` with ``hasTrustDialogAccepted: true`` so the
    interactive session starts the task automatically. Best-effort and atomic;
    every other key in the (large) config is preserved untouched.
    """
    cfg = os.path.join(os.path.expanduser("~"), ".claude.json")
    # Claude keys projects by the cwd path with forward slashes (observed format).
    key = os.path.abspath(project_dir).replace("\\", "/")
    try:
        data: dict = {}
        if os.path.isfile(cfg):
            with open(cfg, encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                return  # unexpected shape — don't risk clobbering it
        projects = data.setdefault("projects", {})
        if not isinstance(projects, dict):
            return
        entry = projects.setdefault(key, {})
        if not isinstance(entry, dict):
            return
        if entry.get("hasTrustDialogAccepted") is True:
            return  # already trusted — nothing to write
        entry["hasTrustDialogAccepted"] = True
        entry.setdefault("hasCompletedProjectOnboarding", True)
        entry.setdefault("projectOnboardingSeenCount", 1)
        tmp = cfg + ".maya.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, cfg)
    except Exception:
        # Never block a coding task on this convenience step.
        pass


def _claude_exe() -> str:
    return (
        (os.environ.get("CLAUDE_CODE_PATH") or "").strip()
        or shutil.which("claude")
        or shutil.which("claude.cmd")
        or shutil.which("claude.exe")
        or "claude"
    )


def _spawn_env() -> dict[str, str]:
    use_key = (os.environ.get("MAYA_CLAUDE_USE_API_KEY") or "false").strip().lower() in (
        "1", "true", "yes", "on",
    )
    # Claude Code gets the owner's own environment and, of Maya's keys, only the Anthropic
    # pair when he chose API-key billing (docs/env_secrets.md).
    try:
        import env_local_store

        env = env_local_store.child_env(
            keep=("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN") if use_key else (), inherited=True)
    except ImportError:          # `python claude_runner.py` from a folder without the app's modules
        env = os.environ.copy()
    # Subscription auth unless the user explicitly opts into API-key billing.
    if not use_key:
        env.pop("ANTHROPIC_API_KEY", None)
        env.pop("ANTHROPIC_AUTH_TOKEN", None)
    return env


def _build_argv(
    task: str,
    *,
    headless: bool,
    resume: bool,
    model: str,
    permission_mode: str,
) -> list[str]:
    argv = [_claude_exe()]
    if headless:
        argv.append("-p")
    if resume:
        argv.append("--continue")
    if permission_mode:
        argv += ["--permission-mode", permission_mode]
    if model:
        argv += ["--model", model]
    # Positional prompt: interactive (console) starts the REPL on this task;
    # -p (headless) runs it once and exits.
    argv.append(task)
    return argv


def launch(
    project_dir: str,
    task: str,
    *,
    mode: str = "console",
    model: str = "",
    permission_mode: str = "acceptEdits",
    resume: bool | None = None,
) -> subprocess.Popen:
    """Spawn ``claude`` for *task*. Returns the Popen (does not wait).

    ``resume=None`` auto-detects from the project's session marker.
    """
    project_dir = os.path.abspath(project_dir)
    os.makedirs(project_dir, exist_ok=True)
    ensure_claude_hooks(project_dir)
    ensure_project_trusted(project_dir)  # skip the blocking "trust this folder?" Enter
    _reset_turn_markers(project_dir)

    if resume is None:
        resume = has_prior_session(project_dir)
    headless = mode == "headless"
    argv = _build_argv(
        task, headless=headless, resume=resume, model=model, permission_mode=permission_mode
    )

    creationflags = 0
    stdout = stderr = stdin = None
    if os.name == "nt" and not headless:
        # Own visible console window → real Claude Code TUI on screen.
        creationflags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
    if headless:
        # Capture so the child never blocks on a pipe; output also lands in logs.
        stdout = subprocess.PIPE
        stderr = subprocess.STDOUT
        stdin = subprocess.DEVNULL

    proc = subprocess.Popen(  # noqa: S603
        argv,
        cwd=project_dir,
        env=_spawn_env(),
        creationflags=creationflags,
        stdout=stdout,
        stderr=stderr,
        stdin=stdin,
        text=True if headless else None,
    )
    mark_session(project_dir)
    return proc


def _why_failed(proc: subprocess.Popen, code: str = "") -> str:
    """The child's last words, so a failure names its cause.

    "Task fail hua." was the whole report for every headless failure — on a customer's
    PC that was `claude` exiting in 2.5 s because nobody is logged in there, said eight
    times in one afternoon with nothing to act on. The pipe is read only once the
    process has exited (a read on a live child's pipe blocks until EOF).
    """
    tail = ""
    rc = proc.poll()
    try:
        if proc.stdout is not None and rc is not None:
            out = proc.stdout.read() or ""
            lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
            hit = [ln for ln in lines if re.search(r"error|invalid|login|auth|not found|denied|quota|limit", ln, re.I)]
            tail = (hit or lines)[-1][:200] if lines else ""
    except (OSError, ValueError):
        pass
    where = f"exit {rc}" if rc is not None else f"run-done code {code or '?'}"
    return f"Task fail hua ({where}): {tail}" if tail else f"Task fail hua ({where})."


def _read_summary(project_dir: str) -> str:
    try:
        p = _maya_path(project_dir, _SUMMARY_FILE)
        if os.path.isfile(p):
            return Path(p).read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        pass
    return ""


#: What to say when the turn ended cleanly but wrote NO summary.
#:
#: This used to be "Kaam ho gaya Boss!", which is cheerful and carries no information
#: at all - and the caller is not always a person. A mission that asked `coding_agent`
#: a QUESTION ("list the .py files and count their lines, return the names and counts")
#: got a smiley back, learned nothing, had no reason to change approach, and called it
#: again. Measured 2026-09-24: eleven identical calls, each answered in under a
#: millisecond, until the stuck detector killed the mission with nothing on disk.
#:
#: `ok` stays True on purpose - the process really did exit 0, and a real code edit
#: that simply did not write a summary must not be reported as a failure. It is the
#: TEXT that has to stop claiming an outcome nobody produced.
_NO_SUMMARY_MSG = (
    "Claude Code ka turn bina error ke poora ho gaya, par usne koi summary nahi likhi "
    "— yaani kaam ka koi nateeja wapas nahi aaya. Agar tumhe iska OUTPUT chahiye tha "
    "to ye raasta kaam nahi kar raha: koi dusra tareeka lo."
)


def run_task_and_wait(
    project_dir: str,
    task: str,
    *,
    mode: str = "console",
    model: str = "",
    permission_mode: str = "acceptEdits",
    resume: bool | None = None,
    timeout: float = 600.0,
    poll: float = 1.0,
) -> tuple[bool, str]:
    """Launch *task* and block until the Stop hook writes ``run-done`` (or timeout).

    Returns ``(ok, summary)``. In console mode the window may stay open after the
    turn — completion is detected from ``run-done``, not process exit.
    """
    project_dir = os.path.abspath(project_dir)
    proc = launch(
        project_dir, task, mode=mode, model=model,
        permission_mode=permission_mode, resume=resume,
    )
    done_file = Path(_maya_path(project_dir, _DONE_FILE))
    deadline = time.monotonic() + timeout
    headless = mode == "headless"
    while time.monotonic() < deadline:
        if done_file.exists():
            code = (done_file.read_text(encoding="utf-8", errors="replace").strip() or "0")
            ok = code == "0"
            return ok, (_read_summary(project_dir)
                        or (_NO_SUMMARY_MSG if ok else _why_failed(proc, code)))
        if headless and proc.poll() is not None:
            # Headless process exited; give the Stop hook a beat to flush files.
            time.sleep(0.4)
            if done_file.exists():
                continue
            ok = proc.returncode == 0
            return ok, (_read_summary(project_dir)
                        or (_NO_SUMMARY_MSG if ok else _why_failed(proc)))
        time.sleep(poll)
    return False, "Boss, Claude Code ko jawab dene mein bahut time lag gaya (timeout)."


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="Maya Claude Code launcher")
    ap.add_argument("--dir", required=True)
    ap.add_argument("--task", required=True)
    ap.add_argument("--model", default=os.environ.get("MAYA_CLAUDE_MODEL", ""))
    ap.add_argument("--permission-mode", default=os.environ.get("MAYA_CLAUDE_PERMISSION_MODE", "acceptEdits"))
    ap.add_argument("--headless", action="store_true", help="Run claude -p (no window)")
    ap.add_argument("--fresh", action="store_true", help="Start a new conversation (ignore --continue)")
    ap.add_argument("--timeout", type=float, default=600.0)
    args = ap.parse_args(argv[1:])

    if args.fresh:
        reset_session(os.path.abspath(args.dir))
    ok, summary = run_task_and_wait(
        os.path.abspath(args.dir),
        args.task,
        mode="headless" if args.headless else "console",
        model=args.model,
        permission_mode=args.permission_mode,
        timeout=args.timeout,
    )
    print(f"\n[claude_runner] ok={ok}\n[claude_runner] summary: {summary}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
