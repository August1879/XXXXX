"""Maya's OWN agents — real Python the user keeps, not a Hermes profile.

Two agent systems on purpose, and they never share a registry:

    hermes_worker   a Hermes profile. No code. You describe what it is for.
                    ~/.maya/hermes_agents.json
    maya_agent      a folder of real Python in ~/MayaAgents/<id>/, written by
                    Maya's coding backends, run out-of-process by a harness.
                    ~/.maya/maya_agents.json

The point of this one is the workflow the user asked for: *open the folder in VS
Code, point Claude Code at it, and make it better.* `AGENTS.md` in that folder is
what makes that work with no explanation from the user — Claude Code reads it
automatically from the working directory, so the contract teaches itself to
whatever coding agent is pointed at the folder.

That makes `AGENTS.md` a **shipped artifact, not generated prose**. A wrong one
produces agents that fail the smoke test, so `scripts/test_maya_agents.py` asserts
it exists and matches the current schema version. A drifted AGENTS.md is a bug.

Layout::

    ~/MayaAgents/
      AGENTS.md          the contract  (Maya ships it; refreshed on upgrade)
      README.md          the human intro, Hinglish
      _template/         scaffold + worked example
      <agent-id>/
        agent.yaml       manifest — Maya and the HUD both read it
        agent.py         async def run(task, ctx) -> str
        requirements.txt extra deps (usually empty — see B.3.2)
        README.md        what THIS agent does
        tests/test_smoke.py
        .maya/           progress.jsonl, run-summary.txt, history.jsonl
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path

logger = logging.getLogger("maya-agents")

SCHEMA_VERSION = 1
_REGISTRY = Path.home() / ".maya" / "maya_agents.json"
_lock = threading.Lock()
_ID_RE = re.compile(r"[^a-z0-9-]+")


def agents_dir() -> Path:
    """Where coded agents live. NOT ~/MayaProjects — that is the coding agent's."""
    override = (os.environ.get("MAYA_AGENTS_DIR") or "").strip()
    return Path(override) if override else (Path.home() / "MayaAgents")


def slug(name: str) -> str:
    return _ID_RE.sub("-", (name or "").strip().lower().replace(" ", "-")).strip("-")[:40]


def agent_dir(agent_id: str) -> Path:
    return agents_dir() / slug(agent_id)


# ── registry ────────────────────────────────────────────────────────────────
def _read() -> dict:
    try:
        if _REGISTRY.is_file():
            data = json.loads(_REGISTRY.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("agents"), list):
                return data
    except (OSError, json.JSONDecodeError) as e:
        logger.warning("maya_agents.json unreadable (%s) — starting empty", e)
    return {"version": SCHEMA_VERSION, "agents": []}


def _write(data: dict) -> None:
    _REGISTRY.parent.mkdir(parents=True, exist_ok=True)
    tmp = _REGISTRY.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(_REGISTRY)


def agents() -> list[dict]:
    return list(_read().get("agents") or [])


def get(agent: str) -> dict | None:
    """Resolve by id, name, or a spoken trigger phrase."""
    q = (agent or "").strip().lower()
    if not q:
        return None
    rows = agents()
    for a in rows:
        if a.get("id", "").lower() == q:
            return a
    for a in rows:
        names = [a.get("name", "")] + list(a.get("triggers") or [])
        if any((n or "").strip().lower() == q for n in names):
            return a
    best, score = None, 0
    for a in rows:
        hay = " ".join([a.get("id", ""), a.get("name", ""),
                        *(a.get("triggers") or [])]).lower()
        s = (2 if q in hay else 0) + sum(1 for w in q.split() if len(w) > 2 and w in hay)
        if s > score:
            best, score = a, s
    return best if score else None


def upsert(row: dict) -> None:
    with _lock:
        data = _read()
        rows = [a for a in data.get("agents", []) if a.get("id") != row["id"]]
        rows.append(row)
        data["agents"] = rows
        data["version"] = SCHEMA_VERSION
        _write(data)


def remove(agent_id: str) -> bool:
    with _lock:
        data = _read()
        rows = data.get("agents", [])
        keep = [a for a in rows if a.get("id") != agent_id]
        if len(keep) == len(rows):
            return False
        data["agents"] = keep
        _write(data)
        return True


def note_run(agent_id: str, ok: bool, summary: str, secs: float = 0.0,
             llm_calls: int = 0) -> None:
    row = next((a for a in agents() if a.get("id") == agent_id), None)
    if not row:
        return
    row["last_run"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    row["last_ok"] = bool(ok)
    row["last_summary"] = (summary or "")[:240]
    row["runs"] = int(row.get("runs") or 0) + 1
    row["last_secs"] = round(secs, 1)
    row["llm_calls_total"] = int(row.get("llm_calls_total") or 0) + int(llm_calls)
    upsert(row)


def enabled() -> bool:
    """Two-way door. Off by default until the user has agents worth running."""
    raw = (os.environ.get("MAYA_AGENTS_ENABLED") or "").strip().lower()
    return raw not in ("0", "false", "no", "off")
