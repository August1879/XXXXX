"""ASEE — Autonomous Skill Evolution Engine.

Maya's self-improvement system: she can generate, test, fix, version, and run
custom Python skills on demand. Skills are standalone scripts stored under
maya_skills/<skill_name>/v<N>/skill.py and tracked in skill_registry.json.

Public API (called by tool/maya_skill_tool.py):
    create_skill(name, description)  → dict with status, version, output
    run_skill(name, input_data)      → dict with success, stdout, stderr
    list_skills()                    → list of skill summaries
    delete_skill(name)               → bool
    rollback_skill(name)             → str message
"""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Optional

from maya_skills import paths

logger = logging.getLogger("maya-asee")

# ── Paths ─────────────────────────────────────────────────────────────────────
# ~/MayaSkills/ — a folder the user can actually find, beside ~/MayaAgents and
# ~/MayaPlugins. It used to be the read-only bundle in a frozen build and the repo
# folder in dev; both are places you keep state, not places you keep somebody's
# source code they are meant to open in VS Code. `paths.resolve()` does the
# one-time copy out of the old locations (never a move) and falls back to the old
# one if the new folder cannot be written. See maya_skills/paths.py.
_SKILLS_DIR = paths.resolve()
_REGISTRY   = _SKILLS_DIR / "skill_registry.json"
_GRAPH      = _SKILLS_DIR / "skill_graph.json"
_LOGS_DIR   = _SKILLS_DIR / "skill_logs"
_BACKUP_DIR = _SKILLS_DIR / "skill_backups"

# parents=True: frozen builds ke liye ~/.maya/skills pehli baar yahin banta hai —
# iske bina import hi FileNotFoundError se gir jaata hai (SKILLS tab + marketplace dead).
_LOGS_DIR.mkdir(parents=True, exist_ok=True)
_BACKUP_DIR.mkdir(parents=True, exist_ok=True)

# ── LLM backend ───────────────────────────────────────────────────────────────
# Generation goes through tool.llm_client: the user's universal OpenAI-compatible
# endpoint (MAYA_LLM_BASE_URL/MODEL/API_KEY) first, Gemini REST as the fallback —
# so a stronger user-configured coder model directly improves skill quality.

def _llm(system: str, user: str, temperature: float = 0.3) -> str:
    """Generate text; raises RuntimeError with the provider error on failure.

    This used to re-read `.env.local` into `os.environ` with ``override=True`` first: it
    dates from when the key was read here, once, and a key saved after boot never reached
    the process. Today a Settings save updates `os.environ` in Maya's own process and
    `llm_client` reads its keys per call (the Gemini key through `gemini_key`), so the
    re-read only did harm: it reverted every spoken switch (a language or persona said
    out loud lives in `os.environ`, not in the file) and leaked values saved for the NEXT
    start into this one. What the skill's own test run needs from the file is handed to
    that child (`_child_env`).
    """
    from tool.llm_client import llm_generate
    ok, out = llm_generate(system, user, temperature=temperature)
    if not ok:
        raise RuntimeError(f"skill LLM failed: {out}")
    return out


# ── JSON helpers ──────────────────────────────────────────────────────────────

def _load(path: Path, default: Any) -> Any:
    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _save(path: Path, data: Any) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# ── Registry ──────────────────────────────────────────────────────────────────

def _get_registry() -> dict:
    return _load(_REGISTRY, {"skills": {}})


def _save_registry(reg: dict) -> None:
    _save(_REGISTRY, reg)


def _next_version(skill_name: str) -> str:
    skill_dir = _SKILLS_DIR / skill_name
    if not skill_dir.exists():
        return "v1"
    versions = [d.name for d in skill_dir.iterdir()
                if d.is_dir() and d.name.startswith("v") and d.name[1:].isdigit()]
    return f"v{max((int(v[1:]) for v in versions), default=0) + 1}"


