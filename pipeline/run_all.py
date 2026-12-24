"""
run_all.py — builds site/data for Ledger.

For each call in calls.json, computes:
  - live_price / as_of   : latest close (open calls) or the price/date the call
                            was frozen at when a later call superseded it (closed)
  - return_pct            : price return since call_date, dividend-agnostic
  - benchmark_return_pct   : same window, on the call's benchmark index
  - alpha                  : return_pct - benchmark_return_pct (raw, direction-blind)
  - direction / signed_alpha : +1 BUY/ACCUMULATE, -1 REDUCE, 0 HOLD; signed_alpha =
                            direction x alpha, so a REDUCE that underperforms its
                            index scores positive (the call was right)
  - target_distance_pct    : how far live_price sits from target (null if no target)
  - hit                    : closed calls only — did the price cross the target
                              at any point between call_date and the closing date?
  - series                 : since-call daily closes, for the sparkline

A "closed" call's closing price/date is the price_at_call/call_date of the next
call on the same ticker (its revision). If a live fetch fails
for a given symbol, that call's previous committed figures are kept and marked
stale rather than silently overwritten with fabricated numbers.

Only calls that publish.is_publishable() allows are enriched and written:
Indian-market calls stay off the site until they are 365 days old. The input
(calls.json plus the decrypted calls.india.json) keeps every call; closed-call successors are still resolved
against the complete input.

Writes:
  site/data/calls.json     -> every publishable call, enriched
  site/data/summary.json   -> total calls, hit rate (closed), average alpha, best/worst

Usage:  python run_all.py                 (mock, offline)
        LEDGER_LIVE=1 python run_all.py    (live, Yahoo)
"""
import json
import os
from datetime import date, datetime, timezone

import config
import fetch_events
import fetch_prices
import publish

# Rough index levels so mock benchmark series look plausible.
MOCK_ANCHOR = {
    "^NSEI": 25500,
    "^GSPC": 7575,
}


def _d(s):
    return date.fromisoformat(s)


def _slice(dates, closes, start, end):
    out_d, out_c = [], []
    for d, c in zip(dates, closes):
        dd = _d(d)
        if start <= dd <= end:
            out_d.append(d)
            out_c.append(c)
    return out_d, out_c


def _nearest_on_or_before(dates, closes, target_date):
    """Latest available close on or before target_date (handles weekends/
    holidays where the exact call_date isn't a trading day)."""
    best = None
    for d, c in zip(dates, closes):
        dd = _d(d)
        if dd > target_date:
            continue
        if best is None or dd > _d(best[0]):
            best = (d, c)
    if best is None and dates:
        return dates[0], closes[0]
    return best


def find_successor(calls, call):
    """The next call on the same ticker, by call_date — i.e. whatever revision
    superseded this one. It may itself be closed by now: a call stays frozen
    where its own successor replaced it, not at the latest revision."""
    candidates = [c for c in calls
                  if c["yahoo_symbol"] == call["yahoo_symbol"]
                  and c is not call
                  and _d(c["call_date"]) > _d(call["call_date"])]
    if not candidates:
        return None
    return min(candidates, key=lambda c: _d(c["call_date"]))


def resolve_next_earnings(symbol, manual_events, today):
    """Manual entry wins if present; otherwise best-effort Yahoo. Either way,
    a date already in the past is dropped -- never presented as "next"."""
    manual = manual_events.get(symbol)
    if manual:
        date_str, source, as_of = manual["date"], "manual", manual["as_of"]
    else:
        yahoo_date = fetch_events.fetch_earnings_date(symbol)
        if yahoo_date is None:
            return None
        date_str, source, as_of = yahoo_date, "Yahoo", today.isoformat()
    if _d(date_str) < today:
        return None
    return {"date": date_str, "source": source, "as_of": as_of}


def enrich(call, calls, today, earnings_by_symbol):
    symbol = call["yahoo_symbol"]
    bench_symbol = config.BENCHMARK_SYMBOLS[call["benchmark"]]
    call_date = _d(call["call_date"])

    if call["status"] == "closed":
        successor = find_successor(calls, call)
        end_date = _d(successor["call_date"]) if successor else today
        closing_price = successor["price_at_call"] if successor else None
    else:
        end_date = today
        closing_price = None

    dates, closes = fetch_prices.fetch_series(symbol, call["price_at_call"], call_date, end_date)
    bdates, bcloses = fetch_prices.fetch_series(
        bench_symbol, MOCK_ANCHOR.get(bench_symbol, 10000), call_date, end_date)

    s_dates, s_closes = _slice(dates, closes, call_date, end_date)
    if not s_closes:
        s_dates, s_closes = dates, closes

    price_now = closing_price if closing_price is not None else s_closes[-1]

    b_call = _nearest_on_or_before(bdates, bcloses, call_date)
    b_now = _nearest_on_or_before(bdates, bcloses, end_date)

    return_pct = round((price_now / call["price_at_call"] - 1) * 100, 2)
    benchmark_return_pct = round((b_now[1] / b_call[1] - 1) * 100, 2)
    alpha = round(return_pct - benchmark_return_pct, 2)

    target = call.get("target")
    target_distance_pct = round((target / price_now - 1) * 100, 2) if target else None

    hit = None
    if call["status"] == "closed" and target:
        window = s_closes or [call["price_at_call"]]
        if target >= call["price_at_call"]:
            hit = max(window) >= target       # upside thesis: did price ever reach target?
        else:
            hit = min(window) <= target       # downside/fair-value thesis: did price ever fall to target?

    enriched = dict(call)
    enriched.update({
        "live_price": price_now,
        "as_of": end_date.isoformat(),
        "return_pct": return_pct,
        "benchmark_return_pct": benchmark_return_pct,
        "alpha": alpha,
        "target_distance_pct": target_distance_pct,
        "hit": hit,
        "series": [{"d": d, "c": c} for d, c in zip(s_dates, s_closes)],
        "source": "mock" if config.MOCK_MODE else "live",
        "next_earnings": earnings_by_symbol.get(symbol),
    })
    return enriched


