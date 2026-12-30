from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from main import create_app
from models import SettingsModel
from services.polymarket import (
    classify_trade_direction,
    compute_window_metrics,
    evaluate_stage1_trigger,
    parse_gamma_market,
)
from services.truth_social import compute_keyword_overlap, parse_feed_payload


def test_parse_gamma_market_handles_json_strings_and_event_slug() -> None:
    raw = {
        "conditionId": "0xabc123",
        "question": "Will the Fed cut rates in January?",
        "slug": "fed-cut-jan-market",
        "outcomes": '["Yes", "No"]',
        "outcomePrices": '["0.42", "0.58"]',
        "volume24hr": "125000.5",
        "events": [{"slug": "fed-decision-january"}],
    }
    parsed = parse_gamma_market(raw)
    assert parsed is not None
    assert parsed["condition_id"] == "0xabc123"
    assert parsed["event_slug"] == "fed-decision-january"
    assert parsed["outcomes"] == ["Yes", "No"]
    assert parsed["outcome_prices"] == [0.42, 0.58]
    assert parsed["volume_24hr"] == 125000.5


def test_classify_trade_direction_mapping() -> None:
    assert classify_trade_direction({"outcome": "Yes", "outcome_index": 0, "side": "BUY"}) == "YES"
    assert classify_trade_direction({"outcome": "No", "outcome_index": 1, "side": "SELL"}) == "YES"
    assert classify_trade_direction({"outcome": "No", "outcome_index": 1, "side": "BUY"}) == "NO"
    assert classify_trade_direction({"outcome": "Yes", "outcome_index": 0, "side": "SELL"}) == "NO"


