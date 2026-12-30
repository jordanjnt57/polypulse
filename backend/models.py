from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator


def _validate_optional_http_url(value: str) -> str:
    cleaned = (value or "").strip()
    if cleaned and not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise ValueError("URL must start with http:// or https://")
    return cleaned


class SettingsModel(BaseModel):
    min_usd_spike: float = Field(default=10000.0, ge=100.0, description="Minimum 5m USD spike volume")
    volume_multiplier: float = Field(default=4.0, ge=1.0, le=100.0, description="Multiplier over rolling baseline")
    imbalance_threshold: float = Field(default=0.75, ge=0.5, le=1.0, description="Directional imbalance threshold (0.50-1.00)")
    ttl_seconds: int = Field(default=7200, ge=60, le=86400, description="Correlation window TTL in seconds")
    poll_interval_sec: int = Field(default=30, ge=5, le=3600, description="Polymarket scan interval in seconds")
    truth_poll_interval_sec: int = Field(default=15, ge=5, le=3600, description="Truth Social poll interval in seconds")
    webhook_url: str = Field(default="", description="Discord, Telegram Bot API, or generic webhook URL")
    telegram_bot_token: str = Field(default="", description="Optional Telegram bot token")
    telegram_chat_id: str = Field(default="", description="Optional Telegram chat ID")
    truth_feed_url: str = Field(default="", description="Optional JSON/RSS/Mastodon/Apify Truth Social feed URL")

    @field_validator("webhook_url", "truth_feed_url")
    @classmethod
    def check_urls(cls, v: str) -> str:
        return _validate_optional_http_url(v)

    @field_validator("telegram_bot_token", "telegram_chat_id")
    @classmethod
    def strip_strings(cls, v: str) -> str:
        return (v or "").strip()


class SettingsUpdate(BaseModel):
    min_usd_spike: float | None = Field(default=None, ge=100.0)
    volume_multiplier: float | None = Field(default=None, ge=1.0, le=100.0)
    imbalance_threshold: float | None = Field(default=None, ge=0.5, le=1.0)
    ttl_seconds: int | None = Field(default=None, ge=60, le=86400)
    poll_interval_sec: int | None = Field(default=None, ge=5, le=3600)
    truth_poll_interval_sec: int | None = Field(default=None, ge=5, le=3600)
    webhook_url: str | None = None
    telegram_bot_token: str | None = None
    telegram_chat_id: str | None = None
    truth_feed_url: str | None = None

    @field_validator("webhook_url", "truth_feed_url")
    @classmethod
    def check_optional_urls(cls, v: str | None) -> str | None:
        if v is None:
            return None
        return _validate_optional_http_url(v)

    @field_validator("telegram_bot_token", "telegram_chat_id")
    @classmethod
    def strip_optional_strings(cls, v: str | None) -> str | None:
        if v is None:
            return None
        return v.strip()


class MarketResponse(BaseModel):
    condition_id: str
    question: str
    slug: str
    event_slug: str
    outcomes: list[str]
    outcome_prices: list[float]
    volume_24hr: float
    updated_at: float
    polymarket_url: str


class AnomalyResponse(BaseModel):
    id: str
    condition_id: str
    question: str
    slug: str
    market_slug: str
    polymarket_url: str
    side: Literal["YES", "NO"]
    outcome_label: str
    yes_vol: float
    no_vol: float
    total_vol: float
    imbalance: float
    rolling_avg: float
    multiplier: float
    warmup_triggered: bool
    yes_price: float | None = None
    trade_count: int
    is_simulated: bool
    detected_at: float
    expires_at: float
    alert_sent: bool
    is_active: bool
    remaining_seconds: int
    correlated_post_count: int = 0


class CorrelatedAnomalyRef(BaseModel):
    anomaly_id: str
    condition_id: str
    question: str
    slug: str
    polymarket_url: str
    side: Literal["YES", "NO"]
    total_vol: float
    confidence: Literal["HIGH", "MEDIUM"]
    matched_keywords: list[str] = Field(default_factory=list)


