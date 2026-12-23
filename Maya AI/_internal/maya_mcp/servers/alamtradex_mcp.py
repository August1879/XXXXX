#!/usr/bin/env python3
"""AlamTradex as Maya tools — an MCP server over the trading hub's own LAN API.

    python alamtradex_mcp.py            # stdio: JSON-RPC 2.0, one message per line

AlamTradex (a Go/Win32 MT5 trading hub for XAUUSD and BTCUSD) serves a JSON API on
``127.0.0.1:8787`` for its Android companion. This file wraps that API as MCP tools so
Maya — or any MCP host — can read the account, the positions, the bots and the
analysis, switch bots and risk, and (when the app allows it) trade.

Nothing here talks to the broker directly: every call goes through AlamTradex, so its
Risk Guard, trading lock, REAL arming and retired-strategy refusals apply unchanged.
The raw MT5 bridge on :8797 (no auth, no guard) is never used.

Configuration (environment; Maya writes these from its catalog entry):
    ALAM_HOST        host:port of the API            default 127.0.0.1:8787
    ALAM_TOKEN       the token to send               default: read from ALAM_TOKEN_FILE
    ALAM_TOKEN_FILE  where AlamTradex v0.42.54+ writes its static token
                     default %APPDATA%\\AlamTradex\\api_token.txt
    ALAM_TIMEOUT     seconds per call                default 30

Routes marked "v0.42.54" need the Maya build of AlamTradex; on an older build the
tool answers with that sentence instead of a bare 404. Stdlib only: no dependency,
runs on Maya's bundled CPython.

Tool names carry a verb Maya's mission guard reads: every tool that moves money has
``order`` in its name (``alam_place_order``, ``alam_close_every_order``, …), so a
sub-agent mission is refused them and only the voice session — Boss's own words —
can trade.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

SERVER_NAME = "alamtradex"
SERVER_VERSION = "0.42.54"
PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")

MONEY_NOTE = ("This moves money on the user's MT5 account the moment AlamTradex allows it "
              "(Risk Guard, trading lock and REAL arming still apply). State the account type "
              "(DEMO/REAL) in the reply.")

INSTRUCTIONS = (
    "AlamTradex is the user's MT5 trading hub (Gold XAUUSD and Bitcoin BTCUSD). "
    "Read tools are free to use. Tools with 'order' in the name place, close or change real "
    "broker positions immediately when the app allows it: use them only on an explicit "
    "instruction naming the symbol, side and lot, and always say whether the account is "
    "DEMO or REAL. Symbols: 'gold' = XAUUSD, 'btc' = BTCUSD. Timeframes: M1 M5 M15 M30 H1 "
    "H4 D1. Modes: SWING, INTRADAY, SCALP. If a tool says the route needs v0.42.54, the "
    "user must install the Maya build of AlamTradex."
)


# ---- transport ------------------------------------------------------------------------

def _log(msg: str) -> None:
    try:
        sys.stderr.write(f"[alamtradex-mcp] {msg}\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass


def _host() -> str:
    h = (os.environ.get("ALAM_HOST") or "127.0.0.1:8787").strip()
    if h.startswith("http://") or h.startswith("https://"):
        return h.rstrip("/")
    return "http://" + h.rstrip("/")


def _token_file() -> str:
    p = (os.environ.get("ALAM_TOKEN_FILE") or "").strip()
    if p:
        return p
    base = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    return os.path.join(base, "AlamTradex", "api_token.txt")


def _token() -> str:
    t = (os.environ.get("ALAM_TOKEN") or "").strip()
    if t:
        return t
    try:
        with open(_token_file(), "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


class ApiError(Exception):
    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


def _timeout(default: float) -> float:
    try:
        return float(os.environ.get("ALAM_TIMEOUT") or default)
    except ValueError:
        return default


def api(method: str, path: str, body: dict | None = None, query: dict | None = None,
        timeout: float = 30.0, needs_maya_build: bool = False) -> object:
    """One call to AlamTradex. Raises ApiError with a sentence the model can repeat."""
    tok = _token()
    if not tok:
        raise ApiError("AlamTradex token nahi mila: ALAM_TOKEN set karo, ya AlamTradex v0.42.54 "
                       f"(Maya build) ek baar chalao — wo {_token_file()} bana deta hai.")
    url = _host() + path
    if query:
        q = {k: v for k, v in query.items() if v not in (None, "")}
        if q:
            url += "?" + urllib.parse.urlencode(q)
    data = None
    headers = {"X-Alam-Token": tok, "Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=_timeout(timeout)) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raw = b""
        try:
            raw = e.read()
        except Exception:  # noqa: BLE001
            pass
        detail = ""
        try:
            detail = str(json.loads(raw.decode("utf-8", "replace")).get("error") or "")
        except Exception:  # noqa: BLE001
            detail = raw.decode("utf-8", "replace")[:300]
        if e.code == 401:
            raise ApiError("AlamTradex ne token reject kiya (401). ALAM_TOKEN me purana pairing "
                           "code ho to hata do; static token api_token.txt se padha jata hai aur "
                           "sirf isi PC se chalta hai.", 401) from None
        if e.code == 404:
            if needs_maya_build:
                raise ApiError("Ye route is AlamTradex build me nahi hai (404): v0.42.54 (Maya "
                               "build) install karo.", 404) from None
            raise ApiError(f"AlamTradex: route nahi mila ({path}).", 404) from None
        if e.code == 405:
            raise ApiError(f"AlamTradex: {detail or 'method not allowed'}", 405) from None
        raise ApiError(f"AlamTradex ({e.code}): {detail or 'request refused'}", e.code) from None
    except urllib.error.URLError as e:
        raise ApiError(f"AlamTradex chal nahi raha ya {_host()} par jawab nahi de raha "
                       f"({getattr(e, 'reason', e)}). App kholo aur phir try karo.") from None
    except TimeoutError:
        raise ApiError(f"AlamTradex ne {int(_timeout(timeout))} s me jawab nahi diya ({path}).") from None
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:  # noqa: BLE001
        return {"raw": raw.decode("utf-8", "replace")[:2000]}


# ---- shaping ----------------------------------------------------------------------------

def canonical(sym: str | None, default: str = "XAUUSD") -> str:
    s = (sym or "").strip().upper()
    if s in ("", None):
        return default
    if s in ("GOLD", "XAU", "XAUUSD", "SONA"):
        return "XAUUSD"
    if s in ("BTC", "BITCOIN", "BTCUSD"):
        return "BTCUSD"
    return s


def _iso(ts: int | float | None) -> str:
    try:
        if not ts:
            return ""
        if ts > 10_000_000_000:
            ts = ts / 1000.0
        return datetime.fromtimestamp(float(ts), tz=timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M")
    except Exception:  # noqa: BLE001
        return str(ts)


def _pick(d: dict, keys: list[str]) -> dict:
    return {k: d.get(k) for k in keys if k in d}


def _positions_brief(pos: list) -> list:
    out = []
    for p in pos or []:
        if not isinstance(p, dict):
            continue
        out.append(_pick(p, ["ticket", "symbol", "side", "volume", "price_open", "price_current",
                             "sl", "tp", "profit", "swap", "comment"]))
    return out


def shape_status(st: dict) -> dict:
    out = _pick(st, ["version", "account_type", "account_is_demo", "mt5_connected", "mt5_login",
                     "broker_server", "broker_company", "account_currency", "balance", "equity",
                     "floating_pl", "daily_pl", "daily_pl_verified", "margin_free", "margin_level",
                     "trading_locked", "real_trading_armed", "live_enabled", "auto_trading",
                     "auto_profiles", "ema_signal_profiles", "fast_scalp_auto",
                     "profit_ladder_gold_auto", "profit_ladder_btc_auto", "trades_today",
                     "max_trades", "risk_per_trade_pct", "daily_loss_limit_pct", "max_lot",
                     "consecutive_losses", "cooldown_until", "status_text", "ai_configured"])
    for k in ("mt", "mt5_login"):
        if k in st and "mt5_login" not in out:
            out["mt5_login"] = st.get(k)
    pos = st.get("positions") or []
    out["open_positions"] = len(pos) if isinstance(pos, list) else 0
    out["positions"] = _positions_brief(pos)[:10]
    j = st.get("journal") or []
    if isinstance(j, list):
        out["journal_tail"] = [f"{e.get('time', '')[:16]} {e.get('event', '')}: {e.get('detail', '')}"[:200]
                               for e in j[-5:] if isinstance(e, dict)]
    return out


def shape_rates(r: dict, limit: int) -> dict:
    rates = r.get("rates") or []
    rows = [[_iso(x.get("time")), x.get("open"), x.get("high"), x.get("low"), x.get("close")]
            for x in rates[-limit:] if isinstance(x, dict)]
    summary = {}
    if rates:
        highs = [x.get("high") for x in rates if isinstance(x.get("high"), (int, float))]
        lows = [x.get("low") for x in rates if isinstance(x.get("low"), (int, float))]
        last = rates[-1] if isinstance(rates[-1], dict) else {}
        summary = {"candles": len(rates), "window_high": max(highs) if highs else None,
                   "window_low": min(lows) if lows else None, "last_close": last.get("close"),
                   "last_time": _iso(last.get("time"))}
    return {"canonical": r.get("canonical"), "symbol": r.get("symbol"), "timeframe": r.get("timeframe"),
            "summary": summary, "columns": ["time", "open", "high", "low", "close"], "rows": rows}


def shape_history(h: dict, limit: int = 30) -> dict:
    deals = h.get("deals") or []
    by_symbol: dict[str, float] = {}
    for d in deals:
        if not isinstance(d, dict):
            continue
        amt = float(d.get("profit") or 0) + float(d.get("commission") or 0) + float(d.get("swap") or 0) + float(d.get("fee") or 0)
        by_symbol[d.get("symbol") or "?"] = round(by_symbol.get(d.get("symbol") or "?", 0.0) + amt, 2)
    rows = []
    for d in deals[-limit:]:
        if not isinstance(d, dict):
            continue
        rows.append({"time": _iso(d.get("time")), **_pick(d, ["ticket", "position_id", "symbol", "side", "entry",
                                                              "volume", "price", "profit", "commission", "swap", "comment"])})
    return {"from": _iso(h.get("from")), "to": _iso(h.get("to")), "deals": h.get("count", len(deals)),
            "net_profit": h.get("net_profit"), "net_by_symbol": by_symbol, "last_deals": rows}


# ---- tools --------------------------------------------------------------------------------

def _schema(props: dict | None = None, required: list[str] | None = None) -> dict:
    s: dict = {"type": "object", "properties": props or {}}
    if required:
        s["required"] = required
    return s


_SYMBOL = {"type": "string", "description": "XAUUSD/gold or BTCUSD/btc (default XAUUSD)"}
_TF = {"type": "string", "description": "M1, M5, M15, M30, H1, H4, D1 (default M15)"}
_MODE = {"type": "string", "enum": ["SWING", "INTRADAY", "SCALP"], "description": "auto-trade lane"}
_TICKET = {"type": "integer", "description": "the open position's MT5 ticket (from alam_positions)"}
_DAYS = {"type": "integer", "description": "how many days back (default 30)"}

TOOLS: list[dict] = [
    # --- read ----------------------------------------------------------------------------
    {"name": "alam_ping", "description": "Check the AlamTradex connection: version, account type, locked/armed, which token worked. Use first when something fails. (connection check, chal raha hai?)",
     "schema": _schema()},
    {"name": "alam_status", "description": "AlamTradex dashboard in one call: account, balance/equity, floating and daily P&L, lock/arming, every bot's on/off, open positions and the last journal lines. (status batao, kya chal raha hai)",
     "schema": _schema()},
    {"name": "alam_account", "description": "MT5 account numbers: balance, equity, margin, leverage, daily P&L, demo/real. (balance kitna, equity)",
     "schema": _schema()},
    {"name": "alam_positions", "description": "Open MT5 positions with ticket, symbol, side, lot, open price, SL/TP and floating profit. (open trades, positions dikhao)",
     "schema": _schema()},
    {"name": "alam_quotes", "description": "Live bid/ask for gold and bitcoin (or the symbols given). (gold ka rate, btc price abhi)",
     "schema": _schema({"symbols": {"type": "string", "description": "comma-separated, default XAUUSD,BTCUSD"}})},
    {"name": "alam_symbol", "description": "One broker symbol's details: bid/ask, spread, lot min/max/step, contract size. With q= search the broker's symbol list instead. (v0.42.54)",
     "schema": _schema({"symbol": _SYMBOL, "q": {"type": "string", "description": "search text; lists matching broker symbols"}})},
    {"name": "alam_rates", "description": "OHLC candles for a symbol and timeframe, newest last, with window high/low and last close. (chart data, candles, M15 ka data) (v0.42.54)",
     "schema": _schema({"symbol": _SYMBOL, "timeframe": _TF, "count": {"type": "integer", "description": "candles, 10-200 (default 60)"}})},
    {"name": "alam_history", "description": "Closed deals from the broker for the last N days (or from/to dates): net profit, net by symbol, the last deals. (trade history, kitna kamaya is hafte) (v0.42.54)",
     "schema": _schema({"days": _DAYS, "from": {"type": "string", "description": "YYYY-MM-DD"}, "to": {"type": "string", "description": "YYYY-MM-DD"}})},
    {"name": "alam_analysis", "description": "AlamTradex's own analysis. kind: market (strategy score/trend/setup for a mode), ai_consensus (its multi-model AI view, slow), ema_signal (Buy Sell Signal lane), fast_scalp (Scalping Faster lane), profit_ladder, reversal (M5/M15 reversal scan), why (the last reason each auto lane did or did not trade). (analysis karo, market kis side, setup hai kya, trade kyun nahi liya)",
     "schema": _schema({"kind": {"type": "string", "enum": ["market", "ai_consensus", "ema_signal", "fast_scalp", "profit_ladder", "reversal", "why"]},
                        "symbol": _SYMBOL, "mode": _MODE,
                        "refresh": {"type": "boolean", "description": "ai_consensus: recompute instead of the 5-min cache"}}, ["kind"])},
    {"name": "alam_diagnostics", "description": "Logs and health. kind: opportunities (recent bot decisions with reasons), profit_protection (SL manager telemetry), exit_trace (why positions closed), bot_performance (P&L per bot from broker deals), report (summary: trades, win rate, profit factor), alerts (STRONG BUY/SELL trend alerts), news (macro calendar: CPI/NFP/FOMC and the Trade-on-News lane), scanner (Chrome TradingView scanner health), local_ai (free local AI status). (report dikhao, news kab hai, scanner chal raha hai)",
     "schema": _schema({"kind": {"type": "string", "enum": ["opportunities", "profit_protection", "exit_trace", "bot_performance", "report", "alerts", "news", "scanner", "local_ai"]},
                        "days": _DAYS, "n": {"type": "integer", "description": "how many entries (opportunities/scanner)"}}, ["kind"])},
    {"name": "alam_journal", "description": "The app's journal: the last N events (orders, bot switches, locks, failures). (journal, log dikhao, kya hua tha) (v0.42.54)",
     "schema": _schema({"n": {"type": "integer", "description": "entries, default 20, max 200"}})},
    {"name": "alam_bots", "description": "Every bot lane and whether it is on: Auto Trade (swing/intraday/scalp per symbol), Buy Sell Signal, EMA Pro arm, Scalping Faster, Profit Ladder, Trade on News; plus which strategies are retired. (kaunse bot on hain) (v0.42.54)",
     "schema": _schema()},
    {"name": "alam_risk", "description": "Risk Guard settings: risk per trade %, daily loss limit %, profit ceiling %, max trades/lot/spread, min RR, spread limits, today's counters. (risk settings) (v0.42.54)",
     "schema": _schema()},
    # --- switches (no money) -----------------------------------------------------------------
    {"name": "alam_lock_trading", "description": "EMERGENCY LOCK: block every new order and auto trade now; open positions stay open. (trading band karo, sab rok do, lock)",
     "schema": _schema()},
    {"name": "alam_unlock_trading", "description": "Clear the trading lock. (trading unlock karo, chalu karo)",
     "schema": _schema()},
    {"name": "alam_arm_real", "description": "Arm REAL-account trading for this session; the user must have said the exact phrase ARM REAL. Disarms with alam_disarm_real.",
     "schema": _schema({"phrase": {"type": "string", "description": "must be exactly 'ARM REAL'"}}, ["phrase"])},
    {"name": "alam_disarm_real", "description": "Disarm REAL-account trading for this session. (real trading band)",
     "schema": _schema()},
    {"name": "alam_set_auto_trading", "description": "Master Auto Trade on/off. (auto trading on karo / band karo)",
     "schema": _schema({"enabled": {"type": "boolean"}}, ["enabled"])},
    {"name": "alam_set_auto_mode", "description": "Turn one auto-trade lane on/off for a symbol: SWING, INTRADAY or SCALP. (gold scalping on karo, btc swing band karo)",
     "schema": _schema({"symbol": _SYMBOL, "mode": _MODE, "enabled": {"type": "boolean"}}, ["mode", "enabled"])},
    {"name": "alam_set_bot", "description": "Switch one named bot lane on/off: ema_signal (Buy Sell Signal, per symbol), fast_scalp (Scalping Faster), profit_ladder (per symbol), ema_pro (EMA Signal Pro session arm), news (Trade on News, gold only). The app may refuse (MT5 not connected, locked, REAL not armed) and says why. (v0.42.54)",
     "schema": _schema({"lane": {"type": "string", "enum": ["ema_signal", "fast_scalp", "profit_ladder", "ema_pro", "news"]},
                        "enabled": {"type": "boolean"}, "symbol": _SYMBOL}, ["lane", "enabled"])},
    {"name": "alam_enable_all_bots", "description": "The home page's ENABLE ALL: every store-managed lane on for the connected, unlocked account. Reports what was enabled and what was skipped. (sab bot on karo) (v0.42.54)",
     "schema": _schema()},
    {"name": "alam_all_bots_off", "description": "Switch every bot lane off (Auto Trade, all modes, Buy Sell Signal, Scalping Faster, Profit Ladder, EMA Pro arm, Trade on News). Open positions stay open. (sab bot band karo) (v0.42.54)",
     "schema": _schema()},
    {"name": "alam_set_risk", "description": "Change Risk Guard settings; only the fields given change. risk_per_trade_pct <= 5, daily_loss_limit_pct <= 100. spread_limits is {SYMBOL: points}. (risk 1 percent karo, daily loss 3 percent) (v0.42.54)",
     "schema": _schema({"risk_per_trade_pct": {"type": "number"}, "daily_loss_limit_pct": {"type": "number"},
                        "max_lot": {"type": "number"}, "max_spread_points": {"type": "number"},
                        "min_rr": {"type": "number"}, "max_trades": {"type": "integer"},
                        "profit_ceiling_pct": {"type": "number"},
                        "spread_limits": {"type": "string", "description": "JSON object {\"XAUUSD\": 40}"}})},
    {"name": "alam_open_page", "description": "Open a page in the AlamTradex window: HOME, CHART (with symbol and timeframe), POSITIONS, REPORTS, AUTO TRADE, AI + ML ENGINE. (chart kholo, positions dikhao screen pe)",
     "schema": _schema({"page": {"type": "string", "description": "HOME | CHART | POSITIONS | REPORTS | AUTO TRADE | AI + ML ENGINE"}, "symbol": _SYMBOL, "timeframe": _TF}, ["page"])},
    {"name": "alam_export_report", "description": "Write the Reports page's CSV for a date range into Documents\\AlamTradex Reports and return the file path. (report nikalo, CSV banao) (v0.42.54)",
     "schema": _schema({"days": _DAYS, "from": {"type": "string", "description": "YYYY-MM-DD"}, "to": {"type": "string", "description": "YYYY-MM-DD"}})},
    {"name": "alam_ask", "description": "Ask AlamTradex's own AI assistant a question with its live trading context (needs the user's Gemini/OpenAI key configured in the app). (Alam se poocho)",
     "schema": _schema({"text": {"type": "string"}}, ["text"])},
    {"name": "alam_command", "description": "Send a plain Hinglish/English command to AlamTradex's built-in command executor (open chart, lock, auto on/off, analysis, 'trade le' …). Prefer the specific tools; use this for something they do not cover.",
     "schema": _schema({"text": {"type": "string"}}, ["text"])},
    {"name": "alam_paper_trade", "description": "Practice ledger only, no broker: open a paper position (symbol, side, lot, entry, sl, tp) or close one with close_id (+ pnl). (paper trade, practice)",
     "schema": _schema({"symbol": _SYMBOL, "side": {"type": "string", "enum": ["BUY", "SELL"]}, "lot": {"type": "number"},
                        "entry": {"type": "number"}, "sl": {"type": "number"}, "tp": {"type": "number"},
                        "close_id": {"type": "string", "description": "paper position id to close instead"},
                        "pnl": {"type": "number", "description": "with close_id: realised P&L"}})},
    # --- money: 'order' in the name = refused inside missions, voice only --------------------
    {"name": "alam_order_check", "description": "Dry run before a trade: broker margin check, bid/ask, spread, lot limits, account type and whether trading is locked or armed. Nothing is placed. (v0.42.54)",
     "schema": _schema({"symbol": _SYMBOL, "side": {"type": "string", "enum": ["BUY", "SELL"]}, "volume": {"type": "number", "description": "lot, e.g. 0.01"},
                        "sl": {"type": "number"}, "tp": {"type": "number"}}, ["symbol", "side", "volume"])},
    {"name": "alam_place_order", "description": "Place a MARKET order through AlamTradex's Risk Guard: symbol, BUY/SELL, lot, optional SL/TP (prices). " + MONEY_NOTE + " (gold 0.01 buy karo)",
     "schema": _schema({"symbol": _SYMBOL, "side": {"type": "string", "enum": ["BUY", "SELL"]}, "volume": {"type": "number", "description": "lot, e.g. 0.01"},
                        "sl": {"type": "number", "description": "stop-loss price, 0 = none"}, "tp": {"type": "number", "description": "take-profit price, 0 = none"},
                        "deviation": {"type": "integer", "description": "max slippage points (default 20)"},
                        "allow_duplicate": {"type": "boolean", "description": "allow a second position in the same direction"}}, ["symbol", "side", "volume"])},
    {"name": "alam_close_order", "description": "Close ONE open position by ticket. " + MONEY_NOTE + " (position band karo, ticket 123 close)",
     "schema": _schema({"ticket": _TICKET, "deviation": {"type": "integer"}}, ["ticket"])},
    {"name": "alam_close_every_order", "description": "Close EVERY open position, or only a symbol and/or side. " + MONEY_NOTE + " (sab positions band karo, saare gold close) (v0.42.54)",
     "schema": _schema({"symbol": {"type": "string", "description": "only this symbol (optional)"}, "side": {"type": "string", "enum": ["BUY", "SELL"], "description": "only this side (optional)"}})},
    {"name": "alam_partial_close_order", "description": "Close part of a position: volume must be less than the open lot. " + MONEY_NOTE + " (aadha close karo) (v0.42.54)",
     "schema": _schema({"ticket": _TICKET, "volume": {"type": "number", "description": "lot to close"}}, ["ticket", "volume"])},
    {"name": "alam_modify_order", "description": "Change a position's stop-loss and/or take-profit (prices; 0 removes). " + MONEY_NOTE + " (SL badlo, TP set karo) (v0.42.54)",
     "schema": _schema({"ticket": _TICKET, "sl": {"type": "number"}, "tp": {"type": "number"}}, ["ticket"])},
    {"name": "alam_breakeven_order", "description": "Move a position's stop-loss to its open price (break-even); TP unchanged. " + MONEY_NOTE + " (breakeven pe lagao) (v0.42.54)",
     "schema": _schema({"ticket": _TICKET}, ["ticket"])},
]


def _bool(v, default=None):
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return bool(v)
    if isinstance(v, str):
        s = v.strip().lower()
        if s in ("1", "true", "yes", "on", "haan", "ha"):
            return True
        if s in ("0", "false", "no", "off", "nahi"):
            return False
    return default


def _num(v, default=None):
    try:
        if v is None or v == "":
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def _int(v, default=0):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def _range_q(a: dict) -> dict:
    return {"days": _int(a.get("days"), 0) or None, "from": a.get("from"), "to": a.get("to")}


def call_tool(name: str, a: dict) -> object:  # noqa: C901, PLR0911, PLR0912 — one switch reads best
    a = a or {}
    sym = canonical(a.get("symbol"))
    if name == "alam_ping":
        try:
            return api("GET", "/api/v1/maya/ping", needs_maya_build=True)
        except ApiError as e:
            if e.status == 404:
                h = api("GET", "/health")
                return {"ok": True, "note": "connected, but this AlamTradex build has no Maya routes (needs v0.42.54)", "health": h}
            raise
    if name == "alam_status":
        return shape_status(api("GET", "/api/v1/status"))
    if name == "alam_account":
        return api("GET", "/api/v1/mt5/account")
    if name == "alam_positions":
        pos = api("GET", "/api/v1/mt5/positions")
        brief = _positions_brief(pos if isinstance(pos, list) else [])
        return {"count": len(brief), "floating_profit": round(sum(float(p.get("profit") or 0) for p in brief), 2), "positions": brief}
    if name == "alam_quotes":
        syms = ",".join(canonical(s) for s in str(a.get("symbols") or "XAUUSD,BTCUSD").split(",") if s.strip())
        return api("GET", "/api/v1/mt5/quotes", query={"symbols": syms}, needs_maya_build=True)
    if name == "alam_symbol":
        if a.get("q"):
            out = api("GET", "/api/v1/mt5/symbols", query={"q": a.get("q")}, needs_maya_build=True)
            rows = out if isinstance(out, list) else []
            return {"count": len(rows), "symbols": [_pick(x, ["name", "description", "digits", "trade_mode"]) for x in rows[:60] if isinstance(x, dict)]}
        return api("GET", "/api/v1/mt5/symbol", query={"symbol": sym}, needs_maya_build=True)
    if name == "alam_rates":
        count = max(10, min(200, _int(a.get("count"), 60)))
        tf = (a.get("timeframe") or "M15").strip().upper()
        return shape_rates(api("GET", "/api/v1/mt5/rates", query={"symbol": sym, "timeframe": tf, "count": count}, needs_maya_build=True), count)
    if name == "alam_history":
        return shape_history(api("GET", "/api/v1/mt5/history", query=_range_q(a), needs_maya_build=True))
    if name == "alam_analysis":
        kind = str(a.get("kind") or "market").lower()
        if kind == "market":
            return api("GET", "/api/v1/analysis", query={"symbol": sym, "mode": (a.get("mode") or "").upper()}, timeout=25)
        if kind == "ai_consensus":
            return api("GET", "/api/v1/ai-consensus", query={"symbol": sym, "refresh": "1" if _bool(a.get("refresh")) else ""}, timeout=80)
        if kind == "ema_signal":
            return api("GET", "/api/v1/analysis/ema-signal", query={"symbol": sym}, timeout=25, needs_maya_build=True)
        if kind == "fast_scalp":
            return api("GET", "/api/v1/analysis/fast-scalp", query={"symbol": sym}, timeout=25, needs_maya_build=True)
        if kind == "profit_ladder":
            return api("GET", "/api/v1/analysis/profit-ladder", timeout=25, needs_maya_build=True)
        if kind == "reversal":
            return api("GET", "/api/v1/analysis/reversal", query={"symbol": sym}, timeout=25, needs_maya_build=True)
        if kind == "why":
            return api("GET", "/api/v1/analysis/why", query={"symbol": a.get("symbol") and sym, "mode": (a.get("mode") or "").upper()}, needs_maya_build=True)
        raise ApiError(f"unknown analysis kind {kind!r}")
    if name == "alam_diagnostics":
        kind = str(a.get("kind") or "").lower()
        days = _int(a.get("days"), 0) or None
        n = _int(a.get("n"), 0) or None
        table = {
            "opportunities": ("/api/v1/opportunities", {"n": n or 30}, True),
            "profit_protection": ("/api/v1/profit-protection", {}, True),
            "exit_trace": ("/api/v1/exit-trace", {"days": days or 7}, True),
            "bot_performance": ("/api/v1/bot-performance", {"days": days or 30}, True),
            "report": ("/api/v1/report-summary", {"days": days or 30}, False),
            "alerts": ("/api/v1/alerts", {}, False),
            "news": ("/api/v1/news/watch", {}, True),
            "scanner": ("/api/v1/scanner", {"n": n or 10}, True),
            "local_ai": ("/api/v1/local-ai-status", {}, False),
        }
        if kind not in table:
            raise ApiError(f"unknown diagnostics kind {kind!r}; one of {', '.join(table)}")
        path, q, maya = table[kind]
        return api("GET", path, query=q, timeout=30, needs_maya_build=maya)
    if name == "alam_journal":
        return api("GET", "/api/v1/journal", query={"n": max(1, min(200, _int(a.get("n"), 20)))}, needs_maya_build=True)
    if name == "alam_bots":
        return api("GET", "/api/v1/bots", needs_maya_build=True)
    if name == "alam_risk":
        return api("GET", "/api/v1/risk", needs_maya_build=True)
    if name == "alam_lock_trading":
        return api("POST", "/api/v1/lock", body={})
    if name == "alam_unlock_trading":
        return api("POST", "/api/v1/unlock", body={})
    if name == "alam_arm_real":
        phrase = str(a.get("phrase") or "").strip().upper()
        if phrase != "ARM REAL":
            raise ApiError("REAL trading arms only on the exact phrase 'ARM REAL' from the user.")
        return api("POST", "/api/v1/arm-real", body={"phrase": "ARM REAL"})
    if name == "alam_disarm_real":
        return api("POST", "/api/v1/disarm-real", body={})
    if name == "alam_set_auto_trading":
        return api("POST", "/api/v1/auto", body={"enabled": bool(_bool(a.get("enabled"), False))})
    if name == "alam_set_auto_mode":
        return api("POST", "/api/v1/auto-mode", body={"symbol": sym, "mode": str(a.get("mode") or "INTRADAY").upper(), "enabled": bool(_bool(a.get("enabled"), False))})
    if name == "alam_set_bot":
        lane = str(a.get("lane") or "").lower()
        on = bool(_bool(a.get("enabled"), False))
        routes = {"ema_signal": ("/api/v1/bots/ema-signal", {"symbol": sym, "enabled": on}),
                  "fast_scalp": ("/api/v1/bots/fast-scalp", {"enabled": on}),
                  "profit_ladder": ("/api/v1/bots/profit-ladder", {"symbol": sym, "enabled": on}),
                  "ema_pro": ("/api/v1/bots/ema-pro-arm", {"enabled": on}),
                  "news": ("/api/v1/bots/news-auto", {"enabled": on})}
        if lane not in routes:
            raise ApiError(f"unknown lane {lane!r}; one of {', '.join(routes)}")
        path, body = routes[lane]
        return api("POST", path, body=body, needs_maya_build=True)
    if name == "alam_enable_all_bots":
        return api("POST", "/api/v1/bots/enable-all", body={}, needs_maya_build=True)
    if name == "alam_all_bots_off":
        return api("POST", "/api/v1/bots/all-off", body={}, needs_maya_build=True)
    if name == "alam_set_risk":
        out: dict = {}
        fields = {k: _num(a.get(k)) for k in ("risk_per_trade_pct", "daily_loss_limit_pct", "max_lot", "max_spread_points", "min_rr")}
        body = {k: v for k, v in fields.items() if v is not None}
        if a.get("max_trades") not in (None, ""):
            body["max_trades"] = _int(a.get("max_trades"))
        if body:
            out["risk"] = api("POST", "/api/v1/risk", body=body, needs_maya_build=True)
        if a.get("spread_limits"):
            lim = a.get("spread_limits")
            if isinstance(lim, str):
                try:
                    lim = json.loads(lim)
                except ValueError:
                    raise ApiError("spread_limits must be a JSON object like {\"XAUUSD\": 40}") from None
            out["spread_limits"] = api("POST", "/api/v1/risk/spread-limits", body={"limits": lim}, needs_maya_build=True)
        if _num(a.get("profit_ceiling_pct")) is not None:
            out["profit_ceiling"] = api("POST", "/api/v1/risk/profit-ceiling", body={"pct": _num(a.get("profit_ceiling_pct"))}, needs_maya_build=True)
        if not out:
            raise ApiError("nothing to change: give at least one risk field")
        return out
    if name == "alam_open_page":
        return api("POST", "/api/v1/ui/open", body={"page": str(a.get("page") or ""), "symbol": a.get("symbol") and sym, "timeframe": (a.get("timeframe") or "").upper()}, needs_maya_build=True)
    if name == "alam_export_report":
        body = {k: v for k, v in _range_q(a).items() if v}
        body["format"] = "CSV"
        return api("POST", "/api/v1/report/export", body=body, timeout=130, needs_maya_build=True)
    if name == "alam_ask":
        return api("POST", "/api/v1/assistant", body={"text": str(a.get("text") or "")}, timeout=60)
    if name == "alam_command":
        return api("POST", "/api/v1/assistant/action", body={"text": str(a.get("text") or "")}, timeout=70)
    if name == "alam_paper_trade":
        if a.get("close_id"):
            return api("POST", "/api/v1/close-paper", body={"ID": str(a.get("close_id")), "PNL": _num(a.get("pnl"), 0.0)})
        return api("POST", "/api/v1/paper-trade", body={"Symbol": sym, "Side": str(a.get("side") or "BUY").upper(), "Lot": _num(a.get("lot"), 0.01),
                                                      "Entry": _num(a.get("entry"), 0.0), "SL": _num(a.get("sl"), 0.0), "TP": _num(a.get("tp"), 0.0)})
    if name == "alam_order_check":
        return api("POST", "/api/v1/mt5/order-check", body={"symbol": sym, "side": str(a.get("side") or "").upper(), "volume": _num(a.get("volume"), 0.0),
                                                           "sl": _num(a.get("sl"), 0.0), "tp": _num(a.get("tp"), 0.0)}, needs_maya_build=True)
    if name == "alam_place_order":
        side = str(a.get("side") or "").upper()
        vol = _num(a.get("volume"), 0.0)
        if side not in ("BUY", "SELL") or not vol or vol <= 0:
            raise ApiError("place_order needs side BUY/SELL and a positive lot volume")
        out = api("POST", "/api/v1/mt5/order", body={"symbol": sym, "side": side, "volume": vol, "sl": _num(a.get("sl"), 0.0), "tp": _num(a.get("tp"), 0.0),
                                                     "deviation": _int(a.get("deviation"), 20) or 20, "allow_duplicate": bool(_bool(a.get("allow_duplicate"), False))}, timeout=40)
        return _with_account(out, f"{side} {vol} {sym} sent")
    if name == "alam_close_order":
        out = api("POST", "/api/v1/mt5/close", body={"ticket": _int(a.get("ticket")), "deviation": _int(a.get("deviation"), 20) or 20}, timeout=40)
        return _with_account(out, f"close #{_int(a.get('ticket'))} sent")
    if name == "alam_close_every_order":
        body = {"symbol": canonical(a.get("symbol"), "") if a.get("symbol") else "", "side": str(a.get("side") or "").upper()}
        out = api("POST", "/api/v1/mt5/close-all", body=body, timeout=80, needs_maya_build=True)
        return _with_account(out, "close-all sent")
    if name == "alam_partial_close_order":
        out = api("POST", "/api/v1/mt5/partial-close", body={"ticket": _int(a.get("ticket")), "volume": _num(a.get("volume"), 0.0)}, timeout=40, needs_maya_build=True)
        return _with_account(out, "partial close sent")
    if name == "alam_modify_order":
        body: dict = {"ticket": _int(a.get("ticket"))}
        if _num(a.get("sl")) is not None:
            body["sl"] = _num(a.get("sl"))
        if _num(a.get("tp")) is not None:
            body["tp"] = _num(a.get("tp"))
        out = api("POST", "/api/v1/mt5/modify", body=body, timeout=40, needs_maya_build=True)
        return _with_account(out, "modify sent")
    if name == "alam_breakeven_order":
        out = api("POST", "/api/v1/mt5/breakeven", body={"ticket": _int(a.get("ticket"))}, timeout=40, needs_maya_build=True)
        return _with_account(out, "break-even sent")
    raise ApiError(f"unknown tool {name}")


def _with_account(out: object, did: str) -> object:
    """A money tool's reply names the account it acted on, so the model cannot forget to."""
    try:
        st = api("GET", "/api/v1/status", timeout=8)
        acct = {"account_type": st.get("account_type"), "mt5_login": st.get("mt5_login") or st.get("mt"),
                "real_trading_armed": st.get("real_trading_armed"), "balance": st.get("balance"), "equity": st.get("equity")}
    except Exception as e:  # noqa: BLE001
        acct = {"note": f"account read failed: {e}"}
    if isinstance(out, dict):
        return {"did": did, "account": acct, **out}
    return {"did": did, "account": acct, "result": out}