def _register(skill_name: str, version: str, description: str,
              code_lines: int, attempts: int, avg_time: float,
              skill_type: str = "python") -> None:
    reg = _get_registry()
    entry = reg["skills"].setdefault(skill_name, {
        "description": description,
        "created_at": datetime.now().isoformat(),
        "history": [],
    })
    entry["active_version"] = version
    entry["description"]    = description
    entry["skill_type"]     = skill_type
    entry.setdefault("source", "generated")
    entry["last_updated"]   = datetime.now().isoformat()
    entry["history"].append({
        "version":    version,
        "installed":  datetime.now().isoformat(),
        "code_lines": code_lines,
        "attempts":   attempts,
        "avg_time_s": round(avg_time, 3),
    })
    _save_registry(reg)

    # Prune history to last 10 versions per skill
    if len(entry["history"]) > 10:
        entry["history"] = entry["history"][-10:]
    _save_registry(reg)


# ── Backup ────────────────────────────────────────────────────────────────────

def _backup(skill_name: str) -> None:
    ts  = datetime.now().strftime("%Y%m%d_%H%M%S")
    dst = _BACKUP_DIR / f"{ts}_{skill_name}"
    dst.mkdir(parents=True, exist_ok=True)
    for src in (_REGISTRY, _GRAPH):
        if src.exists():
            shutil.copy(src, dst / src.name)
    skill_dir = _SKILLS_DIR / skill_name
    if skill_dir.exists():
        shutil.copytree(skill_dir, dst / skill_name, dirs_exist_ok=True)
    # Keep last 5 backups
    all_bk = sorted(_BACKUP_DIR.iterdir(), key=lambda p: p.stat().st_mtime)
    for old in all_bk[:-5]:
        shutil.rmtree(old, ignore_errors=True)


# ── Code generation ───────────────────────────────────────────────────────────

def _skill_desktop_resolver() -> str:
    """The desktop_dir() source we paste into every generated skill.

    Skills execute as standalone subprocesses, so they cannot `import tool.paths` —
    the resolver has to travel with the code. Single-sourced from tool/paths.py so
    it can't drift; falls back to an inline copy if that import ever fails.
    """
    try:
        from tool.paths import STANDALONE_RESOLVER_SRC

        return STANDALONE_RESOLVER_SRC
    except Exception:  # pragma: no cover - defensive
        return (
            "def desktop_dir():\n"
            "    import os, winreg\n"
            "    from pathlib import Path\n"
            "    try:\n"
            '        k = r"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders"\n'
            "        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, k) as h:\n"
            '            p = Path(os.path.expandvars(winreg.QueryValueEx(h, "Desktop")[0]))\n'
            "        if p.is_dir(): return p\n"
            "    except Exception: pass\n"
            '    od = Path.home()/"OneDrive"/"Desktop"\n'
            '    return od if od.is_dir() else Path.home()/"Desktop"\n'
        )


_DESKTOP_RESOLVER_FOR_SKILLS = _skill_desktop_resolver()


def _strip_fences(text: str) -> str:
    if "```python" in text:
        return text.split("```python", 1)[1].split("```", 1)[0].strip()
    if "```" in text:
        return text.split("```", 1)[1].split("```", 1)[0].strip()
    return text.strip()


#: The skills' rules, with a slot for the desktop resolver (`_codegen_system`). A plain constant
#: so a served build can serve it (served brain); the whole text is `_CODEGEN_SYSTEM`.
_CODEGEN_RULES = __import__('prompt_store').served('maya_skills.asee:_CODEGEN_RULES')


def _codegen_system() -> str:
    """The skills' rules with the desktop resolver in its slot. Assembled at call time, never at
    import: in a served build `_CODEGEN_RULES` arrives from the brain server (served brain)."""
    return _CODEGEN_RULES.replace("{desktop_resolver}", _DESKTOP_RESOLVER_FOR_SKILLS, 1)


def __getattr__(name: str):
    # `_CODEGEN_SYSTEM` is read by name from outside (maya_skills.contract, the checks).
    if name == "_CODEGEN_SYSTEM":
        return _codegen_system()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _generate_code(description: str) -> str:
    user = f"""Write the skill described below.

Task: {description}

Reply with ONLY the complete Python code (a ```python fence is fine, no other text)."""
    return _strip_fences(_llm(_codegen_system(), user, temperature=0.3))


