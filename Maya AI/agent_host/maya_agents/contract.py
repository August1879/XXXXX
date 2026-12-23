"""The `~/MayaAgents/` folder contract — shipped, versioned, never generated prose.

Claude Code reads `AGENTS.md` automatically from its working directory. That is the
whole mechanism behind the workflow this exists for: the user opens `~/MayaAgents/` in
VS Code, says *"ek naya agent banao jo X kare"*, and Claude Code already knows the
shape — the manifest schema, the entrypoint signature, the permission model, the IPC,
what the smoke test must assert — without the user explaining anything.

So this file is a **shipped artifact**. A wrong `AGENTS.md` makes Claude Code produce
agents that fail Maya's smoke test, which is why `SCHEMA_VERSION` is asserted by
`scripts/test_maya_agents.py` and a drifted contract counts as a bug, not as stale docs.

`ensure()` is idempotent and preserves everything the user wrote under
`## User notes` — an upgrade must never eat their own additions.
"""

from __future__ import annotations

import logging
from pathlib import Path

from maya_agents import SCHEMA_VERSION, agents_dir

logger = logging.getLogger("maya-agents-contract")

_USER_SECTION = "## User notes"

#: The contract's text, with two slots `_agents_md()` fills. A plain constant so a served build
#: serves it (served brain); `AGENTS_MD` is the filled text.
_AGENTS_MD_TEMPLATE = __import__('prompt_store').served('maya_agents.contract:_AGENTS_MD_TEMPLATE')

README_MD = """# MayaAgents

Yahan aapke apne agents rehte hain — asli Python, aapke, jo Maya chalati hai.

## Naya agent kaise banaye

**Bol kar:** *"Maya, ek agent banao jo mere Downloads ke invoices sort kare"* — Maya
khud code likhegi, test karegi, aur HUD me register kar degi.

**Khud se:** HUD → AGENTS → MY AGENTS → CREATE, ya is folder ko VS Code me khol kar
Claude Code se bolo *"ek naya agent banao jo X kare"*. `AGENTS.md` me poora contract
likha hai, to usse aur kuch samjhane ki zarurat nahi.

## Behtar kaise banaye

HUD → AGENTS → MY AGENTS → **Open in VS Code** ya **Upgrade with Claude Code**. Aap
apne agent me kuch bhi badal sakte ho — Maya dobara check nahi karti, kyunki wo aapki
machine aur aapka agent hai. Agar kuch toot jaye to run fail hoga aur Maya asli error
bata degi; pehle check karna ho to **Test** button hai.

## Kahan kya hai

- `AGENTS.md` — poora technical contract (Claude Code isi ko padhta hai)
- `_template/` — ek chalta-firta example, wahi se copy hota hai
- `<agent>/.maya/history.jsonl` — har run: kya hua, kitni der, kitna kharcha

## Dhyan rakhne wali baat

Agent ko utni hi permission do jitni chahiye. `network: false` ka matlab hai wo
internet nahi chhoo sakta, `shell: false` matlab commands nahi chala sakta —
`llm: true` pe har run ka thoda API kharcha aata hai, wo HUD card pe dikhta hai.
"""


TEMPLATE_AGENT_YAML = """id: hello-agent
name: Hello Agent
version: 1.0.0
description: Ek chhota example — batata hai ek agent kaisa dikhta hai
built_with: hand
entrypoint: agent.py:run
triggers:
  voice: []
  schedule: ""
permissions:
  filesystem: []
  network: false
  maya_tools: []
  shell: false
  llm: false
timeout_seconds: 120
"""

TEMPLATE_AGENT_PY = '''"""The worked example AGENTS.md refers to. Copy this shape.

Deliberately stdlib-only and permission-free: it is what a new agent starts as, and
it proves the harness end to end without needing anything granted to it.
"""

from __future__ import annotations


async def run(task: str, ctx) -> str:
    """Do the job. Return ONE short sentence for Maya to say out loud."""
    ctx.log(f"shuru: {task[:60]}")

    # Real work goes here. Anything slow should ctx.log() as it goes, so the user
    # sees progress in the HUD instead of a spinner.
    words = len((task or "").split())

    ctx.log("ho gaya")
    return f"Kaam ho gaya — request me {words} shabd the."
'''