DIRECTION = {"BUY": 1, "ACCUMULATE": 1, "REDUCE": -1}


def add_direction(c):
    c["direction"] = DIRECTION.get(c["rating"], 0)
    c["signed_alpha"] = round(c["direction"] * c["alpha"], 2) + 0.0
    return c


def _key(call):
    return (call["yahoo_symbol"], call["call_date"])


def main():
    mode = "MOCK" if config.MOCK_MODE else "LIVE"
    print(f"=== Ledger pipeline ({mode}) ===")
    today = datetime.now(timezone.utc).date()
    updated = datetime.now(timezone.utc).strftime("%d %b %Y %H:%M UTC")

    calls = config.load_calls()
    public_calls = publish.publishable(calls, today)
    print(f"  {len(public_calls)} of {len(calls)} calls publishable today "
          f"(India calls younger than {publish.INDIA_EMBARGO_DAYS} days withheld)")
    manual_events = config.load_manual_events()
    # Resolved once per unique ticker (not per call row) -- a company only
    # has one next-earnings date regardless of how many calls reference it,
    # and this keeps a flaky Yahoo/crumb hiccup from being retried per row.
    earnings_by_symbol = {
        sym: resolve_next_earnings(sym, manual_events, today)
        for sym in {c["yahoo_symbol"] for c in public_calls}
    }

    prev_path = os.path.join(config.DATA_DIR, "calls.json")
    prev_by_key = {}
    if os.path.exists(prev_path):
        with open(prev_path) as f:
            prev_by_key = {_key(c): c for c in json.load(f).get("calls", [])}

    enriched_calls = []
    for call in public_calls:
        try:
            enriched_calls.append(enrich(call, calls, today, earnings_by_symbol))
        except Exception as e:
            prev = prev_by_key.get(_key(call))
            if prev:
                print(f"  ! {call['company']} ({call['call_date']}): fetch failed ({e}); keeping previous data, marked stale")
                prev["source"] = "stale"
                # Resolved independently of the failed price fetch, so a
                # stale price never drags a stale/expired earnings date
                # along with it into the fallback row. But if today's
                # earnings resolution *also* came back empty (Yahoo/crumb
                # failing together is plausible -- same IP, same run), don't
                # let that wipe out a still-valid date carried over from
                # yesterday's commit; only drop it if it's now in the past.
                fresh_earnings = earnings_by_symbol.get(call["yahoo_symbol"])
                if fresh_earnings is None:
                    carried = prev.get("next_earnings")
                    if carried and _d(carried["date"]) >= today:
                        fresh_earnings = carried
                    else:
                        fresh_earnings = None
                prev["next_earnings"] = fresh_earnings
                enriched_calls.append(prev)
            else:
                raise

    for c in enriched_calls:
        add_direction(c)
    # Re-check at write time: nothing withheld may reach site/data, even via
    # the stale-fallback path above.
    enriched_calls = publish.publishable(enriched_calls, today)

    os.makedirs(config.DATA_DIR, exist_ok=True)
    with open(prev_path, "w") as f:
        json.dump({"updated_at": updated, "calls": enriched_calls}, f, indent=2)

    summary = publish.build_summary(enriched_calls, updated)
    with open(os.path.join(config.DATA_DIR, "summary.json"), "w") as f:
        json.dump(summary, f, indent=2)

    for c in enriched_calls:
        print(f"  {c['company']:26s} {c['rating']:11s} ret {c['return_pct']:+7.2f}%  alpha {c['alpha']:+7.2f}%  signed {c['signed_alpha']:+7.2f}%  "
              f"status {c['status']:7s}" + (f" hit={c['hit']}" if c["hit"] is not None else ""))
    print(f"Wrote {len(enriched_calls)} calls -> {os.path.normpath(config.DATA_DIR)}")

    print("-- next earnings --")
    for sym in sorted(earnings_by_symbol):
        ne = earnings_by_symbol[sym]
        print(f"  {sym:16s} " + (f"{ne['date']} ({ne['source']}, as of {ne['as_of'] or '--'})" if ne else "-- (no confirmed date)"))


if __name__ == "__main__":
    main()
