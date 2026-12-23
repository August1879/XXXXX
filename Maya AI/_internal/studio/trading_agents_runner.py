"""TradingAgents, run in a VISIBLE terminal for Boss to watch — simulation only.

Started by ``tool/trading_agents_tool.py`` with the TradingAgents venv's python, in its
own console window, so the four analysts, the bull/bear debate and the risk team scroll
past the way the coding agent's work scrolls in VS Code's terminal. This file has NO
Maya imports: it runs inside ``~/.maya/trading_agents_venv``, which knows nothing of
Maya, and everything it needs arrives in the environment:

* ``MAYA_TA_TICKER``, ``MAYA_TA_DATE``   — what to analyse (Yahoo symbol, ``.NS`` works).
* ``MAYA_TA_RESULT``                     — the JSON file Maya waits for.
* ``TRADINGAGENTS_LLM_PROVIDER``, ``TRADINGAGENTS_LLM_BACKEND_URL``, ``ANTHROPIC_API_KEY``
  — Maya's own agent endpoint with the licence credential (the SDK lane's pair), so no
  customer key is ever needed.
* ``MAYA_TA_ROUNDS`` — debate rounds (1 keeps a run near five minutes).

The decision is written as DATA (``signal`` is one of TradingAgents' five ratings or
``REVIEW``); the words Maya says about it are hers, and they always carry "simulation"
— `docs/trading_tools_plan.md`: real trading is OUT, by Hunter's word.
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path


def _say(msg: str) -> None:
    print(msg, flush=True)


def _write(result_path: str, payload: dict) -> None:
    try:
        Path(result_path).parent.mkdir(parents=True, exist_ok=True)
        tmp = result_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, result_path)
    except Exception as e:  # noqa: BLE001
        _say(f"[maya] result write failed: {e}")


def main() -> int:
    ticker = (os.environ.get("MAYA_TA_TICKER") or "").strip().upper()
    date = (os.environ.get("MAYA_TA_DATE") or "").strip() or time.strftime("%Y-%m-%d")
    result_path = os.environ.get("MAYA_TA_RESULT") or ""
    rounds = int(os.environ.get("MAYA_TA_ROUNDS") or "1")
    if not ticker or not result_path:
        _say("[maya] MAYA_TA_TICKER / MAYA_TA_RESULT missing")
        return 2

    _say("=" * 72)
    _say(f"  MAYA x TradingAgents — {ticker} @ {date}   (SIMULATION — koi asli order nahi)")
    _say("=" * 72)
    started = time.time()
    _write(result_path, {"status": "running", "ticker": ticker, "date": date, "started": started})

    try:
        from tradingagents.default_config import DEFAULT_CONFIG
        from tradingagents.graph.trading_graph import TradingAgentsGraph
    except Exception as e:  # noqa: BLE001
        _say(f"[maya] TradingAgents import failed: {e}")
        _write(result_path, {"status": "failed", "ticker": ticker, "date": date,
                             "error": f"import: {e}", "elapsed": time.time() - started})
        return 3

    config = dict(DEFAULT_CONFIG)
    config["max_debate_rounds"] = rounds
    config["max_risk_discuss_rounds"] = rounds
    config["output_language"] = os.environ.get("MAYA_TA_LANGUAGE") or "English"
    # Everything a Maya PC has: Yahoo for prices, indicators, fundamentals and news.
    # No Alpha Vantage / FRED key is ever asked for.
    config["data_vendors"] = {
        "core_stock_apis": "yfinance",
        "technical_indicators": "yfinance",
        "fundamental_data": "yfinance",
        "news_data": "yfinance",
        "macro_data": config.get("data_vendors", {}).get("macro_data", "fred"),
        "prediction_markets": config.get("data_vendors", {}).get("prediction_markets", "polymarket"),
    }
    _say(f"  provider={config.get('llm_provider')} model={config.get('quick_think_llm')} "
         f"backend={config.get('backend_url') or 'default'} rounds={rounds}")
    _say("")

    try:
        ta = TradingAgentsGraph(debug=True, config=config)
        final_state, signal = ta.propagate(ticker, date)
        decision_text = ""
        try:
            decision_text = str(final_state.get("final_trade_decision") or "")
        except Exception:  # noqa: BLE001
            decision_text = ""
        report_dir = ""
        try:
            report_dir = str(ta.save_reports(final_state, ticker))
        except Exception as e:  # noqa: BLE001
            _say(f"[maya] report save skipped: {e}")
        _write(result_path, {
            "status": "done", "ticker": ticker, "date": date, "signal": str(signal),
            "decision": decision_text[-4000:], "report_dir": report_dir,
            "elapsed": time.time() - started,
        })
        _say("")
        _say("=" * 72)
        _say(f"  DONE in {time.time() - started:.0f}s — signal: {signal}   (simulation, advice nahi)")
        _say("=" * 72)
        return 0
    except KeyboardInterrupt:
        _write(result_path, {"status": "cancelled", "ticker": ticker, "date": date,
                             "elapsed": time.time() - started})
        return 130
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        _write(result_path, {"status": "failed", "ticker": ticker, "date": date,
                             "error": str(e)[:600], "elapsed": time.time() - started})
        return 1


if __name__ == "__main__":
    code = main()
    # Keep the window readable: the tool opens the console with `cmd /k`, so the
    # scrollback stays until Boss closes it; nothing else to do here.
    sys.exit(code)
