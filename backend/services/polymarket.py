from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from typing import Any, Literal

import httpx

from config import DATA_API_TRADES_URL, GAMMA_MARKETS_URL, POLYMARKET_EVENT_BASE_URL, TRACKED_MARKETS_LIMIT
from database import Database
from models import SettingsModel
from services.alerts import AlertService
from ws_manager import ConnectionManager

logger = logging.getLogger(__name__)

BUCKET_SECONDS = 300  # 5-minute windows
MAX_HISTORY_BUCKETS = 24  # keep last 2 hours of 5-minute buckets


def _parse_json_list(raw: Any) -> list[Any]:
    if isinstance(raw, list):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, list) else []
        except json.JSONDecodeError:
            return []
    return []


def parse_gamma_market(raw: dict[str, Any]) -> dict[str, Any] | None:
    condition_id = str(raw.get("conditionId") or raw.get("condition_id") or "").strip()
    question = str(raw.get("question") or "").strip()
    slug = str(raw.get("slug") or "").strip()
    if not condition_id or not question or not slug:
        return None

    events = raw.get("events") or []
    event_slug = slug
    if isinstance(events, list) and events and isinstance(events[0], dict):
        event_slug = str(events[0].get("slug") or slug).strip() or slug

    outcomes_raw = _parse_json_list(raw.get("outcomes"))
    outcomes = [str(o) for o in outcomes_raw] if outcomes_raw else ["Yes", "No"]

    prices_raw = _parse_json_list(raw.get("outcomePrices"))
    outcome_prices: list[float] = []
    for p in prices_raw:
        try:
            outcome_prices.append(float(p))
        except (TypeError, ValueError):
            outcome_prices.append(0.0)

    try:
        volume_24hr = float(raw.get("volume24hr") or raw.get("volume24Hr") or 0.0)
    except (TypeError, ValueError):
        volume_24hr = 0.0

    return {
        "condition_id": condition_id,
        "question": question,
        "slug": slug,
        "event_slug": event_slug,
        "outcomes": outcomes,
        "outcome_prices": outcome_prices,
        "volume_24hr": volume_24hr,
    }


def classify_trade_direction(trade: dict[str, Any]) -> Literal["YES", "NO"]:
    """Maps a Data API v2 trade to directional YES or NO pressure."""
    outcome = str(trade.get("outcome") or "").strip().lower()
    raw_index = trade.get("outcome_index", 0)
    try:
        idx = int(raw_index) if raw_index is not None else 0
    except (TypeError, ValueError):
        idx = 0

    is_yes_token = (outcome == "yes") or (outcome != "no" and idx == 0)
    is_buy = str(trade.get("side") or "BUY").strip().upper() == "BUY"

    if (is_yes_token and is_buy) or (not is_yes_token and not is_buy):
        return "YES"
    return "NO"


