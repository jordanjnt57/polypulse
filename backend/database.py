from __future__ import annotations

import json
import time
import uuid
from pathlib import Path
from typing import Any

import aiosqlite

from config import POLYMARKET_EVENT_BASE_URL, get_default_settings
from models import SettingsModel

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS markets (
    condition_id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    slug TEXT NOT NULL,
    event_slug TEXT NOT NULL,
    outcomes TEXT NOT NULL,
    outcome_prices TEXT NOT NULL,
    volume_24hr REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS anomalies (
    id TEXT PRIMARY KEY,
    condition_id TEXT NOT NULL,
    question TEXT NOT NULL,
    slug TEXT NOT NULL,
    market_slug TEXT NOT NULL,
    side TEXT NOT NULL,
    outcome_label TEXT NOT NULL,
    yes_vol REAL NOT NULL,
    no_vol REAL NOT NULL,
    total_vol REAL NOT NULL,
    imbalance REAL NOT NULL,
    rolling_avg REAL NOT NULL,
    multiplier REAL NOT NULL,
    warmup_triggered INTEGER NOT NULL DEFAULT 0,
    yes_price REAL,
    trade_count INTEGER NOT NULL DEFAULT 0,
    is_simulated INTEGER NOT NULL DEFAULT 0,
    detected_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    alert_sent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    external_id TEXT UNIQUE NOT NULL,
    author TEXT NOT NULL,
    content TEXT NOT NULL,
    url TEXT,
    source TEXT NOT NULL,
    published_at REAL NOT NULL,
    received_at REAL NOT NULL,
    is_correlated INTEGER NOT NULL DEFAULT 0,
    confidence TEXT,
    matched_keywords TEXT NOT NULL DEFAULT '[]',
    is_simulated INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS correlations (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    anomaly_id TEXT NOT NULL REFERENCES anomalies(id) ON DELETE CASCADE,
    confidence TEXT NOT NULL,
    matched_keywords TEXT NOT NULL DEFAULT '[]',
    created_at REAL NOT NULL,
    UNIQUE(post_id, anomaly_id)
);

CREATE TABLE IF NOT EXISTS alert_history (
    id TEXT PRIMARY KEY,
    stage INTEGER NOT NULL,
    ref_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    webhook_status TEXT NOT NULL,
    created_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_anomalies_condition_expires ON anomalies(condition_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_anomalies_detected_at ON anomalies(detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_received_at ON posts(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_history_created_at ON alert_history(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_correlations_post_id ON correlations(post_id);
CREATE INDEX IF NOT EXISTS idx_correlations_anomaly_id ON correlations(anomaly_id);
"""


def _coerce_setting_value(key: str, raw: str) -> Any:
    if key in {"min_usd_spike", "volume_multiplier", "imbalance_threshold"}:
        return float(raw)
    if key in {"ttl_seconds", "poll_interval_sec", "truth_poll_interval_sec"}:
        return int(float(raw))
    return str(raw)


def _format_anomaly_row(row: aiosqlite.Row, now: float, correlated_count: int = 0) -> dict[str, Any]:
    expires_at = float(row["expires_at"])
    remaining = max(0, int(expires_at - now))
    slug = row["slug"]
    return {
        "id": row["id"],
        "condition_id": row["condition_id"],
        "question": row["question"],
        "slug": slug,
        "market_slug": row["market_slug"],
        "polymarket_url": f"{POLYMARKET_EVENT_BASE_URL}/{slug}",
        "side": row["side"],
        "outcome_label": row["outcome_label"],
        "yes_vol": round(float(row["yes_vol"]), 2),
        "no_vol": round(float(row["no_vol"]), 2),
        "total_vol": round(float(row["total_vol"]), 2),
        "imbalance": round(float(row["imbalance"]), 4),
        "rolling_avg": round(float(row["rolling_avg"]), 2),
        "multiplier": round(float(row["multiplier"]), 2),
        "warmup_triggered": bool(row["warmup_triggered"]),
        "yes_price": round(float(row["yes_price"]), 4) if row["yes_price"] is not None else None,
        "trade_count": int(row["trade_count"]),
        "is_simulated": bool(row["is_simulated"]),
        "detected_at": float(row["detected_at"]),
        "expires_at": expires_at,
        "alert_sent": bool(row["alert_sent"]),
        "is_active": expires_at > now,
        "remaining_seconds": remaining,
        "correlated_post_count": correlated_count,
    }


class Database:
    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self._conn: aiosqlite.Connection | None = None

    @property
    def conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("Database is not initialized")
        return self._conn

    async def initialize(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = await aiosqlite.connect(str(self.db_path))
        self._conn.row_factory = aiosqlite.Row
        await self._conn.execute("PRAGMA journal_mode=WAL;")
        await self._conn.execute("PRAGMA foreign_keys=ON;")
        await self._conn.executescript(SCHEMA_SQL)
        await self._seed_settings()
        await self._conn.commit()

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    async def _seed_settings(self) -> None:
        now = time.time()
        defaults = get_default_settings()
        for key, value in defaults.items():
            await self.conn.execute(
                "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                (key, str(value), now),
            )

    async def get_settings(self) -> SettingsModel:
        data = get_default_settings()
        async with self.conn.execute("SELECT key, value FROM settings") as cursor:
            rows = await cursor.fetchall()
        for row in rows:
            key = row["key"]
            if key in data:
                try:
                    data[key] = _coerce_setting_value(key, row["value"])
                except (TypeError, ValueError):
                    continue
        return SettingsModel(**data)

    async def update_settings(self, updates: dict[str, Any]) -> SettingsModel:
        current = (await self.get_settings()).model_dump()
        for key, value in updates.items():
            if value is not None and key in current:
                current[key] = value
        validated = SettingsModel(**current)
        now = time.time()
        for key, value in validated.model_dump().items():
            await self.conn.execute(
                """
                INSERT INTO settings (key, value, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                """,
                (key, str(value), now),
            )
        await self.conn.commit()
        return validated

    async def upsert_markets(self, markets: list[dict[str, Any]]) -> None:
        if not markets:
            return
        now = time.time()
        await self.conn.executemany(
            """
            INSERT INTO markets (
                condition_id, question, slug, event_slug, outcomes, outcome_prices, volume_24hr, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(condition_id) DO UPDATE SET
                question=excluded.question,
                slug=excluded.slug,
                event_slug=excluded.event_slug,
                outcomes=excluded.outcomes,
                outcome_prices=excluded.outcome_prices,
                volume_24hr=excluded.volume_24hr,
                updated_at=excluded.updated_at
            """,
            [
                (
                    m["condition_id"],
                    m["question"],
                    m["slug"],
                    m["event_slug"],
                    json.dumps(m["outcomes"]),
                    json.dumps(m["outcome_prices"]),
                    float(m["volume_24hr"]),
                    now,
                )
                for m in markets
            ],
        )
        await self.conn.commit()

    async def list_markets(self, limit: int = 50) -> list[dict[str, Any]]:
        async with self.conn.execute(
            "SELECT * FROM markets ORDER BY volume_24hr DESC LIMIT ?",
            (limit,),
        ) as cursor:
            rows = await cursor.fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            event_slug = row["event_slug"] or row["slug"]
            results.append(
                {
                    "condition_id": row["condition_id"],
                    "question": row["question"],
                    "slug": row["slug"],
                    "event_slug": event_slug,
                    "outcomes": json.loads(row["outcomes"]),
                    "outcome_prices": [float(p) for p in json.loads(row["outcome_prices"])],
                    "volume_24hr": round(float(row["volume_24hr"]), 2),
                    "updated_at": float(row["updated_at"]),
                    "polymarket_url": f"{POLYMARKET_EVENT_BASE_URL}/{event_slug}",
                }
            )
        return results

    async def count_markets(self) -> int:
        async with self.conn.execute("SELECT COUNT(*) AS cnt FROM markets") as cursor:
            row = await cursor.fetchone()
        return int(row["cnt"]) if row else 0

    async def has_active_anomaly(self, condition_id: str, now: float | None = None) -> bool:
        ts = now if now is not None else time.time()
        async with self.conn.execute(
            "SELECT 1 FROM anomalies WHERE condition_id = ? AND expires_at > ? LIMIT 1",
            (condition_id, ts),
        ) as cursor:
            row = await cursor.fetchone()
        return row is not None

    async def insert_anomaly(self, anomaly: dict[str, Any]) -> dict[str, Any]:
        anomaly_id = anomaly.get("id") or f"anom_{uuid.uuid4().hex[:12]}"
        now = time.time()
        record = {
            "id": anomaly_id,
            "condition_id": anomaly["condition_id"],
            "question": anomaly["question"],
            "slug": anomaly["slug"],
            "market_slug": anomaly.get("market_slug", anomaly["slug"]),
            "side": anomaly["side"],
            "outcome_label": anomaly.get("outcome_label", anomaly["side"]),
            "yes_vol": float(anomaly["yes_vol"]),
            "no_vol": float(anomaly["no_vol"]),
            "total_vol": float(anomaly["total_vol"]),
            "imbalance": float(anomaly["imbalance"]),
            "rolling_avg": float(anomaly.get("rolling_avg", 0.0)),
            "multiplier": float(anomaly.get("multiplier", 0.0)),
            "warmup_triggered": int(bool(anomaly.get("warmup_triggered", False))),
            "yes_price": float(anomaly["yes_price"]) if anomaly.get("yes_price") is not None else None,
            "trade_count": int(anomaly.get("trade_count", 0)),
            "is_simulated": int(bool(anomaly.get("is_simulated", False))),
            "detected_at": float(anomaly.get("detected_at", now)),
            "expires_at": float(anomaly["expires_at"]),
            "alert_sent": int(bool(anomaly.get("alert_sent", False))),
        }
        await self.conn.execute(
            """
            INSERT INTO anomalies (
                id, condition_id, question, slug, market_slug, side, outcome_label,
                yes_vol, no_vol, total_vol, imbalance, rolling_avg, multiplier,
                warmup_triggered, yes_price, trade_count, is_simulated,
                detected_at, expires_at, alert_sent
            ) VALUES (
                :id, :condition_id, :question, :slug, :market_slug, :side, :outcome_label,
                :yes_vol, :no_vol, :total_vol, :imbalance, :rolling_avg, :multiplier,
                :warmup_triggered, :yes_price, :trade_count, :is_simulated,
                :detected_at, :expires_at, :alert_sent
            )
            """,
            record,
        )
        await self.conn.commit()
        async with self.conn.execute("SELECT * FROM anomalies WHERE id = ?", (anomaly_id,)) as cursor:
            row = await cursor.fetchone()
        return _format_anomaly_row(row, now=now, correlated_count=0)

    async def mark_anomaly_alert_sent(self, anomaly_id: str, sent: bool = True) -> None:
        await self.conn.execute(
            "UPDATE anomalies SET alert_sent = ? WHERE id = ?",
            (1 if sent else 0, anomaly_id),
        )
        await self.conn.commit()

    async def list_anomalies(self, active_only: bool = False, limit: int = 100) -> list[dict[str, Any]]:
        now = time.time()
        where_clause = "WHERE a.expires_at > ?" if active_only else ""
        params: list[Any] = [now, limit] if active_only else [limit]
        query = f"""
            SELECT a.*, COUNT(c.id) AS correlated_post_count
            FROM anomalies a
            LEFT JOIN correlations c ON c.anomaly_id = a.id
            {where_clause}
            GROUP BY a.id
            ORDER BY a.detected_at DESC
            LIMIT ?
        """
        async with self.conn.execute(query, params) as cursor:
            rows = await cursor.fetchall()
        return [_format_anomaly_row(row, now=now, correlated_count=int(row["correlated_post_count"])) for row in rows]

    async def get_active_anomalies(self, now: float | None = None) -> list[dict[str, Any]]:
        ts = now if now is not None else time.time()
        async with self.conn.execute(
            """
            SELECT a.*, COUNT(c.id) AS correlated_post_count
            FROM anomalies a
            LEFT JOIN correlations c ON c.anomaly_id = a.id
            WHERE a.expires_at > ?
            GROUP BY a.id
            ORDER BY a.detected_at DESC
            """,
            (ts,),
        ) as cursor:
            rows = await cursor.fetchall()
        return [_format_anomaly_row(row, now=ts, correlated_count=int(row["correlated_post_count"])) for row in rows]

    async def post_exists(self, external_id: str) -> bool:
        async with self.conn.execute(
            "SELECT 1 FROM posts WHERE external_id = ? LIMIT 1",
            (external_id,),
        ) as cursor:
            row = await cursor.fetchone()
        return row is not None

    async def insert_post_with_correlations(
        self,
        post: dict[str, Any],
        correlations: list[dict[str, Any]],
    ) -> dict[str, Any]:
        post_id = post.get("id") or f"post_{uuid.uuid4().hex[:12]}"
        now = time.time()
        is_correlated = len(correlations) > 0
        top_confidence: str | None = None
        all_keywords: list[str] = []
        if is_correlated:
            top_confidence = "HIGH" if any(c["confidence"] == "HIGH" for c in correlations) else "MEDIUM"
            seen_kw: set[str] = set()
            for corr in correlations:
                for kw in corr.get("matched_keywords", []):
                    if kw not in seen_kw:
                        seen_kw.add(kw)
                        all_keywords.append(kw)

        await self.conn.execute(
            """
            INSERT INTO posts (
                id, external_id, author, content, url, source, published_at, received_at,
                is_correlated, confidence, matched_keywords, is_simulated
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                post_id,
                post["external_id"],
                post["author"],
                post["content"],
                post.get("url"),
                post["source"],
                float(post.get("published_at", now)),
                float(post.get("received_at", now)),
                1 if is_correlated else 0,
                top_confidence,
                json.dumps(all_keywords),
                1 if post.get("is_simulated", False) else 0,
            ),
        )

        for corr in correlations:
            await self.conn.execute(
                """
                INSERT OR IGNORE INTO correlations (
                    id, post_id, anomaly_id, confidence, matched_keywords, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    f"corr_{uuid.uuid4().hex[:12]}",
                    post_id,
                    corr["anomaly_id"],
                    corr["confidence"],
                    json.dumps(corr.get("matched_keywords", [])),
                    now,
                ),
            )
        await self.conn.commit()
        return await self.get_post_by_id(post_id)  # type: ignore[return-value]

    async def get_post_by_id(self, post_id: str) -> dict[str, Any] | None:
        async with self.conn.execute("SELECT * FROM posts WHERE id = ?", (post_id,)) as cursor:
            row = await cursor.fetchone()
        if row is None:
            return None
        corr_map = await self._load_correlations_for_posts([post_id])
        return self._format_post_row(row, corr_map.get(post_id, []))

    async def list_posts(self, limit: int = 100, correlated_only: bool = False) -> list[dict[str, Any]]:
        where_clause = "WHERE is_correlated = 1" if correlated_only else ""
        async with self.conn.execute(
            f"SELECT * FROM posts {where_clause} ORDER BY received_at DESC LIMIT ?",
            (limit,),
        ) as cursor:
            rows = await cursor.fetchall()
        if not rows:
            return []
        post_ids = [row["id"] for row in rows]
        corr_map = await self._load_correlations_for_posts(post_ids)
        return [self._format_post_row(row, corr_map.get(row["id"], [])) for row in rows]

    async def count_posts(self) -> int:
        async with self.conn.execute("SELECT COUNT(*) AS cnt FROM posts") as cursor:
            row = await cursor.fetchone()
        return int(row["cnt"]) if row else 0

    async def _load_correlations_for_posts(self, post_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
        if not post_ids:
            return {}
        placeholders = ",".join("?" for _ in post_ids)
        query = f"""
            SELECT
                c.post_id, c.anomaly_id, c.confidence, c.matched_keywords,
                a.condition_id, a.question, a.slug, a.side, a.total_vol
            FROM correlations c
            JOIN anomalies a ON a.id = c.anomaly_id
            WHERE c.post_id IN ({placeholders})
            ORDER BY CASE c.confidence WHEN 'HIGH' THEN 0 ELSE 1 END, a.total_vol DESC
        """
        async with self.conn.execute(query, post_ids) as cursor:
            rows = await cursor.fetchall()
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            slug = row["slug"]
            grouped.setdefault(row["post_id"], []).append(
                {
                    "anomaly_id": row["anomaly_id"],
                    "condition_id": row["condition_id"],
                    "question": row["question"],
                    "slug": slug,
                    "polymarket_url": f"{POLYMARKET_EVENT_BASE_URL}/{slug}",
                    "side": row["side"],
                    "total_vol": round(float(row["total_vol"]), 2),
                    "confidence": row["confidence"],
                    "matched_keywords": json.loads(row["matched_keywords"] or "[]"),
                }
            )
        return grouped

    @staticmethod
    def _format_post_row(row: aiosqlite.Row, correlations: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "id": row["id"],
            "external_id": row["external_id"],
            "author": row["author"],
            "content": row["content"],
            "url": row["url"],
            "source": row["source"],
            "published_at": float(row["published_at"]),
            "received_at": float(row["received_at"]),
            "is_correlated": bool(row["is_correlated"]),
            "confidence": row["confidence"],
            "matched_keywords": json.loads(row["matched_keywords"] or "[]"),
            "is_simulated": bool(row["is_simulated"]),
            "correlated_anomalies": correlations,
        }

    async def insert_alert_history(
        self,
        stage: int,
        ref_id: str,
        title: str,
        summary: str,
        webhook_status: str = "pending",
    ) -> str:
        alert_id = f"alrt_{uuid.uuid4().hex[:12]}"
        await self.conn.execute(
            """
            INSERT INTO alert_history (id, stage, ref_id, title, summary, webhook_status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (alert_id, stage, ref_id, title, summary, webhook_status, time.time()),
        )
        await self.conn.commit()
        return alert_id

    async def update_alert_status(self, alert_id: str, status: str) -> None:
        await self.conn.execute(
            "UPDATE alert_history SET webhook_status = ? WHERE id = ?",
            (status, alert_id),
        )
        await self.conn.commit()

    async def get_kpi_stats(self, now: float | None = None) -> dict[str, Any]:
        ts = now if now is not None else time.time()
        day_ago = ts - 86400.0

        async with self.conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN side = 'YES' THEN 1 ELSE 0 END) AS yes_cnt,
                SUM(CASE WHEN side = 'NO' THEN 1 ELSE 0 END) AS no_cnt
            FROM anomalies
            WHERE expires_at > ?
            """,
            (ts,),
        ) as cursor:
            active_row = await cursor.fetchone()

        async with self.conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN stage = 1 THEN 1 ELSE 0 END) AS s1,
                SUM(CASE WHEN stage = 2 THEN 1 ELSE 0 END) AS s2
            FROM alert_history
            WHERE created_at >= ?
            """,
            (day_ago,),
        ) as cursor:
            alerts_row = await cursor.fetchone()

        async with self.conn.execute(
            """
            SELECT id, question, side, total_vol, multiplier, slug
            FROM anomalies
            WHERE detected_at >= ?
            ORDER BY total_vol DESC
            LIMIT 1
            """,
            (day_ago,),
        ) as cursor:
            largest_row = await cursor.fetchone()

        largest = None
        if largest_row is not None:
            largest = {
                "id": largest_row["id"],
                "question": largest_row["question"],
                "side": largest_row["side"],
                "total_vol": round(float(largest_row["total_vol"]), 2),
                "multiplier": round(float(largest_row["multiplier"]), 2),
                "slug": largest_row["slug"],
            }

        return {
            "active_anomalies": int(active_row["total"] or 0) if active_row else 0,
            "active_yes": int(active_row["yes_cnt"] or 0) if active_row else 0,
            "active_no": int(active_row["no_cnt"] or 0) if active_row else 0,
            "alerts_24h": int(alerts_row["total"] or 0) if alerts_row else 0,
            "stage1_alerts_24h": int(alerts_row["s1"] or 0) if alerts_row else 0,
            "stage2_alerts_24h": int(alerts_row["s2"] or 0) if alerts_row else 0,
            "largest_spike_24h": largest,
        }