def test_stage1_detection_warmed_up_and_warmup_rules() -> None:
    now = 1_800_000_000.0
    settings = SettingsModel(
        min_usd_spike=10000,
        volume_multiplier=4.0,
        imbalance_threshold=0.75,
    )

    # Historical buckets (3 completed buckets averaging $2,000)
    trades = [
        {"transaction_hash": "h1", "token_id": "y", "timestamp": now - 400, "size": 2000, "price": 1.0, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        {"transaction_hash": "h2", "token_id": "y", "timestamp": now - 700, "size": 2000, "price": 1.0, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        {"transaction_hash": "h3", "token_id": "y", "timestamp": now - 1000, "size": 2000, "price": 1.0, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        # Recent 5m spike: $10,000 YES + $1,000 NO = $11,000 (>4x $2k avg, imbalance=81.8%)
        {"transaction_hash": "r1", "token_id": "y", "timestamp": now - 60, "size": 20000, "price": 0.5, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        {"transaction_hash": "r2", "token_id": "n", "timestamp": now - 30, "size": 2000, "price": 0.5, "outcome": "No", "outcome_index": 1, "side": "BUY"},
    ]
    metrics = compute_window_metrics(trades, now=now)
    assert metrics["is_warmed_up"] is True
    assert pytest.approx(metrics["yes_vol"], rel=1e-3) == 10000.0
    assert pytest.approx(metrics["no_vol"], rel=1e-3) == 1000.0
    assert metrics["side"] == "YES"
    triggered, warmup = evaluate_stage1_trigger(metrics, settings)
    assert triggered is True
    assert warmup is False

    # Warmup mode: no historical buckets -> $20,000 should NOT trigger (< 3 * 10,000)
    warmup_trades_low = [
        {"transaction_hash": "w1", "token_id": "n", "timestamp": now - 30, "size": 40000, "price": 0.5, "outcome": "No", "outcome_index": 1, "side": "BUY"},
    ]
    m_low = compute_window_metrics(warmup_trades_low, now=now)
    assert evaluate_stage1_trigger(m_low, settings) == (False, False)

    # Warmup mode: $35,000 NO should trigger with warmup_triggered=True
    warmup_trades_high = [
        {"transaction_hash": "w2", "token_id": "n", "timestamp": now - 30, "size": 70000, "price": 0.5, "outcome": "No", "outcome_index": 1, "side": "BUY"},
    ]
    m_high = compute_window_metrics(warmup_trades_high, now=now)
    assert evaluate_stage1_trigger(m_high, settings) == (True, True)


def test_keyword_overlap_matching() -> None:
    kws = compute_keyword_overlap(
        "Major new tariffs on China are coming soon!",
        "Will the US impose higher tariff rates on China before March 2027?",
    )
    assert "china" in kws
    assert "tariff" in kws

    none_match = compute_keyword_overlap(
        "Great crowds tonight across the country!",
        "Will the Fed increase interest rates after the January meeting?",
    )
    assert none_match == []


def test_feed_parser_supports_rss_mastodon_and_generic_json() -> None:
    rss = """<?xml version="1.0" encoding="UTF-8" ?>
    <rss version="2.0"><channel><title>Truth</title>
    <item><guid>rss-1</guid><description>&lt;p&gt;Big &lt;b&gt;tariff&lt;/b&gt; news!&lt;/p&gt;</description><link>https://truthsocial.com/1</link><pubDate>Wed, 30 Dec 2026 07:00:00 GMT</pubDate></item>
    </channel></rss>"""
    rss_posts = parse_feed_payload(rss, content_type="application/rss+xml")
    assert len(rss_posts) == 1
    assert rss_posts[0].external_id == "rss-1"
    assert rss_posts[0].content == "Big tariff news!"

    mastodon = json.dumps([
        {
            "id": "m-42",
            "content": "<p>Fed must lower rates now!</p>",
            "url": "https://truthsocial.com/@realDonaldTrump/42",
            "created_at": "2026-12-30T07:00:00Z",
            "account": {"acct": "realDonaldTrump"},
        }
    ])
    m_posts = parse_feed_payload(mastodon, content_type="application/json")
    assert len(m_posts) == 1
    assert m_posts[0].author == "@realDonaldTrump"
    assert "Fed must lower rates now!" in m_posts[0].content

    generic = json.dumps({"items": [{"id": "g-9", "text": "Energy independence!", "author": "realDonaldTrump"}]})
    g_posts = parse_feed_payload(generic)
    assert len(g_posts) == 1
    assert g_posts[0].external_id == "g-9"


def test_api_rest_and_websocket_correlation_flow(tmp_path: Path) -> None:
    db_file = tmp_path / "test_polypulse.db"
    app = create_app(db_path=db_file, start_workers=False)

    with TestClient(app) as client:
        # Initial status
        r_status = client.get("/api/status")
        assert r_status.status_code == 200
        assert r_status.json()["active_anomalies"] == 0

        # Settings live update & validation
        r_bad = client.post("/api/settings", json={"imbalance_threshold": 0.2})
        assert r_bad.status_code == 422

        r_set = client.post("/api/settings", json={"min_usd_spike": 15000, "ttl_seconds": 3600})
        assert r_set.status_code == 200
        assert r_set.json()["min_usd_spike"] == 15000
        assert r_set.json()["ttl_seconds"] == 3600

        # Connect WebSocket and verify initial status message
        with client.websocket_connect("/ws") as ws:
            first_msg = ws.receive_json()
            assert first_msg["type"] == "scanner_status"

            # Stage 1 simulated anomaly
            r_anom = client.post(
                "/api/simulate/anomaly",
                json={"side": "YES", "total_vol": 50000, "question": "Will the US impose tariffs on China in 2027?"},
            )
            assert r_anom.status_code == 200
            anom = r_anom.json()
            assert anom["side"] == "YES"
            assert anom["is_active"] is True

            ws_anom = ws.receive_json()
            assert ws_anom["type"] == "anomaly_created"
            assert ws_anom["data"]["id"] == anom["id"]

            ws_status = ws.receive_json()
            assert ws_status["type"] == "scanner_status"
            assert ws_status["data"]["active_anomalies"] == 1

            # Stage 2 correlated post (HIGH keyword match)
            r_post_hi = client.post(
                "/api/simulate/post",
                json={"content": "Huge tariffs on China announced tomorrow!", "match_active": True},
            )
            assert r_post_hi.status_code == 200
            post_hi = r_post_hi.json()
            assert post_hi["is_correlated"] is True
            assert post_hi["confidence"] == "HIGH"
            assert "tariffs" in post_hi["matched_keywords"] or "tariff" in post_hi["matched_keywords"]
            assert len(post_hi["correlated_anomalies"]) == 1

            # Stage 2 correlated post (MEDIUM time-only)
            r_post_med = client.post(
                "/api/simulate/post",
                json={"content": "Great crowds tonight across America!", "match_active": False},
            )
            assert r_post_med.status_code == 200
            post_med = r_post_med.json()
            assert post_med["is_correlated"] is True
            assert post_med["confidence"] == "MEDIUM"

        # Verify persisted lists
        anomalies = client.get("/api/anomalies?active_only=true").json()
        assert len(anomalies) == 1
        assert anomalies[0]["correlated_post_count"] == 2

        posts = client.get("/api/posts?correlated_only=true").json()
        assert len(posts) == 2

        # Webhook test skipped gracefully when unconfigured
        r_wh = client.post("/api/settings/test-webhook", json={"webhook_url": ""})
        assert r_wh.status_code == 200
        assert r_wh.json()["status"] == "skipped"


def test_replay_market_backtest_dedup_and_top_windows() -> None:
    from services.polymarket import replay_market_backtest

    now = 1_800_000_000.0
    settings = SettingsModel(
        min_usd_spike=10000,
        volume_multiplier=4.0,
        imbalance_threshold=0.75,
        ttl_seconds=3600,
    )
    market = {
        "condition_id": "0xdeadbeef12345678",
        "question": "Will the US cut tariffs in 2027?",
        "slug": "us-tariffs-2027",
        "event_slug": "us-tariffs-2027",
    }
    # 3 baseline buckets of $1,500 YES, then two huge spikes 15m apart (deduped by 1h TTL),
    # then another spike 2h later (NOT deduped)
    trades = [
        {"transaction_hash": "b1", "token_id": "y", "timestamp": now - 10800, "size": 3000, "price": 0.5, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        {"transaction_hash": "b2", "token_id": "y", "timestamp": now - 10500, "size": 3000, "price": 0.5, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        {"transaction_hash": "b3", "token_id": "y", "timestamp": now - 10200, "size": 3000, "price": 0.5, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        # Spike 1 (~2.5h ago): $20,000 YES
        {"transaction_hash": "s1", "token_id": "y", "timestamp": now - 9000, "size": 40000, "price": 0.5, "outcome": "Yes", "outcome_index": 0, "side": "BUY"},
        # Spike 2 (15m after spike 1 -> deduped by TTL=3600): $15,000 NO
        {"transaction_hash": "s2", "token_id": "n", "timestamp": now - 8100, "size": 30000, "price": 0.5, "outcome": "No", "outcome_index": 1, "side": "BUY"},
        # Spike 3 (2h after spike 1 -> allowed): $35,000 NO
        {"transaction_hash": "s3", "token_id": "n", "timestamp": now - 1800, "size": 70000, "price": 0.5, "outcome": "No", "outcome_index": 1, "side": "BUY"},
    ]
    hits, windows, unique_trades = replay_market_backtest(
        market=market,
        trades=trades,
        now=now,
        lookback_hours=6,
        settings=settings,
    )
    assert unique_trades == 6
    assert len(hits) == 2
    assert hits[0]["side"] == "YES"
    assert hits[1]["side"] == "NO"
    assert pytest.approx(hits[1]["total_vol"], rel=1e-3) == 35000.0
    assert len(windows) >= 3
    assert any(w["triggered"] for w in windows)