class PostResponse(BaseModel):
    id: str
    external_id: str
    author: str
    content: str
    url: str | None = None
    source: str
    published_at: float
    received_at: float
    is_correlated: bool
    confidence: Literal["HIGH", "MEDIUM"] | None = None
    matched_keywords: list[str] = Field(default_factory=list)
    is_simulated: bool
    correlated_anomalies: list[CorrelatedAnomalyRef] = Field(default_factory=list)


class LargestSpikeSummary(BaseModel):
    id: str
    question: str
    side: Literal["YES", "NO"]
    total_vol: float
    multiplier: float
    slug: str


class KpiSummary(BaseModel):
    active_anomalies: int
    active_yes: int
    active_no: int
    alerts_24h: int
    stage1_alerts_24h: int
    stage2_alerts_24h: int
    largest_spike_24h: LargestSpikeSummary | None = None


class TruthWatcherStatus(BaseModel):
    mode: Literal["feed", "simulator"]
    status: Literal["active", "simulator", "error", "idle"]
    feed_url_configured: bool
    last_check_at: float | None = None
    last_error: str | None = None
    posts_count: int = 0


class StatusResponse(BaseModel):
    scanner_status: Literal["running", "warming_up", "error", "idle"]
    is_scanning: bool
    last_poll_at: float | None = None
    last_poll_duration_ms: int | None = None
    tracked_markets: int
    active_anomalies: int
    ws_clients: int
    polymarket_error: str | None = None
    truth_watcher: TruthWatcherStatus
    kpis: KpiSummary
    server_time: float


class SimulateAnomalyRequest(BaseModel):
    side: Literal["YES", "NO"] | None = None
    total_vol: float | None = Field(default=None, ge=1000.0, le=50000000.0)
    question: str | None = None


class SimulatePostRequest(BaseModel):
    content: str | None = None
    author: str | None = None
    match_active: bool = True


class TestWebhookRequest(BaseModel):
    webhook_url: str | None = None
    telegram_bot_token: str | None = None
    telegram_chat_id: str | None = None

    @field_validator("webhook_url")
    @classmethod
    def check_url(cls, v: str | None) -> str | None:
        if v is None:
            return None
        return _validate_optional_http_url(v)


class WebhookTestResult(BaseModel):
    ok: bool
    status: str
    detail: str
    channels: list[dict[str, Any]] = Field(default_factory=list)


class BacktestRequest(BaseModel):
    lookback_hours: int = Field(default=24, ge=1, le=72)
    markets_limit: int = Field(default=15, ge=5, le=25)
    min_usd_spike: float | None = Field(default=None, ge=100.0)
    volume_multiplier: float | None = Field(default=None, ge=1.0, le=100.0)
    imbalance_threshold: float | None = Field(default=None, ge=0.5, le=1.0)
    ttl_seconds: int | None = Field(default=None, ge=60, le=86400)


class BacktestHit(BaseModel):
    id: str
    condition_id: str
    question: str
    slug: str
    polymarket_url: str
    side: Literal["YES", "NO"]
    yes_vol: float
    no_vol: float
    total_vol: float
    imbalance: float
    rolling_avg: float
    multiplier: float
    warmup_triggered: bool
    trade_count: int
    bucket_ts: int


class BacktestTopWindow(BaseModel):
    condition_id: str
    question: str
    slug: str
    polymarket_url: str
    side: Literal["YES", "NO"]
    yes_vol: float
    no_vol: float
    total_vol: float
    imbalance: float
    rolling_avg: float
    multiplier: float
    warmup_triggered: bool
    trade_count: int
    bucket_ts: int
    triggered: bool


class BacktestSummary(BaseModel):
    total_hits: int
    yes_hits: int
    no_hits: int
    unique_markets_hit: int
    largest_hit_usd: float
    avg_hit_usd: float


class BacktestResponse(BaseModel):
    lookback_hours: int
    markets_scanned: int
    trades_analyzed: int
    duration_ms: int
    thresholds: dict[str, Any]
    summary: BacktestSummary
    hits: list[BacktestHit]
    top_windows: list[BacktestTopWindow]
    generated_at: float

