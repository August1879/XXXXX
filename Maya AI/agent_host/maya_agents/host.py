"""The harness a coded agent runs inside — a separate process, always.

    Maya  ──subprocess──>  python -m maya_agents.host <agent-dir> <task-json>
          <──JSON lines──  maya_tools RPC on stdin/stdout
          <──file───────   .maya/progress.jsonl  +  run-summary.txt

A coded agent is **user-generated code that Maya wrote and Maya runs**, so it is
treated as untrusted: never imported into Maya's process, where a `while True` or a
segfault would take the voice loop with it.

The tool bridge is a **JSON-lines pipe, not MCP**. MCP is a network protocol with a
server, auth and a catalog; this is one parent talking to one child it spawned, and a
pipe is the right size. (Hermes gets MCP because Hermes is a foreign runtime that
already speaks it.)

Enforcement lives here, not in the manifest's good intentions:

* **Filesystem** — every path resolved absolute and checked against the allow-list,
  with `..` traversal and symlink escape both blocked by resolving first.
* **Tools** — `permissions.maya_tools` is checked here AND again on Maya's side, so a
  child that lies about what it was granted still gets refused.
* **`ctx.llm()`** — brokered through the parent. No key, no base URL, no SDK in the
  agent, which is also what keeps `network: false` meaningful: an agent can reason
  without being allowed to open a socket. Budget is enforced and raises on exhaustion
  rather than silently returning empty.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

_RPC_TIMEOUT = 900.0


class PermissionDenied(RuntimeError):
    """The agent asked for something its manifest does not grant."""


class BudgetExhausted(RuntimeError):
    """ctx.llm() ran out of its per-run allowance. Deliberately loud."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


class AgentContext:
    """Everything an agent may touch. Anything not here, it cannot do."""

    def __init__(self, agent_dir: Path, manifest: dict, task: str):
        self._dir = agent_dir
        self._m = manifest
        self.task = task
        self.workspace = agent_dir
        perms = manifest.get("permissions") or {}
        self._allow_fs = [Path(os.path.expanduser(str(p))).resolve()
                          for p in (perms.get("filesystem") or [])]
        # An agent may always use its OWN folder — that is its scratch space, and
        # requiring it in the manifest would just be noise every agent repeats.
        self._allow_fs.append(agent_dir.resolve())
        self._tools = {str(t) for t in (perms.get("maya_tools") or [])}
        self._llm_ok = bool(perms.get("llm"))
        budget = perms.get("llm_budget") or {}
        # `or 20` would turn an explicit 0 into 20 — a user capping an agent at zero
        # LLM calls would silently get twenty. Only an ABSENT key takes the default.
        raw_max = budget.get("max_calls_per_run")
        self._llm_max = 20 if raw_max is None else max(0, int(raw_max))
        self._llm_calls = 0
        self._progress = agent_dir / ".maya" / "progress.jsonl"
        self._progress.parent.mkdir(parents=True, exist_ok=True)

    # ── progress ────────────────────────────────────────────────────────────
    def log(self, message: str) -> None:
        """One progress line. Same IPC the coding backends already use."""
        try:
            with self._progress.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "notice", "message": str(message)[:400],
                                     "ts": _now()}) + "\n")
        except OSError:
            pass
        print(f"[agent] {message}", flush=True)

    # ── filesystem ──────────────────────────────────────────────────────────
    def _check_path(self, path) -> Path:
        p = Path(os.path.expanduser(str(path)))
        # Resolve FIRST, then compare: `..` traversal and symlink escape both only
        # show up after resolution, and comparing the raw string would miss both.
        rp = (self._dir / p).resolve() if not p.is_absolute() else p.resolve()
        for allowed in self._allow_fs:
            if rp == allowed or allowed in rp.parents:
                return rp
        raise PermissionDenied(
            f"'{rp}' is agent ki filesystem list me nahi hai. "
            f"Allowed: {', '.join(str(a) for a in self._allow_fs) or '(sirf apna folder)'}")

    def read(self, path) -> str:
        return self._check_path(path).read_text(encoding="utf-8", errors="replace")

    def write(self, path, text: str) -> None:
        p = self._check_path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(str(text), encoding="utf-8")

    def listdir(self, path) -> list[str]:
        return [str(x) for x in self._check_path(path).iterdir()]

    # ── the parent pipe ─────────────────────────────────────────────────────
    async def _rpc(self, kind: str, payload: dict) -> dict:
        """One request/response with Maya over stdout/stdin."""
        req = {"rpc": kind, **payload}
        print("\x01" + json.dumps(req), flush=True)     # \x01 marks an RPC line
        line = await asyncio.get_running_loop().run_in_executor(None, sys.stdin.readline)
        if not line:
            raise RuntimeError("Maya se connection tut gaya.")
        try:
            return json.loads(line)
        except json.JSONDecodeError as e:
            raise RuntimeError(f"Maya ka jawab samajh nahi aaya: {e}") from e

    async def tool(self, name: str, **kwargs):
        """Call an allow-listed Maya tool.

        Checked here so a mistake fails fast with a clear message, and checked AGAIN
        on Maya's side so a child that bypasses this still gets refused.
        """
        if name not in self._tools:
            raise PermissionDenied(
                f"'{name}' is agent ko nahi mila hai. Mile hue: "
                f"{', '.join(sorted(self._tools)) or '(koi nahi)'}")
        res = await self._rpc("tool", {"tool": name, "args": kwargs})
        if not res.get("ok"):
            raise RuntimeError(str(res.get("error") or "tool fail"))
        return res.get("result")

    async def llm(self, prompt: str, context: str = "", json_mode: bool = False,
                  **kw):
        """Reason mid-run, through Maya. No key and no SDK in the agent."""
        if not self._llm_ok:
            raise PermissionDenied(
                "Is agent ko LLM ki permission nahi hai (agent.yaml me llm: true karo).")
        if self._llm_calls >= self._llm_max:
            raise BudgetExhausted(
                f"Is run ka LLM budget khatam ({self._llm_max} calls). "
                "agent.yaml me llm_budget badhao, ya kam calls me kaam karo.")
        self._llm_calls += 1
        want_json = bool(json_mode or kw.get("json"))
        res = await self._rpc("llm", {"prompt": prompt, "context": context,
                                      "json": want_json})
        if not res.get("ok"):
            raise RuntimeError(str(res.get("error") or "LLM fail"))
        return res.get("result")

    @property
    def llm_calls(self) -> int:
        return self._llm_calls