def _fix_code(code: str, error: str) -> str:
    user = f"""This skill script failed. Fix it.

ERROR:
{error}

CURRENT CODE:
```python
{code}
```

Handle the specific error and related edge cases. Reply with ONLY the complete fixed Python code."""
    return _strip_fences(_llm(_codegen_system(), user, temperature=0.2))


# ── Execution ─────────────────────────────────────────────────────────────────

_MAX_RETRIES = 3
_TIMEOUT_SEC = 15


def skill_python() -> str:
    """A real Python interpreter that can run a skill.py.

    In a PACKAGED build ``sys.executable`` is ``Maya.exe`` — running
    ``Maya.exe skill.py`` starts a **second Maya** (which the single-instance
    mutex then kills), so every python skill's install-time test run and every
    ``run_maya_skill`` failed with a nonsense exit code while dev worked fine.
    See ``config/python_runtime`` for the resolution order. Returns "" when the
    machine has no interpreter — callers must say so rather than shelling out
    to Maya.exe.
    """
    from config.python_runtime import child_python

    return child_python("MAYA_SKILL_PYTHON")


_NO_PYTHON_MSG = (
    "Python interpreter nahi mila — python skills run/install nahi ho sakte. "
    "Khud theek karo: env_install(package=\"python\") chalao, phir dobara karo. "
    "(Ya MAYA_SKILL_PYTHON=<python.exe ka path>.)"
)


def _child_env(skill_py: Optional[Path] = None) -> dict[str, str]:
    """The environment a skill runs with: Maya's own `os.environ`, plus every `.env.local`
    key it does not have, with the SECRETS taken out except the ones the skill names.

    A skill reads its API keys from the environment (`_CODEGEN_SYSTEM`). Until `_llm`
    stopped re-reading `.env.local` into Maya's process, a skill created in this session
    also saw every key of the file. It still does, but only the CHILD gets them: nothing
    is written into Maya's own environment, and where Maya's value differs from the file
    (a spoken switch, a value saved for the next start) Maya's is the one passed on.
    env-secrets (2026-12-11): a key, token or password reaches the skill only when its own
    source names it (`os.environ["OPENWEATHER_API_KEY"]`), and then from secrets.dat too;
    every other secret of Maya's is not in its environment (`env_local_store.child_env`).
    Never raises: without the file it is plain `os.environ`, scrubbed the same way."""
    import env_local_store

    names: set[str] = set()
    if skill_py is not None:
        # The skill's own folder: skill.py and any helper module beside it.
        here = Path(skill_py)
        for src in [here] + sorted(p for p in here.parent.glob("*.py") if p != here)[:50]:
            try:
                names |= env_local_store.secret_names_in(src.read_text(encoding="utf-8",
                                                                       errors="replace"))
            except OSError as e:
                logger.debug("skill env: %s not read for its key names (%s)", src.name, e)
    env = env_local_store.child_env(keep=names)
    try:
        for key, value in env_local_store.read_env_local().items():
            if key and key not in env and (not env_local_store.is_secret(key) or key in names):
                env[key] = value
    except Exception as e:  # noqa: BLE001 — the skill still runs on Maya's own environment
        logger.debug("skill env: .env.local not added (%s)", e)
    return env


