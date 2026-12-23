"""Skill Installer — import Maya skill packages from folder / zip / GitHub / marketplace.

Complements the ASEE engine (asee.py, which *generates* skills with Gemini) by letting
skills come from outside:

    install_from_path(path)          → local folder or .zip skill package
    install_from_github(repo_url)    → GitHub repo (zipball download, no git needed)
    fetch_marketplace_index()        → curated index.json from the marketplace repo
    install_from_marketplace(name)   → download + hash-verify + install one entry
    get_prompt_skills_context()      → SKILL.md prompt-skills block for the system prompt

Skill package format (a folder):

    my_skill/
    ├── skill.json     manifest: {name, description, version, author, type, entry, requirements}
    ├── skill.py       executable Python skill (type: "python")
    └── SKILL.md       instructions/knowledge skill (type: "prompt")

skill.json is optional — type is inferred (skill.py present → python, only SKILL.md → prompt).
Installed skills live in the same versioned layout ASEE uses
(maya_skills/<name>/v<N>/ or ~/.maya/skills/<name>/v<N>/ when frozen) and share
skill_registry.json, so run/list/delete/rollback tools work on them unchanged.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shutil
import subprocess
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path

from maya_skills.asee import (
    _SKILLS_DIR,
    _TIMEOUT_SEC,
    _backup,
    _get_registry,
    _next_version,
    _run_code,
    _save_registry,
)

logger = logging.getLogger("maya-skill-installer")

_MARKETPLACE_INDEX_URL_DEFAULT = (
    "https://raw.githubusercontent.com/HunterisLive-1/maya-skills-marketplace/main/index.json"
)

_NAME_RE = re.compile(r"^[a-z0-9_]{2,64}$")
_PACKAGE_FILES = ("skill.json", "skill.py", "SKILL.md")
_MAX_SKILL_FILE_BYTES = 512 * 1024        # single file cap inside a package
_MAX_PROMPT_SKILL_CHARS = 12_000          # per SKILL.md when injected into prompt


def _marketplace_index_url() -> str:
    import os
    return (os.environ.get("MAYA_SKILL_MARKETPLACE_URL") or "").strip() or _MARKETPLACE_INDEX_URL_DEFAULT


# ── Manifest ──────────────────────────────────────────────────────────────────

def _normalize_name(name: str) -> str:
    return (name or "").strip().lower().replace("-", "_").replace(" ", "_")


def _read_manifest(folder: Path) -> tuple[dict | None, str]:
    """Load + validate skill.json (or infer one). Returns (manifest, error)."""
    manifest: dict = {}
    mf = folder / "skill.json"
    if mf.is_file():
        try:
            manifest = json.loads(mf.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as e:
            return None, f"skill.json invalid: {e}"
        if not isinstance(manifest, dict):
            return None, "skill.json must be a JSON object"

    has_py = (folder / "skill.py").is_file()
    has_md = (folder / "SKILL.md").is_file()
    if not has_py and not has_md:
        return None, "no skill.py or SKILL.md found — not a skill package"

    name = _normalize_name(manifest.get("name") or folder.name)
    if not _NAME_RE.match(name):
        return None, f"invalid skill name '{name}' (use snake_case, 2-64 chars)"

    stype = (manifest.get("type") or "").strip().lower()
    if not stype:
        stype = "python" if has_py else "prompt"
    if stype not in ("python", "prompt"):
        return None, f"unknown skill type '{stype}' (expected 'python' or 'prompt')"
    if stype == "python" and not has_py:
        return None, "type is 'python' but skill.py is missing"
    if stype == "prompt" and not has_md:
        return None, "type is 'prompt' but SKILL.md is missing"

    reqs = manifest.get("requirements") or []
    if not isinstance(reqs, list):
        reqs = []

    return {
        "name": name,
        "description": str(manifest.get("description") or "").strip()
                        or f"Imported skill '{name}'",
        "version": str(manifest.get("version") or "1.0.0"),
        "author": str(manifest.get("author") or "unknown"),
        "type": stype,
        "requirements": [str(r) for r in reqs],
    }, ""


# ── Registry (adds source metadata on top of ASEE's schema) ───────────────────

def _register_installed(manifest: dict, version: str, source: str, source_url: str) -> None:
    reg = _get_registry()
    entry = reg["skills"].setdefault(manifest["name"], {
        "description": manifest["description"],
        "created_at": datetime.now().isoformat(),
        "history": [],
    })
    entry["active_version"] = version
    entry["description"] = manifest["description"]
    entry["last_updated"] = datetime.now().isoformat()
    entry["skill_type"] = manifest["type"]
    entry["source"] = source
    entry["source_url"] = source_url
    entry["author"] = manifest["author"]
    entry["pkg_version"] = manifest["version"]
    entry["history"].append({
        "version": version,
        "installed": datetime.now().isoformat(),
        "source": source,
    })
    if len(entry["history"]) > 10:
        entry["history"] = entry["history"][-10:]
    _save_registry(reg)


# ── Folder / zip install ──────────────────────────────────────────────────────

def install_from_folder(folder: str | Path, source: str = "local", source_url: str = "") -> dict:
    """Validate + test + install one skill package folder. Returns a result dict."""
    folder = Path(folder).expanduser()
    if not folder.is_dir():
        return {"success": False, "message": f"Folder not found: {folder}"}

    manifest, err = _read_manifest(folder)
    if manifest is None:
        return {"success": False, "message": err}

    for fname in _PACKAGE_FILES:
        fp = folder / fname
        if fp.is_file() and fp.stat().st_size > _MAX_SKILL_FILE_BYTES:
            return {"success": False, "message": f"{fname} too large (>{_MAX_SKILL_FILE_BYTES // 1024} KB)"}

    name = manifest["name"]
    _backup(name)
    version = _next_version(name)
    dest = _SKILLS_DIR / name / version
    dest.mkdir(parents=True, exist_ok=True)

    for fname in _PACKAGE_FILES:
        src = folder / fname
        if src.is_file():
            shutil.copy(src, dest / fname)
    # Persist the resolved manifest so the installed copy is self-describing.
    (dest / "skill.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    test_output = ""
    if manifest["type"] == "python":
        try:
            rc, stdout, stderr = _run_code(dest / "skill.py", "", _TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            shutil.rmtree(dest, ignore_errors=True)
            return {"success": False,
                    "message": f"Skill test run timed out after {_TIMEOUT_SEC}s — not installed."}
        except OSError as e:
            shutil.rmtree(dest, ignore_errors=True)
            return {"success": False, "message": f"Skill test run failed to start: {e}"}
        if rc != 0:
            shutil.rmtree(dest, ignore_errors=True)
            return {"success": False,
                    "message": f"Skill test run failed (exit {rc}): {stderr[:400] or stdout[:400]}"}
        test_output = stdout[:1000]

    _register_installed(manifest, version, source, source_url)
    logger.info("Installed skill '%s' %s from %s", name, version, source)

    reqs_note = ""
    if manifest["requirements"]:
        reqs_note = (" NOTE: is skill ko ye packages chahiye (khud install nahi kiye): "
                     + ", ".join(manifest["requirements"]))
    return {
        "success": True,
        "skill_name": name,
        "version": version,
        "type": manifest["type"],
        "description": manifest["description"],
        "output": test_output,
        "message": f"Skill '{name}' {version} ({manifest['type']}) installed from {source}.{reqs_note}",
    }


def _extract_zip(zip_path: Path, dest: Path) -> None:
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            # Zip-slip guard: refuse entries escaping the extraction dir.
            target = (dest / info.filename).resolve()
            if not str(target).startswith(str(dest.resolve())):
                raise ValueError(f"unsafe zip entry: {info.filename}")
        zf.extractall(dest)


def _find_skill_folders(root: Path, max_depth: int = 3) -> list[Path]:
    """Folders under root that look like skill packages (skill.py or SKILL.md)."""
    found: list[Path] = []

    def _walk(d: Path, depth: int) -> None:
        if depth > max_depth or len(found) >= 25:
            return
        if (d / "skill.py").is_file() or (d / "SKILL.md").is_file():
            found.append(d)
            return  # don't descend into an already-found package
        for child in sorted(d.iterdir()):
            if child.is_dir() and not child.name.startswith((".", "__")):
                _walk(child, depth + 1)

    _walk(root, 0)
    return found


def install_from_path(path: str | Path, source: str = "local", source_url: str = "") -> dict:
    """Install from a local folder or a .zip file (auto-detected)."""
    path = Path(path).expanduser()
    if path.is_dir():
        pkgs = _find_skill_folders(path)
        if not pkgs:
            return {"success": False,
                    "message": f"No skill package (skill.py / SKILL.md) found under {path}"}
        if len(pkgs) == 1:
            return install_from_folder(pkgs[0], source, source_url)
        results = [install_from_folder(p, source, source_url) for p in pkgs]
        ok = [r for r in results if r.get("success")]
        return {
            "success": bool(ok),
            "installed": [r["skill_name"] for r in ok],
            "message": (f"{len(ok)}/{len(results)} skills installed: "
                        + ", ".join(r["skill_name"] for r in ok))
                       + "".join(f"\nFAILED: {r['message']}" for r in results if not r.get("success")),
        }
    if path.is_file() and path.suffix.lower() == ".zip":
        with tempfile.TemporaryDirectory(prefix="maya_skill_") as td:
            try:
                _extract_zip(path, Path(td))
            except (zipfile.BadZipFile, ValueError, OSError) as e:
                return {"success": False, "message": f"Zip extract failed: {e}"}
            return install_from_path(Path(td), source, source_url or str(path))
    return {"success": False, "message": f"Path is neither a folder nor a .zip: {path}"}


# ── GitHub install ────────────────────────────────────────────────────────────

def _parse_github_repo(url: str) -> tuple[str, str, str] | None:
    """'https://github.com/owner/repo[/tree/branch[/sub/dir]]' | 'owner/repo' →
    (owner/repo, branch, subdir). branch/subdir may be ''."""
    u = (url or "").strip().rstrip("/")
    u = re.sub(r"^(https?://)?(www\.)?github\.com/", "", u)
    u = re.sub(r"\.git$", "", u)
    parts = [p for p in u.split("/") if p]
    if len(parts) < 2:
        return None
    owner, repo = parts[0], parts[1]
    branch, subdir = "", ""
    if len(parts) >= 4 and parts[2] == "tree":
        branch = parts[3]
        subdir = "/".join(parts[4:])
    return f"{owner}/{repo}", branch, subdir


def _download_repo_zip(repo: str, branch: str = "") -> bytes:
    """Download a repo zipball via codeload (no auth, no git binary needed)."""
    import requests

    refs = [branch] if branch else ["main", "master"]
    last_err = ""
    for ref in refs:
        url = f"https://codeload.github.com/{repo}/zip/refs/heads/{ref}"
        try:
            r = requests.get(url, timeout=60)
            if r.status_code == 200:
                return r.content
            last_err = f"HTTP {r.status_code} for {ref}"
        except requests.RequestException as e:
            last_err = str(e)
    raise RuntimeError(f"GitHub download failed for {repo}: {last_err}")


def install_from_github(repo_url: str) -> dict:
    """Download a GitHub repo and install the skill package(s) inside it."""
    parsed = _parse_github_repo(repo_url)
    if not parsed:
        return {"success": False,
                "message": f"GitHub URL samajh nahi aaya: '{repo_url}' (expected github.com/owner/repo)"}
    repo, branch, subdir = parsed

    try:
        blob = _download_repo_zip(repo, branch)
    except RuntimeError as e:
        return {"success": False, "message": str(e)}

    with tempfile.TemporaryDirectory(prefix="maya_ghskill_") as td:
        tmp = Path(td)
        try:
            _extract_zip_bytes(blob, tmp)
        except (zipfile.BadZipFile, ValueError, OSError) as e:
            return {"success": False, "message": f"Zip extract failed: {e}"}
        # zipball wraps everything in a single "repo-ref/" root folder
        roots = [d for d in tmp.iterdir() if d.is_dir()]
        root = roots[0] if len(roots) == 1 else tmp
        target = (root / subdir) if subdir else root
        if not target.is_dir():
            return {"success": False, "message": f"Path '{subdir}' repo mein nahi mila."}
        return install_from_path(target, source="github", source_url=f"https://github.com/{repo}")


def _extract_zip_bytes(blob: bytes, dest: Path) -> None:
    with tempfile.NamedTemporaryFile(suffix=".zip", delete=False, dir=dest) as tf:
        tf.write(blob)
        tmp_zip = Path(tf.name)
    try:
        _extract_zip(tmp_zip, dest)
    finally:
        tmp_zip.unlink(missing_ok=True)


# ── Marketplace ───────────────────────────────────────────────────────────────

def dir_sha256(folder: Path, newlines: str = "") -> str:
    """Deterministic hash of a skill folder: sorted relpaths + file bytes.

    ``newlines`` normalises every file's line endings first: ``"lf"`` or
    ``"crlf"``. This is what publishers should hash with — see
    ``dir_hashes()`` for why.
    """
    h = hashlib.sha256()
    for fp in sorted(folder.rglob("*")):
        if fp.is_file():
            rel = fp.relative_to(folder).as_posix()
            data = fp.read_bytes()
            if newlines:
                data = data.replace(b"\r\n", b"\n")
                if newlines == "crlf":
                    data = data.replace(b"\n", b"\r\n")
            h.update(rel.encode("utf-8") + b"\0")
            h.update(data)
            h.update(b"\0")
    return h.hexdigest()


def dir_hashes(folder: Path) -> list[str]:
    """Every hash a *legitimate* copy of this folder can have.

    A skill package is text. Git rewrites line endings on checkout
    (``core.autocrlf``), so the same commit is CRLF on the publisher's Windows
    machine and LF in the zipball we download — and the raw-byte hash differs.
    That is exactly what happened: all ten marketplace skills were indexed from
    a CRLF checkout and every install failed "Hash verification FAILED" as if
    the files had been tampered with. Line endings are not tampering, so all
    three forms are accepted; anything that changes a real byte still fails.
    """
    return [dir_sha256(folder), dir_sha256(folder, "lf"), dir_sha256(folder, "crlf")]


def fetch_marketplace_index() -> dict:
    """Fetch + parse the marketplace index.json. Raises on network/parse errors."""
    import requests

    r = requests.get(_marketplace_index_url(), timeout=30)
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, dict) or not isinstance(data.get("skills"), list):
        raise ValueError("marketplace index.json malformed (missing 'skills' list)")
    return data


def install_from_marketplace(skill_name: str) -> dict:
    """Install one marketplace entry: download repo zip, verify sha256, install."""
    name = _normalize_name(skill_name)
    try:
        index = fetch_marketplace_index()
    except Exception as e:
        return {"success": False, "message": f"Marketplace index load failed: {e}"}

    entry = next((s for s in index["skills"]
                  if _normalize_name(str(s.get("name"))) == name), None)
    if entry is None:
        names = ", ".join(str(s.get("name")) for s in index["skills"][:20])
        return {"success": False,
                "message": f"'{skill_name}' marketplace mein nahi mila. Available: {names}"}

    repo = str(index.get("repo") or "HunterisLive-1/maya-skills-marketplace")
    branch = str(index.get("branch") or "main")
    rel_path = str(entry.get("path") or f"skills/{name}")

    try:
        blob = _download_repo_zip(repo, branch)
    except RuntimeError as e:
        return {"success": False, "message": str(e)}

    with tempfile.TemporaryDirectory(prefix="maya_mkt_") as td:
        tmp = Path(td)
        try:
            _extract_zip_bytes(blob, tmp)
        except (zipfile.BadZipFile, ValueError, OSError) as e:
            return {"success": False, "message": f"Zip extract failed: {e}"}
        roots = [d for d in tmp.iterdir() if d.is_dir()]
        root = roots[0] if len(roots) == 1 else tmp
        pkg = root / rel_path
        if not pkg.is_dir():
            return {"success": False, "message": f"Marketplace path '{rel_path}' repo mein nahi mila."}

        expected = str(entry.get("sha256") or "").strip().lower()
        if expected:
            candidates = dir_hashes(pkg)
            if expected not in candidates:
                logger.warning("marketplace hash mismatch for '%s': index=%s actual=%s",
                               name, expected, candidates[0])
                return {"success": False,
                        "message": (
                            f"Hash verification FAILED for '{name}' — index ke sha256 se files "
                            f"match nahi kar rahi (index: {expected[:12]}…, files: {candidates[0][:12]}…). "
                            "Install cancel kar diya. Ya to index purana hai (maintainer ko batao) "
                            "ya files badli gayi hain. GitHub se direct install kar sakte ho: "
                            f"https://github.com/{repo}/tree/{branch}/{rel_path}")}

        return install_from_folder(
            pkg, source="marketplace",
            source_url=f"https://github.com/{repo}/tree/{branch}/{rel_path}",
        )


# ── Prompt-skill context (SKILL.md → system prompt) ───────────────────────────

def _always_on(skill_md: str) -> bool:
    """A SKILL.md that asks to ride whole in every prompt: ``always: true`` in its front matter."""
    import re

    m = re.match(r"\s*---\s*\n(.*?)\n---", skill_md, re.S)
    return bool(m and re.search(r"(?im)^\s*always\s*:\s*(true|yes|on|1)\s*$", m.group(1)))


def get_prompt_skills_context(max_total_chars: int = 24_000) -> str:
    """The installed knowledge skills, for the system prompt: an INDEX (name + what it is for),
    and the whole text only when she asks for it with ``run_maya_skill(name)``.

    Until 2026-11-18 every SKILL.md rode whole in every prompt: on Hunter's PC two skills were
    9,396 characters (about 2,350 tokens) of every single turn, for a job done a few times a
    month. A skill that must always be in front of her says ``always: true`` in its front
    matter; MAYA_PROMPT_SKILLS_INLINE=1 brings the old shape back for all of them.
    """
    import os

    if (os.environ.get("MAYA_PROMPT_SKILLS_INLINE") or "").strip().lower() in ("1", "true", "yes", "on"):
        return _prompt_skills_inline(max_total_chars)
    reg = _get_registry()
    index: list[str] = []
    whole: list[str] = []
    total = 0
    for name, data in reg.get("skills", {}).items():
        if data.get("skill_type") != "prompt":
            continue
        ver = data.get("active_version")
        md_path = _SKILLS_DIR / name / ver / "SKILL.md" if ver else None
        if md_path is None or not md_path.is_file():
            continue
        try:
            content = md_path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if _always_on(content):
            block = f"### SKILL: {name}\n{content[:_MAX_PROMPT_SKILL_CHARS]}"
            if total + len(block) <= max_total_chars:
                whole.append(block)
                total += len(block)
                continue
        what = " ".join(str(data.get("description") or "").split())
        index.append(f"- {name}: {what[:200]}" if what else f"- {name}")
    if not index and not whole:
        return ""
    out = "[INSTALLED PROMPT SKILLS]\n"
    if index:
        out += ("Ye Boss ki install ki hui knowledge-skills hain. Jab kaam inme se kisi se mile, PEHLE "
                "run_maya_skill(\"<naam>\") chalao: wo us skill ke poore instructions lautata hai; phir "
                "unhi ke hisaab se kaam karo. Bina padhe andaaze se mat karo.\n" + "\n".join(index))
    if whole:
        out += ("\n\n" if index else "") + "Ye skills hamesha lagu hain:\n\n" + "\n\n".join(whole)
    return out


def _prompt_skills_inline(max_total_chars: int = 24_000) -> str:
    """Every installed prompt skill's SKILL.md, whole (the shape before 2026-11-18)."""
    reg = _get_registry()
    blocks: list[str] = []
    total = 0
    for name, data in reg.get("skills", {}).items():
        if data.get("skill_type") != "prompt":
            continue
        ver = data.get("active_version")
        if not ver:
            continue
        md_path = _SKILLS_DIR / name / ver / "SKILL.md"
        if not md_path.is_file():
            continue
        try:
            content = md_path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        content = content[:_MAX_PROMPT_SKILL_CHARS]
        block = f"### SKILL: {name}\n{content}"
        if total + len(block) > max_total_chars:
            break
        blocks.append(block)
        total += len(block)
    if not blocks:
        return ""
    return ("[INSTALLED PROMPT SKILLS]\n"
            "Ye Boss ki install ki hui knowledge-skills hain — inke instructions follow karo "
            "jab relevant task aaye:\n\n" + "\n\n".join(blocks))