# ---- JSON-RPC loop -----------------------------------------------------------------------

def _text(obj: object) -> str:
    try:
        s = json.dumps(obj, ensure_ascii=False, default=str)
    except Exception:  # noqa: BLE001
        s = str(obj)
    if len(s) > 14000:
        s = s[:14000] + " …[truncated]"
    return s


def handle(msg: dict) -> dict | None:
    rid = msg.get("id")
    method = str(msg.get("method") or "")
    params = msg.get("params") or {}
    if method == "initialize":
        want = str(params.get("protocolVersion") or "")
        return {"jsonrpc": "2.0", "id": rid, "result": {
            "protocolVersion": want if want in PROTOCOLS else PROTOCOLS[-1],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            "instructions": INSTRUCTIONS}}
    if method.startswith("notifications/"):
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": rid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": [
            {"name": t["name"], "description": t["description"], "inputSchema": t["schema"]} for t in TOOLS]}}
    if method == "tools/call":
        name = str(params.get("name") or "")
        args = params.get("arguments") or {}
        if not any(t["name"] == name for t in TOOLS):
            return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32602, "message": f"unknown tool {name}"}}
        started = time.monotonic()
        try:
            out = call_tool(name, args if isinstance(args, dict) else {})
            _log(f"{name} ok in {time.monotonic() - started:.1f}s")
            return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": _text(out)}], "isError": False}}
        except ApiError as e:
            _log(f"{name} refused: {e}")
            return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": str(e)}], "isError": True}}
        except Exception as e:  # noqa: BLE001
            _log(f"{name} crashed: {e!r}")
            return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": f"alamtradex tool error: {e!r}"}], "isError": True}}
    if rid is None:
        return None
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"method not found: {method}"}}


def main() -> int:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    _log(f"ready; host {_host()}; token {'env' if os.environ.get('ALAM_TOKEN') else _token_file()}")
    while True:
        line = stdin.readline()
        if not line:
            return 0
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line.decode("utf-8"))
        except Exception:  # noqa: BLE001
            continue
        msgs = msg if isinstance(msg, list) else [msg]
        replies = []
        for m in msgs:
            if not isinstance(m, dict):
                continue
            rep = handle(m)
            if rep is not None:
                replies.append(rep)
        if not replies:
            continue
        payload = replies if isinstance(msg, list) else replies[0]
        stdout.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
        stdout.flush()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
