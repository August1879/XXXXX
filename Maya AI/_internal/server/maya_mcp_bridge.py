"""stdio MCP server that hands Hermes a few of Maya's tools.

Hermes launches this as a subprocess (`mcp_servers.maya` in its config.yaml). It does
NOT import Maya's tools — it forwards every call over the HUD WebSocket to the RUNNING
Maya process, because that is where the things that matter live:

* the authority guards (`mission_engine.guard_call`),
* the audit log,
* the approvals queue and its HUD cards,
* and the one browser session that is attached to the user's real Chrome. Importing
  `browser_agent` here would open a SECOND CDP session against the same browser and
  fight the first one for tabs.

So this file stays deliberately thin: speak MCP on stdin/stdout, speak Maya's RPC on a
socket, and translate. All the judgement is on the other end.

Run manually to check it:  python -m server.maya_mcp_bridge --selftest
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
from pathlib import Path

# Launched by Hermes from an arbitrary cwd — make Maya's package importable regardless.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

logger = logging.getLogger("maya-mcp-bridge")

_RPC_TIMEOUT = 900.0          # a browser mission can legitimately take minutes


def _hud_url() -> str:
    port = (os.environ.get("MAYA_HUD_WS_PORT") or "").strip() or "7070"
    return f"ws://127.0.0.1:{port}"


def _hud_token() -> str:
    """The bridge's credential (hud_ws_bridge.py, 2026-12-11): the launch token when
    Maya started us -- it is in this environment with the port -- else the install
    token Maya makes for exactly this case, a bridge child launched by an outside
    agent's config."""
    tok = (os.environ.get("MAYA_HUD_TOKEN") or "").strip()
    if tok:
        return tok
    path = Path(os.environ.get("APPDATA") or os.path.expanduser("~")) / "Maya" / "hud_token"
    try:
        return path.read_text(encoding="ascii").strip()
    except OSError:
        return ""


async def _rpc(method: str, payload: dict, timeout: float = 60.0) -> dict:
    """One request/response against Maya's HUD socket."""
    import websockets

    rid = f"mcp-{os.getpid()}-{int(asyncio.get_running_loop().time() * 1000)}"
    async with websockets.connect(_hud_url(), max_size=16 * 1024 * 1024,
                                  open_timeout=10) as ws:
        # The bridge takes a caller on this launch's token, as the first frame, and
        # closes 1008 whoever comes without it.
        token = _hud_token()
        if token:
            await ws.send(json.dumps({"type": "auth", "token": token}))
        await ws.send(json.dumps(
            {"type": "rpc", "rid": rid, "method": method, "payload": payload}))
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            raw = await asyncio.wait_for(
                ws.recv(), timeout=max(1.0, deadline - asyncio.get_running_loop().time()))
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            # The HUD socket is a broadcast channel: push events for the UI arrive on it
            # too, so anything that is not OUR reply gets skipped rather than parsed.
            if msg.get("type") == "rpc_result" and msg.get("rid") == rid:
                if not msg.get("ok"):
                    raise RuntimeError(str(msg.get("error") or "Maya ne mana kar diya"))
                return msg.get("result") or {}
    raise TimeoutError(f"Maya '{method}' ka jawab {timeout:.0f}s me nahi aaya")


async def _tool_specs() -> list[dict]:
    try:
        res = await _rpc("agent_tool_list", {}, timeout=15)
        return list(res.get("tools") or [])
    except Exception as e:  # noqa: BLE001
        # Maya not running: advertise nothing rather than advertising tools that will
        # fail on every call. Hermes then plans without a browser instead of planning
        # around one it cannot actually use.
        logger.warning("Maya se tool list nahi mili (%s) — koi tool advertise nahi kar raha", e)
        return []


async def _serve() -> int:
    try:
        import mcp.types as types
        from mcp.server import Server
        from mcp.server.stdio import stdio_server
    except ImportError:
        print("ERROR: the 'mcp' package is not installed in this interpreter. "
              "Run: python scripts/install_hermes.py --mcp", file=sys.stderr)
        return 2

    specs = await _tool_specs()
    app = Server("maya")

    @app.list_tools()
    async def list_tools() -> list:
        return [
            types.Tool(name=s["name"], description=s["description"],
                       inputSchema=s.get("schema") or {"type": "object"})
            for s in specs
        ]

    @app.call_tool()
    async def call_tool(name: str, arguments: dict) -> list:
        try:
            res = await _rpc("agent_tool",
                             {"tool": name, "args": arguments or {}, "agent": "hermes",
                              # Which mission this child belongs to. Maya resolves
                              # publish authority from the mission's own task text —
                              # the child never gets to assert it, it only says who
                              # it is. Set by hermes_mission when it spawns us.
                              "mission": os.environ.get("MAYA_MISSION_ID", "")},
                             timeout=_RPC_TIMEOUT)
            text = str(res.get("result") or "")
        except Exception as e:  # noqa: BLE001 — a raise here just hangs Hermes
            text = (f"Error: Maya tak pahunch nahi payi ({e}). Maya chal rahi hai? "
                    "Is tool ke bina hi aage badho aur report me bata do.")
        return [types.TextContent(type="text", text=text)]

    async with stdio_server() as (rx, tx):
        await app.run(rx, tx, app.create_initialization_options())
    return 0


async def _selftest() -> int:
    print(f"HUD socket: {_hud_url()}")
    specs = await _tool_specs()
    if not specs:
        print("FAIL: no tools — is Maya running?")
        return 1
    for s in specs:
        print(f"  • {s['name']}: {s['description'][:80]}")
    print("\nCalling search_web through the bridge…")
    try:
        res = await _rpc("agent_tool",
                         {"tool": "search_web", "args": {"query": "hello"},
                          "agent": "selftest"}, timeout=60)
        print("  ->", str(res.get("result"))[:200])
    except Exception as e:  # noqa: BLE001
        print("  FAIL:", e)
        return 1
    print("\nA tool that is NOT on the whitelist must be refused:")
    res = await _rpc("agent_tool",
                     {"tool": "pc_run_terminal_command",
                      "args": {"command": "echo hi"}, "agent": "selftest"}, timeout=30)
    ok = "not a tool this bridge exposes" in str(res.get("result"))
    print("  ->", "PASS" if ok else "FAIL", str(res.get("result"))[:120])
    return 0 if ok else 1


def main() -> int:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    if "--selftest" in sys.argv:
        return asyncio.run(_selftest())
    return asyncio.run(_serve())


if __name__ == "__main__":
    raise SystemExit(main())