def _load_manifest(agent_dir: Path) -> dict:
    import yaml

    p = agent_dir / "agent.yaml"
    data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    if not isinstance(data, dict):
        raise ValueError("agent.yaml ka format theek nahi hai")
    return data


async def _main(agent_dir: Path, task: str) -> int:
    started = time.time()
    manifest = _load_manifest(agent_dir)
    ctx = AgentContext(agent_dir, manifest, task)

    sys.path.insert(0, str(agent_dir))
    entry = str(manifest.get("entrypoint") or "agent.py:run")
    mod_name, _, fn_name = entry.partition(":")
    mod_name = mod_name.replace(".py", "").strip() or "agent"
    fn_name = fn_name.strip() or "run"

    summary, ok = "", False
    try:
        mod = __import__(mod_name)
        fn = getattr(mod, fn_name)
        result = fn(task, ctx)
        # An agent MUST be async; a sync def would block the harness. Accept one
        # anyway rather than failing the user's agent over a detail they can fix.
        summary = str(await result if asyncio.iscoroutine(result) else result)
        ok = True
    except Exception as e:  # noqa: BLE001 — the agent's error is the RESULT here
        summary = f"{type(e).__name__}: {e}"
    took = time.time() - started

    try:
        (agent_dir / ".maya").mkdir(exist_ok=True)
        (agent_dir / ".maya" / "run-summary.txt").write_text(summary[:4000],
                                                             encoding="utf-8")
        with (agent_dir / ".maya" / "history.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"ts": _now(), "task": task[:300], "ok": ok,
                                 "secs": round(took, 1), "llm_calls": ctx.llm_calls,
                                 "summary": summary[:400]}) + "\n")
    except OSError:
        pass

    # The final line the parent reads. \x02 so it cannot be confused with a print()
    # the agent itself made.
    print("\x02" + json.dumps({"ok": ok, "summary": summary[:2000],
                               "secs": round(took, 1), "llm_calls": ctx.llm_calls}),
          flush=True)
    return 0 if ok else 1


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: python -m maya_agents.host <agent-dir> <task-json>",
              file=sys.stderr)
        return 2
    agent_dir = Path(sys.argv[1]).resolve()
    try:
        task = json.loads(sys.argv[2])
    except json.JSONDecodeError:
        task = sys.argv[2]
    return asyncio.run(_main(agent_dir, str(task)))


if __name__ == "__main__":
    raise SystemExit(main())