def _run_code(skill_py: Path, input_data: str = "", timeout: int = _TIMEOUT_SEC) -> tuple[int, str, str]:
    """Execute skill.py in a subprocess. Returns (returncode, stdout, stderr).

    Every run of a skill comes through here, the test run of a new one too, whoever asked for it: so here it is held to
    the rule that nothing reaches into another program (`process_safety.scan_code`; `tool/child_guard.py` in the child)."""
    py = skill_python()
    if not py:
        raise OSError(_NO_PYTHON_MSG)
    from config import process_safety
    from tool import child_guard

    held = process_safety.scan_code(skill_py.read_text(encoding="utf-8", errors="replace"))
    if held:
        logger.warning("skill %s not run: %s", skill_py.parent.parent.name, held[:140])
        return 1, "", held
    env = _child_env(skill_py)  # Maya's env + the file's keys she lacks; secrets only the ones it names
    proc = subprocess.run(
        [py, "-c", child_guard.RUN_FILE, str(skill_py)],
        input=input_data or "",
        capture_output=True,
        text=True,
        timeout=timeout,
        cwd=str(skill_py.parent),
        env=env,
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


# ── Public API ────────────────────────────────────────────────────────────────

async def create_skill(skill_name: str, description: str,
                       reviewer: Optional[Callable[[str], str]] = None) -> dict:
    """
    Generate, test and install a new skill (or new version of an existing one).

    ``reviewer`` inspects each generated draft and returns "" to allow it or a refusal
    sentence to reject it. It runs BEFORE the code is written to disk and run, which is
    the only ordering that helps: the test run below is a real subprocess with the full
    environment, so reviewing afterwards would review code that had already executed.
    Default ``None`` is exactly the behaviour every existing caller had — the voice tool
    path is unchanged, because Boss asking for a skill is not the case this guards.
    ``server/skill_guard.py`` is the reviewer a mission passes.

    Returns:
        {
            "success": bool,
            "version": "v1",
            "skill_name": "...",
            "output": "stdout from test run",
            "attempts": 1,
            "message": "human-readable result"
        }
    """
    skill_name = skill_name.strip().lower().replace(" ", "_")
    if not skill_name or not description:
        return {"success": False, "message": "skill_name aur description dono required hain."}
    # Checked before the LLM call: without an interpreter the generated code can
    # never be test-run, and an unrun skill must not be registered.
    if not skill_python():
        return {"success": False, "message": _NO_PYTHON_MSG}

    logger.info("ASEE: creating skill '%s' — %s", skill_name, description[:80])
    _backup(skill_name)

    version   = _next_version(skill_name)
    skill_dir = _SKILLS_DIR / skill_name / version
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_py  = skill_dir / "skill.py"

    # Generate code in thread (blocking Gemini call)
    code = await asyncio.to_thread(_generate_code, description)
    if not code:
        return {"success": False, "message": "Code generation failed — check GOOGLE_API_KEY."}

    times:    list[float] = []
    last_out  = ""
    last_err  = ""

    for attempt in range(1, _MAX_RETRIES + 1):
        if reviewer is not None:
            refusal = reviewer(code)
            if refusal:
                logger.warning("ASEE: skill '%s' refused by reviewer: %s",
                               skill_name, str(refusal)[:160])
                return {"success": False, "skill_name": skill_name, "version": version,
                        "attempts": attempt, "refused": True, "message": str(refusal)}
        skill_py.write_text(code, encoding="utf-8")
        t0 = time.monotonic()
        try:
            rc, stdout, stderr = await asyncio.to_thread(_run_code, skill_py)
            elapsed = time.monotonic() - t0
            times.append(elapsed)
            last_out, last_err = stdout, stderr

            _save(_LOGS_DIR / f"{skill_name}_{version}_{int(time.time())}.json", {
                "ts": datetime.now().isoformat(), "attempt": attempt,
                "rc": rc, "stdout": stdout[:2000], "stderr": stderr[:1000],
                "elapsed": round(elapsed, 3),
            })

            if rc == 0:
                avg = sum(times) / len(times)
                _register(skill_name, version, description,
                           len(code.splitlines()), attempt, avg)
                logger.info("ASEE: skill '%s' %s installed (attempt %d)", skill_name, version, attempt)
                return {
                    "success":    True,
                    "skill_name": skill_name,
                    "version":    version,
                    "output":     stdout[:1000] or "(no output)",
                    "attempts":   attempt,
                    "message":    f"Skill '{skill_name}' {version} successfully created and tested!",
                }
            else:
                logger.warning("ASEE: attempt %d failed for '%s': %s", attempt, skill_name, stderr[:200])
                code = await asyncio.to_thread(_fix_code, code, stderr)

        except subprocess.TimeoutExpired:
            elapsed = time.monotonic() - t0
            times.append(elapsed)
            last_err = f"TimeoutExpired after {_TIMEOUT_SEC}s"
            logger.warning("ASEE: skill '%s' timed out on attempt %d", skill_name, attempt)
            code = await asyncio.to_thread(_fix_code, code, last_err)

    # All retries failed
    logger.error("ASEE: skill '%s' failed all %d attempts.", skill_name, _MAX_RETRIES)
    return {
        "success":  False,
        "skill_name": skill_name,
        "version":  version,
        "attempts": _MAX_RETRIES,
        "message":  f"Skill creation failed after {_MAX_RETRIES} attempts. Last error: {last_err[:300]}",
    }


_PROMPT_SKILL_SYSTEM = __import__('prompt_store').served('maya_skills.asee:_PROMPT_SKILL_SYSTEM')


async def create_prompt_skill(skill_name: str, description: str,
                              content: str | None = None) -> dict:
    """Create a knowledge/prompt skill (SKILL.md) — generated by the LLM, or from
    caller-provided content. Active in the system prompt from the next session;
    run_skill returns it immediately for the current one."""
    skill_name = skill_name.strip().lower().replace(" ", "_")
    if not skill_name or not description:
        return {"success": False, "message": "skill_name aur description dono required hain."}

    logger.info("ASEE: creating prompt skill '%s' — %s", skill_name, description[:80])
    _backup(skill_name)

    if not content:
        user = (f"Write the SKILL.md for this skill.\n\nSkill name: {skill_name}\n"
                f"What it should teach Maya: {description}\n\n"
                "Reply with ONLY the markdown content.")
        try:
            content = await asyncio.to_thread(_llm, _PROMPT_SKILL_SYSTEM, user, 0.4)
        except RuntimeError as e:
            return {"success": False, "message": str(e)}
        content = _strip_fences(content)
    if not content.strip():
        return {"success": False, "message": "SKILL.md content generate nahi hua."}

    version   = _next_version(skill_name)
    skill_dir = _SKILLS_DIR / skill_name / version
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(content.strip() + "\n", encoding="utf-8")

    _register(skill_name, version, description, len(content.splitlines()), 1, 0.0,
              skill_type="prompt")
    return {
        "success": True,
        "skill_name": skill_name,
        "version": version,
        "output": content[:2000],
        "message": (f"Prompt skill '{skill_name}' {version} ban gayi. "
                    "Naye session se system prompt mein aayegi; abhi ke liye iska content "
                    "upar hai — usi turn se follow karo."),
    }


async def improve_skill(skill_name: str, feedback: str) -> dict:
    """Revise an existing skill (python or prompt) using feedback; installs a new
    version (python versions are re-tested with the usual retry loop)."""
    skill_name = skill_name.strip().lower().replace(" ", "_")
    reg = _get_registry()
    entry = reg.get("skills", {}).get(skill_name)
    if not entry:
        return {"success": False, "message": f"Skill '{skill_name}' not found."}
    if not feedback or not feedback.strip():
        return {"success": False, "message": "feedback required hai — kya improve karna hai batao."}

    active = entry.get("active_version")
    stype = entry.get("skill_type", "python")
    description = entry.get("description", skill_name)
    cur_dir = _SKILLS_DIR / skill_name / (active or "")

    if stype == "prompt":
        md_path = cur_dir / "SKILL.md"
        if not md_path.is_file():
            return {"success": False, "message": f"SKILL.md not found at {md_path}"}
        user = (f"Improve this SKILL.md based on the feedback.\n\nFEEDBACK: {feedback}\n\n"
                f"CURRENT SKILL.md:\n{md_path.read_text(encoding='utf-8')[:12000]}\n\n"
                "Reply with ONLY the full improved markdown.")
        try:
            content = _strip_fences(await asyncio.to_thread(_llm, _PROMPT_SKILL_SYSTEM, user, 0.4))
        except RuntimeError as e:
            return {"success": False, "message": str(e)}
        return await create_prompt_skill(skill_name, description, content=content)

    skill_py = cur_dir / "skill.py"
    if not skill_py.is_file():
        return {"success": False, "message": f"skill.py not found at {skill_py}"}
    user = (f"Improve this working skill based on the feedback. Keep everything that works.\n\n"
            f"FEEDBACK: {feedback}\n\nSKILL DESCRIPTION: {description}\n\n"
            f"CURRENT CODE:\n```python\n{skill_py.read_text(encoding='utf-8')[:20000]}\n```\n\n"
            "Reply with ONLY the complete improved Python code.")
    try:
        code = _strip_fences(await asyncio.to_thread(_llm, _codegen_system(), user, 0.3))
    except RuntimeError as e:
        return {"success": False, "message": str(e)}

    _backup(skill_name)
    version = _next_version(skill_name)
    new_dir = _SKILLS_DIR / skill_name / version
    new_dir.mkdir(parents=True, exist_ok=True)
    new_py = new_dir / "skill.py"

    last_err = ""
    for attempt in range(1, _MAX_RETRIES + 1):
        new_py.write_text(code, encoding="utf-8")
        try:
            rc, stdout, stderr = await asyncio.to_thread(_run_code, new_py)
            if rc == 0:
                _register(skill_name, version, description,
                          len(code.splitlines()), attempt, 0.0, skill_type="python")
                return {
                    "success": True, "skill_name": skill_name, "version": version,
                    "output": stdout[:1000] or "(no output)",
                    "message": (f"Skill '{skill_name}' improve ho gayi → {version} "
                                f"({attempt} attempt). Purani version rollback se wapas aa sakti hai."),
                }
            last_err = stderr
            code = _strip_fences(await asyncio.to_thread(_fix_code, code, stderr))
        except subprocess.TimeoutExpired:
            last_err = f"TimeoutExpired after {_TIMEOUT_SEC}s"
            code = _strip_fences(await asyncio.to_thread(_fix_code, code, last_err))
        except OSError as e:
            shutil.rmtree(new_dir, ignore_errors=True)
            return {"success": False, "message": str(e)}
        except RuntimeError as e:
            return {"success": False, "message": str(e)}

    shutil.rmtree(new_dir, ignore_errors=True)
    return {"success": False,
            "message": (f"Improve failed after {_MAX_RETRIES} attempts — purani version "
                        f"'{active}' hi active hai. Last error: {last_err[:300]}")}


async def run_skill(skill_name: str, input_data: str = "") -> dict:
    """
    Run an existing installed skill and return its output.

    Returns:
        {"success": bool, "output": str, "error": str}
    """
    skill_name = skill_name.strip().lower().replace(" ", "_")
    reg = _get_registry()
    if skill_name not in reg.get("skills", {}):
        return {"success": False, "output": "", "error": f"Skill '{skill_name}' not found. Use list_skills to see available skills."}

    active_ver = reg["skills"][skill_name].get("active_version")
    if not active_ver:
        return {"success": False, "output": "", "error": f"Skill '{skill_name}' has no active version."}

    # Prompt skills (installed SKILL.md packages) have no executable — "running"
    # one returns its instructions so Maya can apply them right now.
    if reg["skills"][skill_name].get("skill_type") == "prompt":
        md_path = _SKILLS_DIR / skill_name / active_ver / "SKILL.md"
        if not md_path.is_file():
            return {"success": False, "output": "", "error": f"SKILL.md not found at {md_path}"}
        try:
            content = md_path.read_text(encoding="utf-8").strip()
        except OSError as e:
            return {"success": False, "output": "", "error": str(e)}
        reg["skills"][skill_name]["last_run"] = datetime.now().isoformat()
        _save_registry(reg)
        return {"success": True, "output": f"[PROMPT SKILL '{skill_name}' — follow these instructions]\n{content[:12000]}", "error": ""}

    skill_py = _SKILLS_DIR / skill_name / active_ver / "skill.py"
    if not skill_py.exists():
        return {"success": False, "output": "", "error": f"skill.py not found at {skill_py}"}

    try:
        rc, stdout, stderr = await asyncio.to_thread(_run_code, skill_py, input_data, _TIMEOUT_SEC)
        # Update execution metadata
        reg["skills"][skill_name]["last_run"] = datetime.now().isoformat()
        _save_registry(reg)

        if rc == 0:
            return {"success": True, "output": stdout or "(no output)", "error": ""}
        else:
            return {"success": False, "output": stdout, "error": stderr[:500]}
    except subprocess.TimeoutExpired:
        return {"success": False, "output": "", "error": f"Skill timed out after {_TIMEOUT_SEC}s"}
    except Exception as e:
        return {"success": False, "output": "", "error": str(e)}


def list_skills() -> list[dict]:
    """Return summary list of all installed skills."""
    reg = _get_registry()
    result = []
    for name, data in reg.get("skills", {}).items():
        result.append({
            "name":           name,
            "description":    data.get("description", ""),
            "active_version": data.get("active_version", "?"),
            "last_updated":   data.get("last_updated", data.get("created_at", "")),
            "last_run":       data.get("last_run", "never"),
            "type":           data.get("skill_type", "python"),
            "source":         data.get("source", "generated"),
        })
    return result


def skill_location(skill_name: str) -> dict:
    """Where a skill's editable source is: the root, the version folder, the file.

    ``root`` is deliberately the whole of ``~/MayaSkills`` rather than the skill's own
    folder — VS Code opened there has ``SKILLS.md`` in the workspace, which is the
    entire mechanism: Claude Code reads it from the working directory and learns the
    contract without the user explaining anything. Opening one skill folder would
    leave it outside and the coding agent guessing.
    """
    name = skill_name.strip().lower().replace(" ", "_")
    reg = _get_registry()
    row = reg.get("skills", {}).get(name)
    if not row:
        return {"ok": False, "error": f"Skill '{skill_name}' registry me nahi hai."}
    ver = str(row.get("active_version") or "")
    d = _SKILLS_DIR / name / ver
    stype = str(row.get("skill_type") or "python")
    main = d / ("SKILL.md" if stype == "prompt" else "skill.py")
    return {"ok": True, "root": str(_SKILLS_DIR), "dir": str(d),
            "file": str(main) if main.is_file() else "",
            "version": ver, "type": stype,
            "exists": d.is_dir()}


def read_skill_source(skill_name: str, max_chars: int = 40_000) -> dict:
    """The skill's own source, for a read-only preview in the HUD.

    Read-only on purpose. An editor in the HUD would be a second, worse VS Code with
    no syntax checking and no undo, and the workflow this phase exists for is the
    real one next door.
    """
    loc = skill_location(skill_name)
    if not loc.get("ok"):
        return loc
    p = Path(loc.get("file") or "")
    if not p.is_file():
        return {"ok": False, "error": f"File nahi mili: {loc.get('dir')}"}
    try:
        text = p.read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True, "path": str(p), "name": name_of(skill_name),
            "code": text[:max_chars],
            "truncated": len(text) > max_chars, "lines": text.count("\n") + 1}


