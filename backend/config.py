from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent
REPO_ROOT = BACKEND_DIR.parent

# Load .env from repo root first, then backend/.env (without overriding real env vars)
load_dotenv(REPO_ROOT / ".env", override=False)
load_dotenv(BACKEND_DIR / ".env", override=False)

GAMMA_MARKETS_URL = "https://gamma-api.polymarket.com/markets"
DATA_API_TRADES_URL = "https://data-api.polymarket.com/v2/trades"
POLYMARKET_EVENT_BASE_URL = "https://polymarket.com/event"


def _resolve_db_path() -> Path:
    raw = os.getenv("DATABASE_PATH", "./polypulse.db").strip()
    path = Path(raw)
    if not path.is_absolute():
        path = (BACKEND_DIR / path).resolve()
    return path


DATABASE_PATH: Path = _resolve_db_path()
PORT: int = int(os.getenv("PORT", "8000"))
TRACKED_MARKETS_LIMIT: int = max(5, min(100, int(os.getenv("TRACKED_MARKETS_LIMIT", "50"))))
FRONTEND_DIST_DIR: Path = REPO_ROOT / "frontend" / "dist"


def get_default_settings() -> dict[str, Any]:
    return {
        "min_usd_spike": float(os.getenv("MIN_USD_SPIKE", "10000")),
        "volume_multiplier": float(os.getenv("VOLUME_MULTIPLIER", "4.0")),
        "imbalance_threshold": float(os.getenv("IMBALANCE_THRESHOLD", "0.75")),
        "ttl_seconds": int(os.getenv("TTL_SECONDS", "7200")),
        "poll_interval_sec": int(os.getenv("POLL_INTERVAL_SEC", "30")),
        "truth_poll_interval_sec": int(os.getenv("TRUTH_POLL_INTERVAL_SEC", "15")),
        "webhook_url": os.getenv("WEBHOOK_URL", "").strip(),
        "telegram_bot_token": os.getenv("TELEGRAM_BOT_TOKEN", "").strip(),
        "telegram_chat_id": os.getenv("TELEGRAM_CHAT_ID", "").strip(),
        "truth_feed_url": os.getenv("TRUTH_FEED_URL", "").strip(),
    }