def compute_window_metrics(
    trades: list[dict[str, Any]],
    now: float,
    existing_buckets: dict[int, float] | None = None,
) -> dict[str, Any]:
    """Deduplicates trades, updates rolling 5m baseline buckets, and calculates trailing 5m stats."""
    buckets: dict[int, float] = dict(existing_buckets) if existing_buckets else {}
    current_bucket = int(now // BUCKET_SECONDS)
    cutoff_recent = now - BUCKET_SECONDS
    min_bucket = current_bucket - MAX_HISTORY_BUCKETS

    seen: set[tuple[Any, ...]] = set()
    yes_vol = 0.0
    no_vol = 0.0
    trade_count = 0
    hist_from_trades: dict[int, float] = {}

    for t in trades:
        try:
            size = float(t.get("size") or 0.0)
            price = float(t.get("price") or 0.0)
            ts = float(t.get("timestamp") or 0.0)
        except (TypeError, ValueError):
            continue

        if size <= 0 or price <= 0 or ts <= 0:
            continue

        key = (
            t.get("transaction_hash", ""),
            t.get("token_id", ""),
            ts,
            round(size, 6),
            round(price, 6),
        )
        if key in seen:
            continue
        seen.add(key)

        usd = size * price
        if ts >= cutoff_recent:
            direction = classify_trade_direction(t)
            if direction == "YES":
                yes_vol += usd
            else:
                no_vol += usd
            trade_count += 1
        else:
            b_id = int(ts // BUCKET_SECONDS)
            if min_bucket <= b_id < current_bucket:
                hist_from_trades[b_id] = hist_from_trades.get(b_id, 0.0) + usd

    # Merge observed historical buckets using max so partial fetches never shrink a prior bucket
    for b_id, vol in hist_from_trades.items():
        if vol > buckets.get(b_id, 0.0):
            buckets[b_id] = vol

    total_vol = yes_vol + no_vol
    if total_vol > buckets.get(current_bucket, 0.0):
        buckets[current_bucket] = total_vol

    # Prune stale buckets older than MAX_HISTORY_BUCKETS
    buckets = {b_id: vol for b_id, vol in buckets.items() if b_id >= min_bucket}

    hist_vals = [vol for b_id, vol in buckets.items() if b_id < current_bucket and vol > 0]
    rolling_avg = (sum(hist_vals) / len(hist_vals)) if hist_vals else 0.0
    is_warmed_up = len(hist_vals) >= 3 and rolling_avg > 0
    imbalance = (abs(yes_vol - no_vol) / total_vol) if total_vol > 0 else 0.0
    multiplier = (total_vol / rolling_avg) if rolling_avg > 0 else 0.0
    side: Literal["YES", "NO"] = "YES" if yes_vol >= no_vol else "NO"

    return {
        "yes_vol": yes_vol,
        "no_vol": no_vol,
        "total_vol": total_vol,
        "trade_count": trade_count,
        "imbalance": imbalance,
        "rolling_avg": rolling_avg,
        "multiplier": multiplier,
        "is_warmed_up": is_warmed_up,
        "side": side,
        "buckets": buckets,
        "history_bucket_count": len(hist_vals),
    }


def evaluate_stage1_trigger(metrics: dict[str, Any], settings: SettingsModel) -> tuple[bool, bool]:
    """Returns (triggered, warmup_triggered) per Stage 1 anomaly detection rules."""
    total_vol = float(metrics["total_vol"])
    imbalance = float(metrics["imbalance"])
    rolling_avg = float(metrics["rolling_avg"])
    is_warmed_up = bool(metrics["is_warmed_up"])

    if total_vol < settings.min_usd_spike:
        return False, False
    if imbalance < settings.imbalance_threshold:
        return False, False

    if is_warmed_up:
        if total_vol >= rolling_avg * settings.volume_multiplier:
            return True, False
        return False, False

    # Baseline still warming up: require 3 * min_usd_spike
    if total_vol >= 3.0 * settings.min_usd_spike:
        return True, True
    return False, False


class PolymarketScanner:
    """Async scanner polling Polymarket Gamma + Data API v2 for whale volume anomalies."""

    def __init__(
        self,
        db: Database,
        ws_manager: ConnectionManager,
        alert_service: AlertService,
        markets_limit: int = TRACKED_MARKETS_LIMIT,
        concurrency: int = 6,
    ) -> None:
        self.db = db
        self.ws_manager = ws_manager
        self.alert_service = alert_service
        self.markets_limit = markets_limit
        self._semaphore = asyncio.Semaphore(concurrency)
        self._client = httpx.AsyncClient(
            timeout=15.0,
            headers={"User-Agent": "PolyPulse/1.0"},
        )
        self._buckets: dict[str, dict[int, float]] = {}
        self._wake_event = asyncio.Event()
        self._stop = False
        self._bg_tasks: set[asyncio.Task[Any]] = set()

        # Live telemetry
        self.is_scanning: bool = False
        self.last_poll_at: float | None = None
        self.last_poll_duration_ms: int | None = None
        self.tracked_markets: int = 0
        self.polymarket_error: str | None = None

    def wake(self) -> None:
        self._wake_event.set()

    def stop(self) -> None:
        self._stop = True
        self._wake_event.set()

    async def close(self) -> None:
        for task in list(self._bg_tasks):
            task.cancel()
        if self._bg_tasks:
            await asyncio.gather(*self._bg_tasks, return_exceptions=True)
        await self._client.aclose()

    def _spawn_background(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def fetch_active_markets(self, limit: int | None = None) -> list[dict[str, Any]]:
        target = limit or self.markets_limit
        params = {
            "closed": "false",
            "active": "true",
            "order": "volume24hr",
            "ascending": "false",
            "limit": str(target),
        }
        resp = await self._client.get(GAMMA_MARKETS_URL, params=params)
        resp.raise_for_status()
        payload = resp.json()
        if not isinstance(payload, list):
            raise ValueError(f"Unexpected Gamma API payload type: {type(payload).__name__}")

        markets: list[dict[str, Any]] = []
        for raw in payload:
            if isinstance(raw, dict):
                parsed = parse_gamma_market(raw)
                if parsed is not None:
                    markets.append(parsed)

        await self.db.upsert_markets(markets)
        self.tracked_markets = len(markets)
        return markets

    async def fetch_market_trades(self, condition_id: str, limit: int = 100) -> list[dict[str, Any]]:
        params = {
            "condition": condition_id,
            "limit": str(limit),
            "taker_only": "true",
        }
        async with self._semaphore:
            for attempt in range(3):
                resp = await self._client.get(DATA_API_TRADES_URL, params=params)
                if resp.status_code == 429 and attempt < 2:
                    retry_raw = resp.headers.get("retry-after", "2")
                    try:
                        delay = min(10.0, max(1.0, float(retry_raw)))
                    except ValueError:
                        delay = 2.0
                    logger.warning("Polymarket Data API v2 429 for %s; backing off %.1fs", condition_id[:12], delay)
                    await asyncio.sleep(delay)
                    continue
                resp.raise_for_status()
                body = resp.json()
                if isinstance(body, dict):
                    data = body.get("data")
                    return data if isinstance(data, list) else []
                return []
        return []

    async def _dispatch_stage1_alert(self, anomaly: dict[str, Any], alert_id: str, settings: SettingsModel) -> None:
        status, _detail = await self.alert_service.send_stage1_alert(anomaly, settings)
        await self.db.update_alert_status(alert_id, status)
        if status in {"sent", "partial"}:
            await self.db.mark_anomaly_alert_sent(anomaly["id"], True)

    async def _record_anomaly(
        self,
        market: dict[str, Any],
        metrics: dict[str, Any],
        settings: SettingsModel,
        warmup_triggered: bool,
        is_simulated: bool = False,
        override_side: Literal["YES", "NO"] | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        side = override_side or metrics["side"]
        outcomes = market.get("outcomes") or ["Yes", "No"]
        outcome_prices = market.get("outcome_prices") or []
        outcome_label = outcomes[0] if side == "YES" and len(outcomes) > 0 else (outcomes[1] if side == "NO" and len(outcomes) > 1 else side)
        yes_price = float(outcome_prices[0]) if outcome_prices else None

        anomaly_data = {
            "condition_id": market["condition_id"],
            "question": market["question"],
            "slug": market.get("event_slug") or market["slug"],
            "market_slug": market["slug"],
            "side": side,
            "outcome_label": outcome_label,
            "yes_vol": metrics["yes_vol"],
            "no_vol": metrics["no_vol"],
            "total_vol": metrics["total_vol"],
            "imbalance": metrics["imbalance"],
            "rolling_avg": metrics["rolling_avg"],
            "multiplier": metrics["multiplier"],
            "warmup_triggered": warmup_triggered,
            "yes_price": yes_price,
            "trade_count": metrics["trade_count"],
            "is_simulated": is_simulated,
            "detected_at": now,
            "expires_at": now + settings.ttl_seconds,
            "alert_sent": False,
        }
        anomaly = await self.db.insert_anomaly(anomaly_data)

        alert_id = await self.db.insert_alert_history(
            stage=1,
            ref_id=anomaly["id"],
            title=f"{side} SPIKE on {market['question'][:80]}",
            summary=f"${anomaly['total_vol']:,.0f} 5m volume ({anomaly['imbalance'] * 100:.1f}% {side})",
            webhook_status="pending",
        )
        await self.ws_manager.broadcast("anomaly_created", anomaly)
        self._spawn_background(self._dispatch_stage1_alert(anomaly, alert_id, settings))
        return anomaly

    async def _scan_single_market(self, market: dict[str, Any], settings: SettingsModel, now: float) -> bool:
        cid = market["condition_id"]
        trades = await self.fetch_market_trades(cid, limit=100)
        metrics = compute_window_metrics(trades, now=now, existing_buckets=self._buckets.get(cid))
        self._buckets[cid] = metrics["buckets"]

        triggered, warmup_triggered = evaluate_stage1_trigger(metrics, settings)
        if not triggered:
            return False

        if await self.db.has_active_anomaly(cid, now):
            return False

        await self._record_anomaly(
            market=market,
            metrics=metrics,
            settings=settings,
            warmup_triggered=warmup_triggered,
            is_simulated=False,
        )
        logger.info(
            "Stage 1 anomaly detected: %s | %s | $%.0f (%.1f%%)",
            market["question"][:60],
            metrics["side"],
            metrics["total_vol"],
            metrics["imbalance"] * 100,
        )
        return True

    async def run_scan_once(self) -> dict[str, Any]:
        if self.is_scanning:
            return {"skipped": True}
        self.is_scanning = True
        started = time.monotonic()
        triggered_count = 0
        trade_errors = 0

        try:
            settings = await self.db.get_settings()
            markets = await self.fetch_active_markets(self.markets_limit)
            now = time.time()

            tasks = [self._scan_single_market(m, settings, now) for m in markets]
            results = await asyncio.gather(*tasks, return_exceptions=True)
            for res in results:
                if isinstance(res, Exception):
                    trade_errors += 1
                    logger.debug("Market trade scan failed: %s", res)
                elif res is True:
                    triggered_count += 1

            self.last_poll_at = time.time()
            self.last_poll_duration_ms = int((time.monotonic() - started) * 1000)
            if markets and trade_errors == len(markets):
                self.polymarket_error = f"All {trade_errors} Data API v2 trade requests failed"
            else:
                self.polymarket_error = None
            return {
                "markets_scanned": len(markets),
                "anomalies_triggered": triggered_count,
                "trade_errors": trade_errors,
                "duration_ms": self.last_poll_duration_ms,
            }
        except Exception as exc:
            self.polymarket_error = str(exc)
            self.last_poll_duration_ms = int((time.monotonic() - started) * 1000)
            logger.warning("Polymarket scan cycle failed: %s", exc)
            return {"error": str(exc)}
        finally:
            self.is_scanning = False

    async def get_status_snapshot(self, truth_status: dict[str, Any] | None = None) -> dict[str, Any]:
        now = time.time()
        kpis = await self.db.get_kpi_stats(now)
        tracked = self.tracked_markets or await self.db.count_markets()
        if self.polymarket_error:
            state: Literal["running", "warming_up", "error", "idle"] = "error"
        elif self.last_poll_at is None:
            state = "warming_up"
        else:
            state = "running"

        return {
            "scanner_status": state,
            "is_scanning": self.is_scanning,
            "last_poll_at": self.last_poll_at,
            "last_poll_duration_ms": self.last_poll_duration_ms,
            "tracked_markets": tracked,
            "active_anomalies": kpis["active_anomalies"],
            "ws_clients": self.ws_manager.client_count,
            "polymarket_error": self.polymarket_error,
            "truth_watcher": truth_status or {
                "mode": "simulator",
                "status": "simulator",
                "feed_url_configured": False,
                "last_check_at": None,
                "last_error": None,
                "posts_count": 0,
            },
            "kpis": kpis,
            "server_time": now,
        }

    async def run_loop(self, status_provider: Any) -> None:
        logger.info("Starting Polymarket scanner loop")
        while not self._stop:
            await self.run_scan_once()
            snapshot = await status_provider()
            await self.ws_manager.broadcast("scanner_status", snapshot)

            settings = await self.db.get_settings()
            wait_sec = max(5, settings.poll_interval_sec)
            self._wake_event.clear()
            try:
                await asyncio.wait_for(self._wake_event.wait(), timeout=wait_sec)
            except asyncio.TimeoutError:
                continue

    async def simulate_anomaly(
        self,
        side: Literal["YES", "NO"] | None = None,
        total_vol: float | None = None,
        question: str | None = None,
    ) -> dict[str, Any]:
        settings = await self.db.get_settings()
        chosen_side: Literal["YES", "NO"] = side or random.choice(["YES", "NO"])

        markets = await self.db.list_markets(limit=50)
        market: dict[str, Any] | None = None

        if question:
            market = {
                "condition_id": f"0xsim{int(time.time() * 1000):016x}",
                "question": question,
                "slug": "simulated-event",
                "event_slug": "simulated-event",
                "outcomes": ["Yes", "No"],
                "outcome_prices": [0.62, 0.38],
            }
        elif markets:
            # Prefer a binary Yes/No market (often political/macro/geopolitical) that isn't already active
            yes_no_markets = [
                m for m in markets
                if any(str(o).lower() == "yes" for o in (m.get("outcomes") or []))
            ]
            pool = yes_no_markets or markets
            now = time.time()
            inactive_pool = []
            for cand in pool:
                if not await self.db.has_active_anomaly(cand["condition_id"], now):
                    inactive_pool.append(cand)
            selected = random.choice((inactive_pool or pool)[:12])
            market = dict(selected)
            # Ensure unique simulated condition_id when reusing an already-active market
            if await self.db.has_active_anomaly(market["condition_id"], now):
                market["condition_id"] = f"{market['condition_id'][:50]}_sim_{random.randint(1000,9999)}"
        else:
            market = {
                "condition_id": f"0xsim{int(time.time() * 1000):016x}",
                "question": "Will new US tariffs on China take effect before March 2027?",
                "slug": "simulated-tariffs-market",
                "event_slug": "simulated-tariffs-market",
                "outcomes": ["Yes", "No"],
                "outcome_prices": [0.58, 0.42],
            }

        target_vol = float(total_vol) if total_vol is not None else round(
            max(settings.min_usd_spike * 3.5, random.uniform(32000, 94000)), 2
        )
        imbalance = round(random.uniform(max(0.81, settings.imbalance_threshold + 0.04), 0.96), 4)
        dominant_share = (1.0 + imbalance) / 2.0
        if chosen_side == "YES":
            yes_vol = round(target_vol * dominant_share, 2)
            no_vol = round(target_vol - yes_vol, 2)
        else:
            no_vol = round(target_vol * dominant_share, 2)
            yes_vol = round(target_vol - no_vol, 2)

        multiplier = round(random.uniform(max(4.5, settings.volume_multiplier + 1.0), 11.4), 2)
        rolling_avg = round(target_vol / multiplier, 2)

        metrics = {
            "yes_vol": yes_vol,
            "no_vol": no_vol,
            "total_vol": round(yes_vol + no_vol, 2),
            "trade_count": random.randint(14, 62),
            "imbalance": round(abs(yes_vol - no_vol) / (yes_vol + no_vol), 4),
            "rolling_avg": rolling_avg,
            "multiplier": multiplier,
            "side": chosen_side,
        }
        return await self._record_anomaly(
            market=market,
            metrics=metrics,
            settings=settings,
            warmup_triggered=False,
            is_simulated=True,
            override_side=chosen_side,
        )

    async def run_backtest(
        self,
        lookback_hours: int = 24,
        markets_limit: int = 15,
        min_usd_spike: float | None = None,
        volume_multiplier: float | None = None,
        imbalance_threshold: float | None = None,
        ttl_seconds: int | None = None,
    ) -> dict[str, Any]:
        started = time.monotonic()
        now = time.time()
        current = (await self.db.get_settings()).model_dump()
        if min_usd_spike is not None:
            current["min_usd_spike"] = min_usd_spike
        if volume_multiplier is not None:
            current["volume_multiplier"] = volume_multiplier
        if imbalance_threshold is not None:
            current["imbalance_threshold"] = imbalance_threshold
        if ttl_seconds is not None:
            current["ttl_seconds"] = ttl_seconds
        test_settings = SettingsModel(**current)

        markets = await self.fetch_active_markets(markets_limit)
        trades_results = await asyncio.gather(
            *[self.fetch_market_trades(m["condition_id"], limit=300) for m in markets],
            return_exceptions=True,
        )

        all_hits: list[dict[str, Any]] = []
        all_windows: list[dict[str, Any]] = []
        trades_analyzed = 0

        for market, res in zip(markets, trades_results):
            if isinstance(res, Exception):
                continue
            hits, windows, unique_trades = replay_market_backtest(
                market=market,
                trades=res,
                now=now,
                lookback_hours=lookback_hours,
                settings=test_settings,
            )
            trades_analyzed += unique_trades
            all_hits.extend(hits)
            all_windows.extend(windows)

        all_hits.sort(key=lambda h: (h["bucket_ts"], h["total_vol"]), reverse=True)
        all_windows.sort(key=lambda w: w["total_vol"], reverse=True)

        yes_hits = sum(1 for h in all_hits if h["side"] == "YES")
        no_hits = sum(1 for h in all_hits if h["side"] == "NO")
        unique_markets_hit = len({h["condition_id"] for h in all_hits})
        largest_hit_usd = max((h["total_vol"] for h in all_hits), default=0.0)
        avg_hit_usd = round(sum(h["total_vol"] for h in all_hits) / len(all_hits), 2) if all_hits else 0.0

        return {
            "lookback_hours": lookback_hours,
            "markets_scanned": len(markets),
            "trades_analyzed": trades_analyzed,
            "duration_ms": int((time.monotonic() - started) * 1000),
            "thresholds": {
                "min_usd_spike": test_settings.min_usd_spike,
                "volume_multiplier": test_settings.volume_multiplier,
                "imbalance_threshold": test_settings.imbalance_threshold,
                "ttl_seconds": test_settings.ttl_seconds,
            },
            "summary": {
                "total_hits": len(all_hits),
                "yes_hits": yes_hits,
                "no_hits": no_hits,
                "unique_markets_hit": unique_markets_hit,
                "largest_hit_usd": round(largest_hit_usd, 2),
                "avg_hit_usd": avg_hit_usd,
            },
            "hits": all_hits,
            "top_windows": all_windows[:6],
            "generated_at": time.time(),
        }


def replay_market_backtest(
    market: dict[str, Any],
    trades: list[dict[str, Any]],
    now: float,
    lookback_hours: int,
    settings: SettingsModel,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """Replays historical trades in 5m buckets against Stage 1 thresholds with TTL deduplication."""
    start_sec = now - lookback_hours * 3600
    prefix_start_sec = start_sec - MAX_HISTORY_BUCKETS * BUCKET_SECONDS

    seen: set[tuple[Any, ...]] = set()
    buckets: dict[int, list[float]] = {}  # b_id -> [yes_vol, no_vol, trade_count]

    for t in trades:
        try:
            size = float(t.get("size") or 0.0)
            price = float(t.get("price") or 0.0)
            ts = float(t.get("timestamp") or 0.0)
        except (TypeError, ValueError):
            continue
        if size <= 0 or price <= 0 or ts < prefix_start_sec or ts > now:
            continue

        key = (
            t.get("transaction_hash", ""),
            t.get("token_id", ""),
            ts,
            round(size, 6),
            round(price, 6),
        )
        if key in seen:
            continue
        seen.add(key)

        b_id = int(ts // BUCKET_SECONDS)
        entry = buckets.setdefault(b_id, [0.0, 0.0, 0.0])
        usd = size * price
        if classify_trade_direction(t) == "YES":
            entry[0] += usd
        else:
            entry[1] += usd
        entry[2] += 1.0

    start_bucket = int(start_sec // BUCKET_SECONDS)
    hits: list[dict[str, Any]] = []
    windows: list[dict[str, Any]] = []
    last_hit_ts = float("-inf")
    slug = market.get("event_slug") or market["slug"]
    polymarket_url = f"{POLYMARKET_EVENT_BASE_URL}/{slug}"

    for b_id in sorted(buckets.keys()):
        if b_id < start_bucket:
            continue
        yes_vol, no_vol, cnt = buckets[b_id]
        total_vol = yes_vol + no_vol
        if total_vol <= 0:
            continue

        prior_vols = [
            buckets[prev][0] + buckets[prev][1]
            for prev in range(b_id - MAX_HISTORY_BUCKETS, b_id)
            if prev in buckets and (buckets[prev][0] + buckets[prev][1]) > 0
        ]
        rolling_avg = (sum(prior_vols) / len(prior_vols)) if prior_vols else 0.0
        is_warmed_up = len(prior_vols) >= 3 and rolling_avg > 0
        imbalance = abs(yes_vol - no_vol) / total_vol
        multiplier = (total_vol / rolling_avg) if rolling_avg > 0 else 0.0
        side: Literal["YES", "NO"] = "YES" if yes_vol >= no_vol else "NO"

        triggered, warmup_triggered = evaluate_stage1_trigger(
            {
                "total_vol": total_vol,
                "imbalance": imbalance,
                "rolling_avg": rolling_avg,
                "is_warmed_up": is_warmed_up,
            },
            settings,
        )
        bucket_ts = b_id * BUCKET_SECONDS
        recorded_hit = False
        if triggered and (bucket_ts - last_hit_ts) >= settings.ttl_seconds:
            recorded_hit = True
            last_hit_ts = float(bucket_ts)
            hits.append(
                {
                    "id": f"bt_{market['condition_id'][2:10]}_{b_id}",
                    "condition_id": market["condition_id"],
                    "question": market["question"],
                    "slug": slug,
                    "polymarket_url": polymarket_url,
                    "side": side,
                    "yes_vol": round(yes_vol, 2),
                    "no_vol": round(no_vol, 2),
                    "total_vol": round(total_vol, 2),
                    "imbalance": round(imbalance, 4),
                    "rolling_avg": round(rolling_avg, 2),
                    "multiplier": round(multiplier, 2),
                    "warmup_triggered": warmup_triggered,
                    "trade_count": int(cnt),
                    "bucket_ts": bucket_ts,
                }
            )

        windows.append(
            {
                "condition_id": market["condition_id"],
                "question": market["question"],
                "slug": slug,
                "polymarket_url": polymarket_url,
                "side": side,
                "yes_vol": round(yes_vol, 2),
                "no_vol": round(no_vol, 2),
                "total_vol": round(total_vol, 2),
                "imbalance": round(imbalance, 4),
                "rolling_avg": round(rolling_avg, 2),
                "multiplier": round(multiplier, 2),
                "warmup_triggered": warmup_triggered,
                "trade_count": int(cnt),
                "bucket_ts": bucket_ts,
                "triggered": recorded_hit or triggered,
            }
        )

    return hits, windows, len(seen)

