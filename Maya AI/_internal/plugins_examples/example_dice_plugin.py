"""Maya example plugin — a working template you can copy.

This is a REAL, working Maya plugin. Copy this file anywhere, edit the two functions
and the MAYA_PLUGIN block, then add it from Maya HUD → PLUGINS → "Add plugin file".

A plugin is just a normal .py file that defines:
  1. one or more plain Python functions (your tools), and
  2. a module-level dict called MAYA_PLUGIN that tells Maya about them.

No special imports, no framework. Return a short string from each tool — that is what
Maya reads back to the user.
"""

import random


# ── 1) Your tool functions ──────────────────────────────────────────────────
def roll_dice(sides: int = 6, count: int = 1) -> str:
    """Roll `count` dice with `sides` faces and return the results."""
    sides = max(2, min(1000, int(sides)))
    count = max(1, min(20, int(count)))
    rolls = [random.randint(1, sides) for _ in range(count)]
    total = sum(rolls)
    if count == 1:
        return f"🎲 Rolled a d{sides}: {rolls[0]}"
    return f"🎲 Rolled {count}×d{sides}: {rolls} — total {total}"


def flip_coin() -> str:
    """Flip a coin and return heads or tails."""
    return "🪙 " + random.choice(["Heads", "Tails"])


# ── 2) Tell Maya about the tools ────────────────────────────────────────────
# `parameters` uses plain JSON-schema. Leave it out for a no-argument tool.
MAYA_PLUGIN = {
    "name": "dice_and_coin",
    "description": "Fun randomizers — roll dice and flip a coin.",
    "tools": [
        {
            "name": "roll_dice",
            "description": (
                "Roll one or more dice. Use when the user asks to roll a die/dice, "
                "e.g. 'roll a d20' or 'roll two dice'."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "sides": {"type": "integer", "description": "Faces per die (default 6)"},
                    "count": {"type": "integer", "description": "How many dice (default 1)"},
                },
                "required": [],
            },
            "function": roll_dice,
        },
        {
            "name": "flip_coin",
            "description": "Flip a coin. Use when the user asks to flip a coin or decide heads/tails.",
            # No parameters — omit the key entirely.
            "function": flip_coin,
        },
    ],
}
