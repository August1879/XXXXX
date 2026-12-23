"""Where skills live — and the one-time move that made them visible.

Until now a skill's code was somewhere the user could not reasonably find: inside
the repo in development, and inside ``~/.maya/skills`` in a packaged build — a
dot-folder next to the caches, which is where you put state, not where you put
somebody's source code. Maya writes those files, but the user owns them, and the
workflow that makes them worth owning is the one ``~/MayaAgents`` already proved:
**open the folder in VS Code, point Claude Code at it, make it better.**

So skills move to ``~/MayaSkills/<name>/<version>/``, beside ``~/MayaAgents`` and
``~/MayaPlugins``.

Three rules, and each one is a way this could go wrong:

* **Copy, never move.** The old location is left exactly as it was. A migration
  that half-worked then costs nothing — the previous build still runs.
* **Merge, do not pick.** A machine can hold skills in *both* legacy locations
  (a packaged Maya writes ``~/.maya/skills``; a dev checkout writes the repo
  folder), and this developer's does. Taking one registry and calling it the
  answer silently loses the other.
* **An unwritable home is not fatal.** If ``~/MayaSkills`` cannot be created —
  a locked profile, a roaming folder mid-sync — this returns the legacy
  directory and says so at WARNING. Skills keep working from where they are;
  they just stay where they are.

The marker lives *inside* ``~/MayaSkills``, which decides the recovery
behaviour: deleting one skill is permanent (the marker stays, so nothing is
copied back), and deleting the whole folder re-runs the migration from the
untouched legacy copy. Both are what someone doing either thing would expect.

Override: ``MAYA_SKILLS_DIR``.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import sys
import time
from pathlib import Path

logger = logging.getLogger("maya-skills-paths")

MARKER = ".maya-skills-moved.json"

#: Bookkeeping that lives beside the skills. Named here because migration must
#: not treat these as skill folders, and the contract explains them to the user.
BOOKKEEPING = ("skill_registry.json", "skill_graph.json", "skill_logs",
               "skill_backups", MARKER)


def skills_dir() -> Path:
    """The folder skills should be in. Not necessarily the one they ARE in."""
    override = (os.environ.get("MAYA_SKILLS_DIR") or "").strip()
    return Path(override).expanduser() if override else (Path.home() / "MayaSkills")


def legacy_dirs() -> list[Path]:
    """Everywhere a previous build could have put them, most authoritative first.

    ``~/.maya/skills`` comes first because that is a packaged Maya's own store —
    a real user's skills. The repo folder is second: in a dev checkout it holds
    whatever this developer generated, which is worth keeping but never worth
    overwriting a user's copy with.
    """
    out = [Path.home() / ".maya" / "skills"]
    if not getattr(sys, "frozen", False):
        out.append(Path(__file__).resolve().parent)
    return out


def _is_skill_folder(d: Path) -> bool:
    """A skill is a folder of versions. That shape is also what excludes the rest.

    ``skill_logs``, ``skill_backups``, ``__pycache__`` and — in a dev checkout —
    the package's own ``.py`` files all fail it, so migration needs no list of
    things to skip beyond the bookkeeping it writes itself.
    """
    try:
        if not d.is_dir() or d.name.startswith((".", "_")) or d.name in BOOKKEEPING:
            return False
        for v in d.iterdir():
            if (v.is_dir() and v.name.startswith("v") and v.name[1:].isdigit()
                    and ((v / "skill.py").is_file() or (v / "SKILL.md").is_file())):
                return True
    except OSError:
        return False
    return False


def _read_json(p: Path, default):
    try:
        if p.is_file():
            return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        logger.debug("unreadable %s: %s", p, e)
    return default


def _writable(d: Path) -> bool:
    try:
        d.mkdir(parents=True, exist_ok=True)
        probe = d / ".write-probe"
        probe.write_text("", encoding="utf-8")
        probe.unlink(missing_ok=True)
        return True
    except OSError as e:
        logger.warning("MayaSkills folder not writable (%s): %s", d, e)
        return False


def migrate_once(dest: Path) -> dict:
    """Copy skills from every legacy location into ``dest``, once.

    Returns a summary dict (also written to the marker) — ``{}`` when the marker
    already exists, so a caller can tell "nothing to do" from "did nothing".
    """
    marker = dest / MARKER
    if marker.is_file():
        return {}

    copied: list[str] = []
    skipped: list[str] = []
    registry = _read_json(dest / "skill_registry.json", {"skills": {}})
    if not isinstance(registry, dict) or not isinstance(registry.get("skills"), dict):
        registry = {"skills": {}}
    sources: list[str] = []

    for src in legacy_dirs():
        try:
            if not src.is_dir() or src.resolve() == dest.resolve():
                continue
        except OSError:
            continue
        found = False
        for d in sorted(src.iterdir()):
            if not _is_skill_folder(d):
                continue
            found = True
            target = dest / d.name
            if target.exists():
                # A name that already arrived from the more authoritative source.
                # First writer wins; nothing is overwritten and nothing is deleted.
                skipped.append(d.name)
                continue
            try:
                shutil.copytree(d, target)
                copied.append(d.name)
            except OSError as e:
                logger.warning("skill '%s' not copied from %s: %s", d.name, src, e)
                skipped.append(d.name)
        # The registry is what the HUD and `run_skill` actually read, so a folder
        # copied without its entry is invisible. Merge entries for what we took,
        # never replacing one that is already there.
        legacy_reg = _read_json(src / "skill_registry.json", {})
        for name, row in (legacy_reg.get("skills") or {}).items():
            if name not in registry["skills"] and (dest / name).is_dir():
                registry["skills"][name] = row
                found = True
        if found:
            sources.append(str(src))

    summary = {"at": time.time(), "sources": sources,
               "copied": copied, "skipped": skipped,
               "registered": len(registry["skills"])}
    try:
        if registry["skills"]:
            (dest / "skill_registry.json").write_text(
                json.dumps(registry, indent=2, ensure_ascii=False), encoding="utf-8")
        marker.write_text(json.dumps(summary, indent=2, ensure_ascii=False),
                          encoding="utf-8")
    except OSError as e:
        logger.warning("skill migration marker not written: %s", e)
        return summary
    if copied:
        logger.info("skills moved to %s: %d copied, %d already there (from %s) — "
                    "the old copies are UNTOUCHED", dest, len(copied), len(skipped),
                    ", ".join(sources) or "nowhere")
    return summary


def resolve() -> Path:
    """The directory `asee` should use, migration already done.

    Called once at import. Never raises: a failure here would take the SKILLS
    tab, the marketplace and every skill tool down with it.
    """
    dest = skills_dir()
    try:
        if not _writable(dest):
            fallback = legacy_dirs()[0]
            logger.warning("skills staying at %s — %s could not be created",
                           fallback, dest)
            fallback.mkdir(parents=True, exist_ok=True)
            return fallback
        migrate_once(dest)
    except Exception as e:  # noqa: BLE001 — never let this stop the import
        logger.warning("skill folder setup failed (%s) — using %s", e, dest)
    return dest


__all__ = ["skills_dir", "legacy_dirs", "migrate_once", "resolve", "MARKER",
           "BOOKKEEPING"]