def name_of(skill_name: str) -> str:
    return skill_name.strip().lower().replace(" ", "_")


def delete_skill(skill_name: str) -> bool:
    """Remove a skill and its files from the registry."""
    skill_name = skill_name.strip().lower().replace(" ", "_")
    _backup(skill_name)
    reg = _get_registry()
    removed = reg["skills"].pop(skill_name, None) is not None
    _save_registry(reg)
    skill_dir = _SKILLS_DIR / skill_name
    if skill_dir.exists():
        shutil.rmtree(skill_dir, ignore_errors=True)
    return removed


def rollback_skill(skill_name: str) -> str:
    """Roll back a skill to the previous version."""
    skill_name = skill_name.strip().lower().replace(" ", "_")
    reg = _get_registry()
    if skill_name not in reg.get("skills", {}):
        return f"Skill '{skill_name}' not found."
    history = reg["skills"][skill_name].get("history", [])
    if len(history) < 2:
        return f"'{skill_name}' has only one version — nothing to roll back to."
    prev = history[-2]["version"]
    _backup(skill_name)
    reg["skills"][skill_name]["active_version"] = prev
    _save_registry(reg)
    logger.info("ASEE: rolled back '%s' to %s", skill_name, prev)
    return f"'{skill_name}' rolled back to {prev}."