TEMPLATE_SMOKE_PY = '''"""Proves the agent imports and runs. Must exit 0 before Maya registers it."""

import asyncio
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from agent import run  # noqa: E402


class FakeCtx:
    """Everything AgentContext exposes, stubbed. No network, no tools, no LLM."""

    workspace = pathlib.Path(".")
    task = "smoke"

    def log(self, msg):
        pass

    def read(self, path):
        return ""

    def write(self, path, text):
        pass

    async def tool(self, name, **kwargs):
        return ""

    async def llm(self, *args, **kwargs):
        return "{}"


out = asyncio.run(run("smoke test", FakeCtx()))
assert isinstance(out, str) and out.strip(), "run() must return a non-empty string"
print("smoke ok:", out[:60])
'''

TEMPLATE_README = """# Hello Agent

Ye ek example agent hai — `_template/` se copy hota hai jab naya agent banta hai.

Kya karta hai: request me kitne shabd the, wo gin kar batata hai. Bas.

Kaise chalta hai:
- HUD → AGENTS → MY AGENTS → RUN
- ya Maya ko bolo (agar `triggers.voice` me kuch daala ho)

Isme kuch bhi permission nahi chahiye — na files, na internet, na shell.
"""


def _agents_md() -> str:
    """AGENTS.md as written to disk. "" while a served build has no bundle yet (served brain)."""
    if not _AGENTS_MD_TEMPLATE:
        return ""
    return (_AGENTS_MD_TEMPLATE.replace("{schema_version}", str(SCHEMA_VERSION), 1)
            .replace("{user_section}", _USER_SECTION, 1))


def __getattr__(name: str):
    if name == "AGENTS_MD":
        return _agents_md()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def ensure(force: bool = False) -> tuple[bool, str]:
    """Create/refresh ~/MayaAgents/ with the contract, README and template.

    Idempotent. `AGENTS.md` is rewritten when its version marker is older than
    SCHEMA_VERSION, preserving everything under "## User notes" — an upgrade must
    never eat what the user wrote. README and the template are only written when
    missing, because those are the user's to edit freely.
    """
    root = agents_dir()
    try:
        root.mkdir(parents=True, exist_ok=True)

        md = root / "AGENTS.md"
        current = md.read_text(encoding="utf-8", errors="replace") if md.is_file() else ""
        marker = f"maya-agents-contract v{SCHEMA_VERSION}"
        text = _agents_md()
        # served brain: with no text yet (a served build before its bundle) nothing is written;
        # the next ensure() writes it. Never an AGENTS.md without the contract.
        if text and (force or marker not in current):
            keep = ""
            if _USER_SECTION in current:
                keep = current.split(_USER_SECTION, 1)[1]
            if keep.strip():
                text = text.split(_USER_SECTION)[0] + _USER_SECTION + keep
            md.write_text(text, encoding="utf-8")

        readme = root / "README.md"
        if not readme.is_file():
            readme.write_text(README_MD, encoding="utf-8")

        tpl = root / "_template"
        tpl.mkdir(exist_ok=True)
        (tpl / "tests").mkdir(exist_ok=True)
        for rel, body in (("agent.yaml", TEMPLATE_AGENT_YAML),
                          ("agent.py", TEMPLATE_AGENT_PY),
                          ("README.md", TEMPLATE_README),
                          ("requirements.txt", ""),
                          ("tests/test_smoke.py", TEMPLATE_SMOKE_PY)):
            p = tpl / rel
            if not p.is_file():
                p.write_text(body, encoding="utf-8")
        return True, str(root)
    except OSError as e:
        logger.warning("MayaAgents scaffold failed: %s", e)
        return False, str(e)


def contract_version(root: "Path | None" = None) -> int:
    """Which contract version is on disk — 0 when absent or unreadable."""
    import re as _re

    md = (root or agents_dir()) / "AGENTS.md"
    try:
        m = _re.search(r"maya-agents-contract v(\d+)",
                       md.read_text(encoding="utf-8", errors="replace"))
        return int(m.group(1)) if m else 0
    except OSError:
        return 0
