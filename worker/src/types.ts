import type { PolyPulseEngine } from './engine';

export interface Env {
  POLYPULSE_ENGINE: DurableObjectNamespace<PolyPulseEngine>;
  ASSETS: Fetcher;
}

export type AnomalySide = 'YES' | 'NO';
export type ConfidenceLevel = 'HIGH' | 'MEDIUM';

export interface Settings {
  min_usd_spike: number;
  volume_multiplier: number;
  imbalance_threshold: number;
  ttl_seconds: number;
  poll_interval_sec: number;
  truth_poll_interval_sec: number;
  webhook_url: string;
  telegram_bot_token: string;
  telegram_chat_id: string;
  truth_feed_url: string;
}

export interface MarketRecord {
  condition_id: string;
  question: string;
  slug: string;
  event_slug: string;
  outcomes: string[];
  outcome_prices: number[];
  volume_24hr: number;
  updated_at: number;
  polymarket_url: string;
}

export interface TradeRecord {
  transaction_hash?: string;
  token_id?: string;
  condition_id?: string;
  size?: number | string;
  price?: number | string;
  timestamp?: number | string;
  outcome?: string;
  outcome_index?: number | string | null;
  side?: string;
}

export interface WindowMetrics {
  yes_vol: number;
  no_vol: number;
  total_vol: number;
  trade_count: number;
  imbalance: number;
  rolling_avg: number;
  multiplier: number;
  is_warmed_up: boolean;
  side: AnomalySide;
  buckets: Record<string, number>;
  history_bucket_count: number;
}

export interface AnomalyResponse {
  id: string;
  condition_id: string;
  question: string;
  slug: string;
  market_slug: string;
  polymarket_url: string;
  side: AnomalySide;
  outcome_label: string;
  yes_vol: number;
  no_vol: number;
  total_vol: number;
  imbalance: number;
  rolling_avg: number;
  multiplier: number;
  warmup_triggered: boolean;
  yes_price: number | null;
  trade_count: number;
  is_simulated: boolean;
  detected_at: number;
  expires_at: number;
  alert_sent: boolean;
  is_active: boolean;
  remaining_seconds: number;
  correlated_post_count: number;
}

export interface CorrelatedAnomalyRef {
  anomaly_id: string;
  condition_id: string;
  question: string;
  slug: string;
  polymarket_url: string;
  side: AnomalySide;
  total_vol: number;
  confidence: ConfidenceLevel;
  matched_keywords: string[];
}

export interface PostResponse {
  id: string;
  external_id: string;
  author: string;
  content: string;
  url: string | null;
  source: string;
  published_at: number;
  received_at: number;
  is_correlated: boolean;
  confidence: ConfidenceLevel | null;
  matched_keywords: string[];
  is_simulated: boolean;
  correlated_anomalies: CorrelatedAnomalyRef[];
}

export interface LargestSpikeSummary {
  id: string;
  question: string;
  side: AnomalySide;
  total_vol: number;
  multiplier: number;
  slug: string;
}

export interface KpiSummary {
  active_anomalies: number;
  active_yes: number;
  active_no: number;
  alerts_24h: number;
  stage1_alerts_24h: number;
  stage2_alerts_24h: number;
  largest_spike_24h: LargestSpikeSummary | null;
}

export interface TruthWatcherStatus {
  mode: 'feed' | 'simulator';
  status: 'active' | 'simulator' | 'error' | 'idle';
  feed_url_configured: boolean;
  last_check_at: number | null;
  last_error: string | null;
  posts_count: number;
}

export interface StatusResponse {
  scanner_status: 'running' | 'warming_up' | 'error' | 'idle';
  is_scanning: boolean;
  last_poll_at: number | null;
  last_poll_duration_ms: number | null;
  tracked_markets: number;
  active_anomalies: number;
  ws_clients: number;
  polymarket_error: string | null;
  truth_watcher: TruthWatcherStatus;
  kpis: KpiSummary;
  server_time: number;
}

export interface SocialPostInput {
  external_id: string;
  author: string;
  content: string;
  url: string | null;
  published_at: number;
  source: string;
}

export interface WebhookTestResult {
  ok: boolean;
  status: string;
  detail: string;
  channels: Array<{ channel: string; ok: boolean; detail: string }>;
}

export interface TelemetryState {
  last_poll_at: number | null;
  last_poll_duration_ms: number | null;
  polymarket_error: string | null;
  truth_last_check_at: number | null;
  truth_last_error: string | null;
}

export interface BacktestRequest {
  lookback_hours?: number;
  markets_limit?: number;
  min_usd_spike?: number;
  volume_multiplier?: number;
  imbalance_threshold?: number;
  ttl_seconds?: number;
}

export interface BacktestHit {
  id: string;
  condition_id: string;
  question: string;
  slug: string;
  polymarket_url: string;
  side: AnomalySide;
  yes_vol: number;
  no_vol: number;
  total_vol: number;
  imbalance: number;
  rolling_avg: number;
  multiplier: number;
  warmup_triggered: boolean;
  trade_count: number;
  bucket_ts: number;
}

export interface BacktestTopWindow {
  condition_id: string;
  question: string;
  slug: string;
  polymarket_url: string;
  side: AnomalySide;
  yes_vol: number;
  no_vol: number;
  total_vol: number;
  imbalance: number;
  rolling_avg: number;
  multiplier: number;
  warmup_triggered: boolean;
  trade_count: number;
  bucket_ts: number;
  triggered: boolean;
}

export interface BacktestSummary {
  total_hits: number;
  yes_hits: number;
  no_hits: number;
  unique_markets_hit: number;
  largest_hit_usd: number;
  avg_hit_usd: number;
}

export interface BacktestResponse {
  lookback_hours: number;
  markets_scanned: number;
  trades_analyzed: number;
  duration_ms: number;
  thresholds: {
    min_usd_spike: number;
    volume_multiplier: number;
    imbalance_threshold: number;
    ttl_seconds: number;
  };
  summary: BacktestSummary;
  hits: BacktestHit[];
  top_windows: BacktestTopWindow[];
  generated_at: number;
}

