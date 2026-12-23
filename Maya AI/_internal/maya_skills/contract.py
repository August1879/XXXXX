"""The ``~/MayaSkills/`` folder contract — shipped, versioned, never generated prose.

Exactly the argument ``maya_agents/contract.py`` makes, one folder over: Claude Code
reads ``SKILLS.md`` from the working directory, so the user opens ``~/MayaSkills`` in
VS Code, says *"is skill me ye theek kar do"*, and the coding agent already knows what
a skill is, how it is invoked, and what it may not do — with no explanation from them.

That makes this a **shipped artifact**. A wrong ``SKILLS.md`` produces skills that fail
their own install-time smoke test, so a drifted contract is a bug, not stale docs.

**The rules section is not written here — it is `asee._CODEGEN_SYSTEM` verbatim.** That
string is what Maya's own generator is held to, so quoting it is the only way the two
cannot drift: there is one contract and both readers get the same bytes. A paraphrase
would have been out of date the first time somebody edited the generator.
"""

from __future__ import annotations

import logging
from pathlib import Path

logger = logging.getLogger("maya-skills-contract")

SCHEMA_VERSION = 1
_USER_SECTION = "## User notes"


def _rules() -> str:
    """The generator's own contract, quoted. Never restated — see the module docstring."""
    try:
        from maya_skills.asee import _CODEGEN_SYSTEM

        return str(_CODEGEN_SYSTEM).strip()
    except Exception as e:  # noqa: BLE001 — the folder is still worth scaffolding
        logger.debug("codegen contract unavailable: %s", e)
        return "(Maya ka generator contract load nahi hua — asee.py dekho.)"


def skills_md() -> str:
    return f"""<!-- maya-skills-contract v{SCHEMA_VERSION} — Maya isko upgrade par
     dobara likhti hai. "## User notes" ke neeche jo tum likhoge wo bacha rehta hai. -->

# Maya Skills — the contract

Ek **skill** ek chhota standalone program hai jo Maya zaroorat padne par chalati hai.
Ye tumhara code hai: kholo, padho, badlo. Isi folder ko VS Code me kholkar Claude Code
se bolo *"is skill me ye theek kar do"* — ye file usko poora contract bata degi.

## 1. Do tarah ki skills

| type | file | kya hai |
|---|---|---|
| **python** | `skill.py` | ek script. Maya `python skill.py` chalati hai, stdout padh kar Boss ko sunati hai. |
| **prompt** | `SKILL.md` | knowledge. Koi code nahi — Maya ise apne system prompt me daal kar khud follow karti hai. |

## 2. Folder layout

```
~/MayaSkills/
  SKILLS.md              ye file (Maya ship karti hai; upgrade par refresh)
  README.md              chhota intro
  skill_registry.json    kaunsi skill, kaunsa version active hai  ← Maya likhti hai
  skill_logs/            run logs                                 ← Maya likhti hai
  skill_backups/         delete/rollback se pehle ki copy         ← Maya likhti hai
  <skill_name>/
    v1/
      skill.py           ya SKILL.md
      skill.json         optional manifest (name, description, version, author)
    v2/                  har badlav ek naya version — v1 kabhi delete nahi hota
```

**Version ke andar edit karo, uske bahar nahi.** `skill_registry.json` batati hai
kaunsa version active hai; usko haath se badalne ki zaroorat nahi — HUD me Rollback
hai.

## 3. `skill.py` ka contract

Ye wahi rules hain jinke against Maya khud skill likhti hai. Naya skill likhte waqt
inhi ko follow karo, warna install ke waqt ka test-run fail hoga:

```
{_rules()}
```

## 4. Test kaise karo

Skill ko waise hi chalao jaise Maya chalati hai — folder ke andar se, khaali stdin ke
saath:

```powershell
cd "$env:USERPROFILE\\MayaSkills\\<skill_name>\\v1"
"" | python skill.py
```

Pass ka matlab: exit code 0, aur stdout me ek aisi line jo Boss ko bol kar samajh aaye.
Empty stdin par bhi kaam karna chahiye — install ka test yahi karta hai.

## 5. Badlav ke baad

HUD → SKILLS → **Reload**. Naya skill file save karne ke baad turant chalta hai; naya
*tool* (plugin) sirf agle Live session me aata hai.

## 6. Kya mat karo

- `input()` mat use karo — koi terminal nahi hai, skill hamesha ke liye atak jayegi.
- 15 second se lamba mat chalao — Maya wait karti hai aur Boss chup baitha hai.
- `skill_registry.json`, `skill_logs/`, `skill_backups/` haath se mat likho.
- Password/API key file me mat likho — `os.environ` se padho.

{_USER_SECTION}

(Yahan tumhara likha hua Maya kabhi nahi mitati.)
"""


README_MD = """# MayaSkills

Ye tumhara folder hai. Har skill apne folder me, apne version me.

- Poora contract: **SKILLS.md** — VS Code me ye folder kholo aur Claude Code se bolo
  *"ek skill banao jo X kare"*; wo SKILLS.md khud padh legi.
- Skill add/delete/rollback karna ho to Maya ka HUD → **SKILLS** tab.
- Maya se bolo bhi kaam karta hai: *"ek skill banao jo mera bijli ka bill nikale"*.

Purani skills `~/.maya/skills` (ya dev me repo ke `maya_skills/`) me thi. Wo copy ki
gayi hain, **hataayi nahi** — purani jagah waise hi padi hai.
"""


def ensure(force: bool = False) -> tuple[bool, str]:
    """Create/refresh ~/MayaSkills/ with the contract and the README.

    Idempotent. ``SKILLS.md`` is rewritten when its version marker is older than
    ``SCHEMA_VERSION``, preserving everything under "## User notes" — an upgrade
    must never eat what the user wrote. ``README.md`` is only written when missing.
    """
    # asee's resolved directory, not `paths.skills_dir()`: when ~/MayaSkills cannot
    # be created, `resolve()` keeps the skills where they are, and a contract written
    # to the folder they are NOT in documents nothing.
    from maya_skills.asee import _SKILLS_DIR

    root = _SKILLS_DIR
    try:
        root.mkdir(parents=True, exist_ok=True)
        md = root / "SKILLS.md"
        current = md.read_text(encoding="utf-8", errors="replace") if md.is_file() else ""
        marker = f"maya-skills-contract v{SCHEMA_VERSION}"
        # served brain: a served build before its bundle has no rules to quote; then nothing is
        # written (the next ensure() writes it). Never a SKILLS.md without its rules.
        if (force or marker not in current) and _rules():
            keep = current.split(_USER_SECTION, 1)[1] if _USER_SECTION in current else ""
            text = skills_md()
            if keep.strip():
                text = text.split(_USER_SECTION)[0] + _USER_SECTION + keep
            md.write_text(text, encoding="utf-8")
        readme = root / "README.md"
        if not readme.is_file():
            readme.write_text(README_MD, encoding="utf-8")
        return True, str(root)
    except OSError as e:
        logger.warning("MayaSkills scaffold failed: %s", e)
        return False, str(e)


def contract_version(root: "Path | None" = None) -> int:
    """Which contract version is on disk — 0 when absent or unreadable."""
    import re as _re

    from maya_skills.asee import _SKILLS_DIR

    md = (root or _SKILLS_DIR) / "SKILLS.md"
    try:
        m = _re.search(r"maya-skills-contract v(\d+)",
                       md.read_text(encoding="utf-8", errors="replace"))
        return int(m.group(1)) if m else 0
    except OSError:
        return 0


__all__ = ["ensure", "contract_version", "skills_md", "SCHEMA_VERSION"]
