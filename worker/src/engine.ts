import { DurableObject } from 'cloudflare:workers';
import { sendStage1Alert, sendStage2Alert, sendTestWebhook } from './alerts';
import {
  DATA_API_TRADES_URL,
  DEFAULT_SETTINGS,
  GAMMA_MARKETS_URL,
  POLYMARKET_EVENT_BASE_URL,
  SHORT_KEEP_TOKENS,
  SIMULATOR_GENERIC_POSTS,
  TRACKED_MARKETS_LIMIT,
  computeKeywordOverlap,
  computeWindowMetrics,
  evaluateStage1Trigger,
  extractKeywords,
  parseFeedPayload,
  parseGammaMarket,
  round2,
  round4,
  runMarketBacktest,
  validateSettingsUpdate,
} from './logic';
import type {
  AnomalyResponse,
  AnomalySide,
  BacktestHit,
  BacktestRequest,
  BacktestResponse,
  BacktestTopWindow,
  ConfidenceLevel,
  CorrelatedAnomalyRef,
  Env,
  KpiSummary,
  MarketRecord,
  PostResponse,
  Settings,
  SocialPostInput,
  StatusResponse,
  TelemetryState,
  TradeRecord,
  TruthWatcherStatus,
  WindowMetrics,
} from './types';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS state_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS anomalies (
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
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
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
  )`,
  `CREATE TABLE IF NOT EXISTS correlations (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    anomaly_id TEXT NOT NULL REFERENCES anomalies(id) ON DELETE CASCADE,
    confidence TEXT NOT NULL,
    matched_keywords TEXT NOT NULL DEFAULT '[]',
    created_at REAL NOT NULL,
    UNIQUE(post_id, anomaly_id)
  )`,
  `CREATE TABLE IF NOT EXISTS alert_history (
    id TEXT PRIMARY KEY,
    stage INTEGER NOT NULL,
    ref_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    webhook_status TEXT NOT NULL,
    created_at REAL NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_anomalies_condition_expires ON anomalies(condition_id, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_anomalies_detected_at ON anomalies(detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_posts_received_at ON posts(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_alert_history_created_at ON alert_history(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_correlations_post_id ON correlations(post_id)`,
  `CREATE INDEX IF NOT EXISTS idx_correlations_anomaly_id ON correlations(anomaly_id)`,
];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS,
    },
  });
}

function randomHex(bytes = 6): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function coerceSettingValue(key: keyof Settings, raw: string): Settings[keyof Settings] {
  if (key === 'min_usd_spike' || key === 'volume_multiplier' || key === 'imbalance_threshold') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : DEFAULT_SETTINGS[key];
  }
  if (key === 'ttl_seconds' || key === 'poll_interval_sec' || key === 'truth_poll_interval_sec') {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : DEFAULT_SETTINGS[key];
  }
  return String(raw);
}

function formatAnomalyRow(row: Record<string, unknown>, nowSec: number, correlatedCount = 0): AnomalyResponse {
  const expiresAt = Number(row.expires_at);
  const slug = String(row.slug);
  return {
    id: String(row.id),
    condition_id: String(row.condition_id),
    question: String(row.question),
    slug,
    market_slug: String(row.market_slug),
    polymarket_url: `${POLYMARKET_EVENT_BASE_URL}/${slug}`,
    side: row.side === 'NO' ? 'NO' : 'YES',
    outcome_label: String(row.outcome_label),
    yes_vol: round2(Number(row.yes_vol)),
    no_vol: round2(Number(row.no_vol)),
    total_vol: round2(Number(row.total_vol)),
    imbalance: round4(Number(row.imbalance)),
    rolling_avg: round2(Number(row.rolling_avg)),
    multiplier: round2(Number(row.multiplier)),
    warmup_triggered: Boolean(Number(row.warmup_triggered)),
    yes_price: row.yes_price === null || row.yes_price === undefined ? null : round4(Number(row.yes_price)),
    trade_count: Number(row.trade_count ?? 0),
    is_simulated: Boolean(Number(row.is_simulated)),
    detected_at: Number(row.detected_at),
    expires_at: expiresAt,
    alert_sent: Boolean(Number(row.alert_sent)),
    is_active: expiresAt > nowSec,
    remaining_seconds: Math.max(0, Math.floor(expiresAt - nowSec)),
    correlated_post_count: correlatedCount,
  };
}

export class PolyPulseEngine extends DurableObject<Env> {
  private sql: SqlStorage;
  private isScanning = false;
  private telemetry: TelemetryState = {
    last_poll_at: null,
    last_poll_duration_ms: null,
    polymarket_error: null,
    truth_last_check_at: null,
    truth_last_error: null,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    // Auto-reply to WebSocket ping heartbeats without waking hibernating object
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', JSON.stringify({ type: 'pong', data: { ok: true }, ts: 0 })),
    );

    this.ctx.blockConcurrencyWhile(async () => {
      for (const stmt of SCHEMA_STATEMENTS) {
        this.sql.exec(stmt);
      }
      this.seedDefaultSettings();
      this.loadTelemetry();
    });
  }

  private get nowSec(): number {
    return Date.now() / 1000;
  }

  private seedDefaultSettings(): void {
    const now = this.nowSec;
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      this.sql.exec(
        'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
        key,
        String(value),
        now,
      );
    }
  }

  private getCache<T>(key: string, fallback: T): T {
    const rows = this.sql.exec('SELECT value FROM state_cache WHERE key = ? LIMIT 1', key).toArray();
    if (rows.length === 0) return fallback;
    try {
      return JSON.parse(String(rows[0].value)) as T;
    } catch {
      return fallback;
    }
  }

  private setCache(key: string, value: unknown): void {
    this.sql.exec(
      `INSERT INTO state_cache (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      this.nowSec,
    );
  }

  private loadTelemetry(): void {
    this.telemetry = this.getCache<TelemetryState>('telemetry', {
      last_poll_at: null,
      last_poll_duration_ms: null,
      polymarket_error: null,
      truth_last_check_at: null,
      truth_last_error: null,
    });
  }

  private saveTelemetry(): void {
    this.setCache('telemetry', this.telemetry);
  }

  private getSettings(): Settings {
    const settings: Settings = { ...DEFAULT_SETTINGS };
    const rows = this.sql.exec('SELECT key, value FROM settings').toArray();
    for (const row of rows) {
      const k = String(row.key) as keyof Settings;
      if (k in settings) {
        (settings as unknown as Record<string, unknown>)[k] = coerceSettingValue(k, String(row.value));
      }
    }
    return settings;
  }

  private saveSettings(next: Settings): void {
    const now = this.nowSec;
    for (const [key, value] of Object.entries(next)) {
      this.sql.exec(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        key,
        String(value),
        now,
      );
    }
  }

  private getMarkets(limit = TRACKED_MARKETS_LIMIT): MarketRecord[] {
    const cached = this.getCache<MarketRecord[]>('markets', []);
    return cached.slice(0, limit);
  }

  private hasActiveAnomaly(conditionId: string, nowSec: number): boolean {
    const rows = this.sql
      .exec('SELECT 1 FROM anomalies WHERE condition_id = ? AND expires_at > ? LIMIT 1', conditionId, nowSec)
      .toArray();
    return rows.length > 0;
  }

  private insertAnomalyRow(data: {
    condition_id: string;
    question: string;
    slug: string;
    market_slug: string;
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
  }): AnomalyResponse {
    const id = `anom_${randomHex(6)}`;
    this.sql.exec(
      `INSERT INTO anomalies (
        id, condition_id, question, slug, market_slug, side, outcome_label,
        yes_vol, no_vol, total_vol, imbalance, rolling_avg, multiplier,
        warmup_triggered, yes_price, trade_count, is_simulated,
        detected_at, expires_at, alert_sent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      id,
      data.condition_id,
      data.question,
      data.slug,
      data.market_slug,
      data.side,
      data.outcome_label,
      data.yes_vol,
      data.no_vol,
      data.total_vol,
      data.imbalance,
      data.rolling_avg,
      data.multiplier,
      data.warmup_triggered ? 1 : 0,
      data.yes_price,
      data.trade_count,
      data.is_simulated ? 1 : 0,
      data.detected_at,
      data.expires_at,
    );
    const row = this.sql.exec('SELECT * FROM anomalies WHERE id = ? LIMIT 1', id).toArray()[0];
    return formatAnomalyRow(row, this.nowSec, 0);
  }

  private listAnomalies(activeOnly = false, limit = 100): AnomalyResponse[] {
    const now = this.nowSec;
    const rows = activeOnly
      ? this.sql
          .exec(
            `SELECT a.*, COUNT(c.id) AS correlated_post_count
             FROM anomalies a
             LEFT JOIN correlations c ON c.anomaly_id = a.id
             WHERE a.expires_at > ?
             GROUP BY a.id
             ORDER BY a.detected_at DESC
             LIMIT ?`,
            now,
            limit,
          )
          .toArray()
      : this.sql
          .exec(
            `SELECT a.*, COUNT(c.id) AS correlated_post_count
             FROM anomalies a
             LEFT JOIN correlations c ON c.anomaly_id = a.id
             GROUP BY a.id
             ORDER BY a.detected_at DESC
             LIMIT ?`,
            limit,
          )
          .toArray();
    return rows.map((r) => formatAnomalyRow(r, now, Number(r.correlated_post_count ?? 0)));
  }

  private getActiveAnomalies(nowSec: number): AnomalyResponse[] {
    const rows = this.sql
      .exec(
        `SELECT a.*, COUNT(c.id) AS correlated_post_count
         FROM anomalies a
         LEFT JOIN correlations c ON c.anomaly_id = a.id
         WHERE a.expires_at > ?
         GROUP BY a.id
         ORDER BY a.detected_at DESC`,
        nowSec,
      )
      .toArray();
    return rows.map((r) => formatAnomalyRow(r, nowSec, Number(r.correlated_post_count ?? 0)));
  }

  private postExists(externalId: string): boolean {
    const rows = this.sql.exec('SELECT 1 FROM posts WHERE external_id = ? LIMIT 1', externalId).toArray();
    return rows.length > 0;
  }

  private loadCorrelationsForPosts(postIds: string[]): Map<string, CorrelatedAnomalyRef[]> {
    const map = new Map<string, CorrelatedAnomalyRef[]>();
    if (postIds.length === 0) return map;
    const placeholders = postIds.map(() => '?').join(',');
    const rows = this.sql
      .exec(
        `SELECT
           c.post_id, c.anomaly_id, c.confidence, c.matched_keywords,
           a.condition_id, a.question, a.slug, a.side, a.total_vol
         FROM correlations c
         JOIN anomalies a ON a.id = c.anomaly_id
         WHERE c.post_id IN (${placeholders})
         ORDER BY CASE c.confidence WHEN 'HIGH' THEN 0 ELSE 1 END, a.total_vol DESC`,
        ...postIds,
      )
      .toArray();

    for (const r of rows) {
      const postId = String(r.post_id);
      const slug = String(r.slug);
      let keywords: string[] = [];
      try {
        keywords = JSON.parse(String(r.matched_keywords ?? '[]')) as string[];
      } catch {
        keywords = [];
      }
      const ref: CorrelatedAnomalyRef = {
        anomaly_id: String(r.anomaly_id),
        condition_id: String(r.condition_id),
        question: String(r.question),
        slug,
        polymarket_url: `${POLYMARKET_EVENT_BASE_URL}/${slug}`,
        side: r.side === 'NO' ? 'NO' : 'YES',
        total_vol: round2(Number(r.total_vol)),
        confidence: r.confidence === 'HIGH' ? 'HIGH' : 'MEDIUM',
        matched_keywords: keywords,
      };
      const existing = map.get(postId) ?? [];
      existing.push(ref);
      map.set(postId, existing);
    }
    return map;
  }

  private formatPostRow(row: Record<string, unknown>, correlations: CorrelatedAnomalyRef[]): PostResponse {
    let keywords: string[] = [];
    try {
      keywords = JSON.parse(String(row.matched_keywords ?? '[]')) as string[];
    } catch {
      keywords = [];
    }
    const confRaw = row.confidence;
    const confidence: ConfidenceLevel | null =
      confRaw === 'HIGH' ? 'HIGH' : confRaw === 'MEDIUM' ? 'MEDIUM' : null;
    return {
      id: String(row.id),
      external_id: String(row.external_id),
      author: String(row.author),
      content: String(row.content),
      url: row.url ? String(row.url) : null,
      source: String(row.source),
      published_at: Number(row.published_at),
      received_at: Number(row.received_at),
      is_correlated: Boolean(Number(row.is_correlated)),
      confidence,
      matched_keywords: keywords,
      is_simulated: Boolean(Number(row.is_simulated)),
      correlated_anomalies: correlations,
    };
  }

  private listPosts(correlatedOnly = false, limit = 100): PostResponse[] {
    const rows = correlatedOnly
      ? this.sql.exec('SELECT * FROM posts WHERE is_correlated = 1 ORDER BY received_at DESC LIMIT ?', limit).toArray()
      : this.sql.exec('SELECT * FROM posts ORDER BY received_at DESC LIMIT ?', limit).toArray();
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const corrMap = this.loadCorrelationsForPosts(ids);
    return rows.map((r) => this.formatPostRow(r, corrMap.get(String(r.id)) ?? []));
  }

  private countPosts(): number {
    const rows = this.sql.exec('SELECT COUNT(*) AS cnt FROM posts').toArray();
    return Number(rows[0]?.cnt ?? 0);
  }

  private insertAlertHistory(stage: number, refId: string, title: string, summary: string, status = 'pending'): string {
    const id = `alrt_${randomHex(6)}`;
    this.sql.exec(
      `INSERT INTO alert_history (id, stage, ref_id, title, summary, webhook_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      stage,
      refId,
      title,
      summary,
      status,
      this.nowSec,
    );
    return id;
  }

  private updateAlertStatus(alertId: string, status: string): void {
    this.sql.exec('UPDATE alert_history SET webhook_status = ? WHERE id = ?', status, alertId);
  }

  private getKpiStats(nowSec: number): KpiSummary {
    const dayAgo = nowSec - 86400;
    const activeRow = this.sql
      .exec(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN side = 'YES' THEN 1 ELSE 0 END) AS yes_cnt,
           SUM(CASE WHEN side = 'NO' THEN 1 ELSE 0 END) AS no_cnt
         FROM anomalies
         WHERE expires_at > ?`,
        nowSec,
      )
      .toArray()[0];

    const alertsRow = this.sql
      .exec(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN stage = 1 THEN 1 ELSE 0 END) AS s1,
           SUM(CASE WHEN stage = 2 THEN 1 ELSE 0 END) AS s2
         FROM alert_history
         WHERE created_at >= ?`,
        dayAgo,
      )
      .toArray()[0];

    const largestRows = this.sql
      .exec(
        `SELECT id, question, side, total_vol, multiplier, slug
         FROM anomalies
         WHERE detected_at >= ?
         ORDER BY total_vol DESC
         LIMIT 1`,
        dayAgo,
      )
      .toArray();

    const largest = largestRows[0]
      ? {
          id: String(largestRows[0].id),
          question: String(largestRows[0].question),
          side: (largestRows[0].side === 'NO' ? 'NO' : 'YES') as AnomalySide,
          total_vol: round2(Number(largestRows[0].total_vol)),
          multiplier: round2(Number(largestRows[0].multiplier)),
          slug: String(largestRows[0].slug),
        }
      : null;

    return {
      active_anomalies: Number(activeRow?.total ?? 0),
      active_yes: Number(activeRow?.yes_cnt ?? 0),
      active_no: Number(activeRow?.no_cnt ?? 0),
      alerts_24h: Number(alertsRow?.total ?? 0),
      stage1_alerts_24h: Number(alertsRow?.s1 ?? 0),
      stage2_alerts_24h: Number(alertsRow?.s2 ?? 0),
      largest_spike_24h: largest,
    };
  }

  private getTruthStatus(settings: Settings): TruthWatcherStatus {
    const hasUrl = settings.truth_feed_url.trim().length > 0;
    const postsCount = this.countPosts();
    if (!hasUrl) {
      return {
        mode: 'simulator',
        status: 'simulator',
        feed_url_configured: false,
        last_check_at: this.telemetry.truth_last_check_at,
        last_error: null,
        posts_count: postsCount,
      };
    }
    return {
      mode: 'feed',
      status: this.telemetry.truth_last_error ? 'error' : 'active',
      feed_url_configured: true,
      last_check_at: this.telemetry.truth_last_check_at,
      last_error: this.telemetry.truth_last_error,
      posts_count: postsCount,
    };
  }

  private buildStatus(): StatusResponse {
    const now = this.nowSec;
    const settings = this.getSettings();
    const kpis = this.getKpiStats(now);
    const markets = this.getMarkets(TRACKED_MARKETS_LIMIT);
    const wsClients = this.ctx.getWebSockets().length;

    let state: StatusResponse['scanner_status'] = 'running';
    if (this.telemetry.polymarket_error) {
      state = 'error';
    } else if (this.telemetry.last_poll_at === null) {
      state = 'warming_up';
    }

    return {
      scanner_status: state,
      is_scanning: this.isScanning,
      last_poll_at: this.telemetry.last_poll_at,
      last_poll_duration_ms: this.telemetry.last_poll_duration_ms,
      tracked_markets: markets.length,
      active_anomalies: kpis.active_anomalies,
      ws_clients: wsClients,
      polymarket_error: this.telemetry.polymarket_error,
      truth_watcher: this.getTruthStatus(settings),
      kpis,
      server_time: now,
    };
  }

  private broadcast(type: string, data: unknown): void {
    const payload = JSON.stringify({ type, data, ts: this.nowSec });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, 'send failed');
        } catch {
          // ignore
        }
      }
    }
  }

  private async ensureAlarmScheduled(forceSoonMs?: number): Promise<void> {
    const settings = this.getSettings();
    const intervalSec = Math.max(
      5,
      Math.min(
        settings.poll_interval_sec,
        settings.truth_feed_url.trim() ? settings.truth_poll_interval_sec : settings.poll_interval_sec,
      ),
    );
    const desiredAt = forceSoonMs !== undefined ? Date.now() + forceSoonMs : Date.now() + intervalSec * 1000;
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || (forceSoonMs !== undefined && existing > desiredAt)) {
      await this.ctx.storage.setAlarm(desiredAt);
    }
  }

  private async fetchMarketTrades(conditionId: string, limit = 100): Promise<TradeRecord[]> {
    const url = `${DATA_API_TRADES_URL}?condition=${encodeURIComponent(conditionId)}&limit=${limit}&taker_only=true`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'PolyPulse/1.0' },
        signal: AbortSignal.timeout(10000),
      });
      if (resp.status === 429 && attempt === 0) {
        const retry = Math.min(4, Math.max(1, Number(resp.headers.get('retry-after') ?? '2') || 2));
        await new Promise((r) => setTimeout(r, retry * 1000));
        continue;
      }
      if (!resp.ok) {
        throw new Error(`Data API v2 HTTP ${resp.status}`);
      }
      const body = (await resp.json()) as { data?: unknown };
      return Array.isArray(body?.data) ? (body.data as TradeRecord[]) : [];
    }
    return [];
  }

  private async fetchActiveMarketsFromGamma(limit: number, nowSec: number): Promise<MarketRecord[]> {
    const gammaUrl = `${GAMMA_MARKETS_URL}?closed=false&active=true&order=volume24hr&ascending=false&limit=${limit}`;
    const gammaResp = await fetch(gammaUrl, {
      headers: { 'User-Agent': 'PolyPulse/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!gammaResp.ok) {
      throw new Error(`Gamma API HTTP ${gammaResp.status}`);
    }
    const rawMarkets = await gammaResp.json();
    if (!Array.isArray(rawMarkets)) {
      throw new Error('Unexpected Gamma API payload');
    }

    const markets: MarketRecord[] = [];
    for (const item of rawMarkets) {
      if (item && typeof item === 'object') {
        const parsed = parseGammaMarket(item as Record<string, unknown>, nowSec);
        if (parsed) markets.push(parsed);
      }
    }
    return markets;
  }

  private async recordAnomaly(
    market: Pick<MarketRecord, 'condition_id' | 'question' | 'slug' | 'event_slug' | 'outcomes' | 'outcome_prices'>,
    metrics: Pick<WindowMetrics, 'yes_vol' | 'no_vol' | 'total_vol' | 'imbalance' | 'rolling_avg' | 'multiplier' | 'trade_count' | 'side'>,
    settings: Settings,
    warmupTriggered: boolean,
    isSimulated: boolean,
    overrideSide?: AnomalySide,
  ): Promise<AnomalyResponse> {
    const now = this.nowSec;
    const side = overrideSide ?? metrics.side;
    const outcomes = market.outcomes ?? ['Yes', 'No'];
    const outcomeLabel = side === 'YES' ? (outcomes[0] ?? 'Yes') : (outcomes[1] ?? 'No');
    const yesPrice = market.outcome_prices.length > 0 ? market.outcome_prices[0] : null;

    const anomaly = this.insertAnomalyRow({
      condition_id: market.condition_id,
      question: market.question,
      slug: market.event_slug || market.slug,
      market_slug: market.slug,
      side,
      outcome_label: outcomeLabel,
      yes_vol: metrics.yes_vol,
      no_vol: metrics.no_vol,
      total_vol: metrics.total_vol,
      imbalance: metrics.imbalance,
      rolling_avg: metrics.rolling_avg,
      multiplier: metrics.multiplier,
      warmup_triggered: warmupTriggered,
      yes_price: yesPrice,
      trade_count: metrics.trade_count,
      is_simulated: isSimulated,
      detected_at: now,
      expires_at: now + settings.ttl_seconds,
    });

    const alertId = this.insertAlertHistory(
      1,
      anomaly.id,
      `${side} SPIKE on ${market.question.slice(0, 80)}`,
      `$${Math.round(anomaly.total_vol).toLocaleString('en-US')} 5m volume (${(anomaly.imbalance * 100).toFixed(1)}% ${side})`,
      'pending',
    );
    this.broadcast('anomaly_created', anomaly);

    this.ctx.waitUntil(
      sendStage1Alert(anomaly, settings)
        .then(({ status }) => {
          this.updateAlertStatus(alertId, status);
          if (status === 'sent' || status === 'partial') {
            this.sql.exec('UPDATE anomalies SET alert_sent = 1 WHERE id = ?', anomaly.id);
          }
        })
        .catch(() => {
          this.updateAlertStatus(alertId, 'failed');
        }),
    );

    return anomaly;
  }

  private async runPolymarketScan(): Promise<void> {
    if (this.isScanning) return;
    this.isScanning = true;
    const started = Date.now();
    try {
      const settings = this.getSettings();
      const now = this.nowSec;

      // 1 subrequest: Gamma API top 40 active markets
      const markets = await this.fetchActiveMarketsFromGamma(TRACKED_MARKETS_LIMIT, now);

      // 40 individual Data API v2 calls in waves of 5 (41 total subrequests, zero cross-market starvation)
      const tradesByCid = new Map<string, TradeRecord[]>();
      let tradeErrors = 0;

      for (let w = 0; w < markets.length; w += 5) {
        const wave = markets.slice(w, w + 5);
        const results = await Promise.allSettled(wave.map((m) => this.fetchMarketTrades(m.condition_id, 100)));
        for (let i = 0; i < results.length; i++) {
          const res = results[i];
          if (res.status === 'fulfilled') {
            tradesByCid.set(wave[i].condition_id, res.value);
          } else {
            tradeErrors += 1;
          }
        }
      }

      const bucketsMap = this.getCache<Record<string, Record<string, number>>>('buckets', {});
      const activeCids = new Set(markets.map((m) => m.condition_id));
      for (const key of Object.keys(bucketsMap)) {
        if (!activeCids.has(key)) delete bucketsMap[key];
      }

      for (const market of markets) {
        const cid = market.condition_id;
        const trades = tradesByCid.get(cid) ?? [];
        const metrics = computeWindowMetrics(trades, now, bucketsMap[cid]);
        bucketsMap[cid] = metrics.buckets;

        const { triggered, warmupTriggered } = evaluateStage1Trigger(metrics, settings);
        if (!triggered) continue;
        if (this.hasActiveAnomaly(cid, now)) continue;

        await this.recordAnomaly(market, metrics, settings, warmupTriggered, false);
      }

      this.setCache('markets', markets);
      this.setCache('buckets', bucketsMap);
      this.telemetry.last_poll_at = this.nowSec;
      this.telemetry.last_poll_duration_ms = Date.now() - started;
      this.telemetry.polymarket_error =
        markets.length > 0 && tradeErrors === markets.length
          ? `All ${tradeErrors} Data API v2 trade requests failed`
          : null;
      this.saveTelemetry();
    } catch (err) {
      this.telemetry.last_poll_duration_ms = Date.now() - started;
      this.telemetry.polymarket_error = err instanceof Error ? err.message : String(err);
      this.saveTelemetry();
    } finally {
      this.isScanning = false;
    }
  }

  private async runBacktest(body: BacktestRequest): Promise<{ ok: true; data: BacktestResponse } | { ok: false; status: number; error: string }> {
    const started = Date.now();
    const now = this.nowSec;
    const lookbackHours = body.lookback_hours !== undefined ? Number(body.lookback_hours) : 24;
    const marketsLimit = body.markets_limit !== undefined ? Number(body.markets_limit) : 15;

    if (!Number.isFinite(lookbackHours) || lookbackHours < 1 || lookbackHours > 72) {
      return { ok: false, status: 422, error: 'lookback_hours must be between 1 and 72' };
    }
    if (!Number.isFinite(marketsLimit) || marketsLimit < 5 || marketsLimit > 25) {
      return { ok: false, status: 422, error: 'markets_limit must be between 5 and 25' };
    }

    const merged = validateSettingsUpdate(this.getSettings(), {
      min_usd_spike: body.min_usd_spike,
      volume_multiplier: body.volume_multiplier,
      imbalance_threshold: body.imbalance_threshold,
      ttl_seconds: body.ttl_seconds,
    });
    if (!merged.ok) {
      return { ok: false, status: 422, error: merged.error };
    }
    const testSettings = merged.settings;
    const limitInt = Math.round(marketsLimit);
    const lookbackInt = Math.round(lookbackHours);

    const markets = await this.fetchActiveMarketsFromGamma(limitInt, now);

    const allHits: BacktestHit[] = [];
    const allWindows: BacktestTopWindow[] = [];
    let tradesAnalyzed = 0;

    for (let w = 0; w < markets.length; w += 5) {
      const wave = markets.slice(w, w + 5);
      const results = await Promise.allSettled(wave.map((m) => this.fetchMarketTrades(m.condition_id, 300)));
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        if (res.status !== 'fulfilled') continue;
        const replay = runMarketBacktest(wave[i], res.value, now, lookbackInt, testSettings);
        tradesAnalyzed += replay.uniqueTrades;
        allHits.push(...replay.hits);
        allWindows.push(...replay.windows);
      }
    }

    allHits.sort((a, b) => b.bucket_ts - a.bucket_ts || b.total_vol - a.total_vol);
    allWindows.sort((a, b) => b.total_vol - a.total_vol);

    const yesHits = allHits.filter((h) => h.side === 'YES').length;
    const noHits = allHits.filter((h) => h.side === 'NO').length;
    const uniqueMarketsHit = new Set(allHits.map((h) => h.condition_id)).size;
    const largestHitUsd = allHits.reduce((max, h) => Math.max(max, h.total_vol), 0);
    const avgHitUsd =
      allHits.length > 0 ? round2(allHits.reduce((sum, h) => sum + h.total_vol, 0) / allHits.length) : 0;

    return {
      ok: true,
      data: {
        lookback_hours: lookbackInt,
        markets_scanned: markets.length,
        trades_analyzed: tradesAnalyzed,
        duration_ms: Date.now() - started,
        thresholds: {
          min_usd_spike: testSettings.min_usd_spike,
          volume_multiplier: testSettings.volume_multiplier,
          imbalance_threshold: testSettings.imbalance_threshold,
          ttl_seconds: testSettings.ttl_seconds,
        },
        summary: {
          total_hits: allHits.length,
          yes_hits: yesHits,
          no_hits: noHits,
          unique_markets_hit: uniqueMarketsHit,
          largest_hit_usd: round2(largestHitUsd),
          avg_hit_usd: avgHitUsd,
        },
        hits: allHits,
        top_windows: allWindows.slice(0, 6),
        generated_at: this.nowSec,
      },
    };
  }

  private processSocialPost(post: SocialPostInput, isSimulated: boolean): PostResponse | null {
    if (this.postExists(post.external_id)) return null;

    const now = this.nowSec;
    const settings = this.getSettings();
    const activeAnomalies = this.getActiveAnomalies(now);

    const correlations: Array<{
      anomaly_id: string;
      confidence: ConfidenceLevel;
      matched_keywords: string[];
    }> = [];

    for (const anom of activeAnomalies) {
      const matched = computeKeywordOverlap(post.content, anom.question);
      correlations.push({
        anomaly_id: anom.id,
        confidence: matched.length > 0 ? 'HIGH' : 'MEDIUM',
        matched_keywords: matched,
      });
    }

    const postId = `post_${randomHex(6)}`;
    const isCorrelated = correlations.length > 0;
    const topConfidence: ConfidenceLevel | null = isCorrelated
      ? correlations.some((c) => c.confidence === 'HIGH')
        ? 'HIGH'
        : 'MEDIUM'
      : null;

    const seenKw = new Set<string>();
    const allKw: string[] = [];
    for (const corr of correlations) {
      for (const kw of corr.matched_keywords) {
        if (!seenKw.has(kw)) {
          seenKw.add(kw);
          allKw.push(kw);
        }
      }
    }

    this.sql.exec(
      `INSERT INTO posts (
        id, external_id, author, content, url, source, published_at, received_at,
        is_correlated, confidence, matched_keywords, is_simulated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      postId,
      post.external_id,
      post.author,
      post.content,
      post.url,
      post.source,
      post.published_at,
      now,
      isCorrelated ? 1 : 0,
      topConfidence,
      JSON.stringify(allKw),
      isSimulated ? 1 : 0,
    );

    for (const corr of correlations) {
      this.sql.exec(
        `INSERT OR IGNORE INTO correlations (id, post_id, anomaly_id, confidence, matched_keywords, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        `corr_${randomHex(6)}`,
        postId,
        corr.anomaly_id,
        corr.confidence,
        JSON.stringify(corr.matched_keywords),
        now,
      );
    }

    const postRow = this.sql.exec('SELECT * FROM posts WHERE id = ? LIMIT 1', postId).toArray()[0];
    const corrMap = this.loadCorrelationsForPosts([postId]);
    const saved = this.formatPostRow(postRow, corrMap.get(postId) ?? []);

    if (saved.is_correlated) {
      const conf = saved.confidence ?? 'MEDIUM';
      const alertId = this.insertAlertHistory(
        2,
        saved.id,
        `Stage 2 Correlated Alert (${conf})`,
        `${post.author} correlated with ${saved.correlated_anomalies.length} active spike(s)`,
        'pending',
      );
      this.ctx.waitUntil(
        sendStage2Alert(saved, settings)
          .then(({ status }) => this.updateAlertStatus(alertId, status))
          .catch(() => this.updateAlertStatus(alertId, 'failed')),
      );
    }

    this.broadcast('post_received', saved);
    return saved;
  }

  private async runTruthPoll(): Promise<void> {
    const settings = this.getSettings();
    const feedUrl = settings.truth_feed_url.trim();
    this.telemetry.truth_last_check_at = this.nowSec;

    if (!feedUrl) {
      this.telemetry.truth_last_error = null;
      this.saveTelemetry();
      return;
    }

    try {
      const resp = await fetch(feedUrl, {
        headers: { 'User-Agent': 'PolyPulse/1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        throw new Error(`Feed HTTP ${resp.status}`);
      }
      const rawText = await resp.text();
      const posts = parseFeedPayload(rawText, resp.headers.get('content-type') ?? '');
      for (const post of posts.slice(0, 25).reverse()) {
        this.processSocialPost(post, false);
      }
      this.telemetry.truth_last_error = null;
      this.saveTelemetry();
    } catch (err) {
      this.telemetry.truth_last_error = err instanceof Error ? err.message : String(err);
      this.saveTelemetry();
    }
  }

  private async simulateAnomaly(body: {
    side?: AnomalySide;
    total_vol?: number;
    question?: string;
  }): Promise<AnomalyResponse> {
    const settings = this.getSettings();
    const chosenSide: AnomalySide =
      body.side === 'YES' || body.side === 'NO' ? body.side : Math.random() < 0.5 ? 'YES' : 'NO';

    let market: Pick<MarketRecord, 'condition_id' | 'question' | 'slug' | 'event_slug' | 'outcomes' | 'outcome_prices'>;
    const markets = this.getMarkets(50);
    const now = this.nowSec;

    if (body.question && body.question.trim()) {
      market = {
        condition_id: `0xsim${Date.now().toString(16)}`,
        question: body.question.trim(),
        slug: 'simulated-event',
        event_slug: 'simulated-event',
        outcomes: ['Yes', 'No'],
        outcome_prices: [0.62, 0.38],
      };
    } else if (markets.length > 0) {
      const yesNo = markets.filter((m) => m.outcomes.some((o) => o.toLowerCase() === 'yes'));
      const pool = yesNo.length > 0 ? yesNo : markets;
      const inactive = pool.filter((m) => !this.hasActiveAnomaly(m.condition_id, now));
      const candidates = (inactive.length > 0 ? inactive : pool).slice(0, 12);
      const selected = candidates[Math.floor(Math.random() * candidates.length)];
      market = { ...selected };
      if (this.hasActiveAnomaly(market.condition_id, now)) {
        market.condition_id = `${market.condition_id.slice(0, 50)}_sim_${Math.floor(1000 + Math.random() * 9000)}`;
      }
    } else {
      market = {
        condition_id: `0xsim${Date.now().toString(16)}`,
        question: 'Will new US tariffs on China take effect before March 2027?',
        slug: 'simulated-tariffs-market',
        event_slug: 'simulated-tariffs-market',
        outcomes: ['Yes', 'No'],
        outcome_prices: [0.58, 0.42],
      };
    }

    const targetVol =
      body.total_vol && Number.isFinite(Number(body.total_vol)) && Number(body.total_vol) >= 1000
        ? Number(body.total_vol)
        : round2(Math.max(settings.min_usd_spike * 3.5, 32000 + Math.random() * 62000));
    const imbalanceMin = Math.max(0.81, settings.imbalance_threshold + 0.04);
    const imbalance = round4(Math.min(0.96, imbalanceMin + Math.random() * Math.max(0.01, 0.96 - imbalanceMin)));
    const domShare = (1 + imbalance) / 2;
    const yesVol = chosenSide === 'YES' ? round2(targetVol * domShare) : round2(targetVol - targetVol * domShare);
    const noVol = round2(targetVol - yesVol);
    const multiplier = round2(Math.max(4.5, settings.volume_multiplier + 1) + Math.random() * 4.5);
    const rollingAvg = round2((yesVol + noVol) / multiplier);

    return this.recordAnomaly(
      market,
      {
        yes_vol: yesVol,
        no_vol: noVol,
        total_vol: round2(yesVol + noVol),
        trade_count: Math.floor(14 + Math.random() * 48),
        imbalance: round4(Math.abs(yesVol - noVol) / (yesVol + noVol)),
        rolling_avg: rollingAvg,
        multiplier,
        side: chosenSide,
      },
      settings,
      false,
      true,
      chosenSide,
    );
  }

  private simulatePost(body: { content?: string; author?: string; match_active?: boolean }): PostResponse {
    const active = this.getActiveAnomalies(this.nowSec);
    const matchActive = body.match_active !== undefined ? Boolean(body.match_active) : true;
    let handle = (body.author ?? '@realDonaldTrump').trim() || '@realDonaldTrump';
    if (!handle.startsWith('@')) handle = `@${handle}`;

    let content: string;
    if (body.content && body.content.trim()) {
      content = body.content.trim();
    } else if (matchActive && active.length > 0) {
      const kws = extractKeywords(active[0].question).slice(0, 3);
      const phrase =
        kws.map((k) => (SHORT_KEEP_TOKENS.has(k) ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1))).join(' ') ||
        'this issue';
      const templates = [
        `BREAKING: Major developments unfolding on ${phrase} right now! Big announcement coming from the White House very shortly. STAY TUNED!`,
        `Just spoke with key officials about ${phrase}. We are taking decisive action — nobody has ever seen anything like it!`,
        `People are asking about ${phrase}. The decision is practically made and it is going to be HUGE for America!`,
      ];
      content = templates[Math.floor(Math.random() * templates.length)];
    } else {
      content = SIMULATOR_GENERIC_POSTS[Math.floor(Math.random() * SIMULATOR_GENERIC_POSTS.length)];
    }

    const postInput: SocialPostInput = {
      external_id: `sim_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`,
      author: handle,
      content,
      url: `https://truthsocial.com/${handle.slice(1)}/posts/11${Math.floor(Math.random() * 1e16)}`,
      published_at: this.nowSec,
      source: 'simulator',
    };

    const saved = this.processSocialPost(postInput, true);
    if (!saved) throw new Error('Failed to persist simulated post');
    return saved;
  }

  async alarm(): Promise<void> {
    const settings = this.getSettings();
    const now = this.nowSec;
    const pollDue =
      this.telemetry.last_poll_at === null || now - this.telemetry.last_poll_at >= settings.poll_interval_sec - 1;
    const truthDue =
      settings.truth_feed_url.trim().length > 0 &&
      (this.telemetry.truth_last_check_at === null ||
        now - this.telemetry.truth_last_check_at >= settings.truth_poll_interval_sec - 1);

    if (pollDue) {
      await this.runPolymarketScan();
    }
    if (truthDue) {
      await this.runTruthPoll();
    }

    this.broadcast('scanner_status', this.buildStatus());

    const nextSec = Math.max(
      5,
      Math.min(
        settings.poll_interval_sec,
        settings.truth_feed_url.trim() ? settings.truth_poll_interval_sec : settings.poll_interval_sec,
      ),
    );
    await this.ctx.storage.setAlarm(Date.now() + nextSec * 1000);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    if (text.trim().toLowerCase() === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', data: { ok: true }, ts: this.nowSec }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore close errors on already-closing sockets
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // ignore
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === '/_internal/tick' && method === 'POST') {
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null || existing < Date.now() - 60_000 || this.telemetry.last_poll_at === null) {
        await this.ensureAlarmScheduled(100);
      }
      return jsonResponse({ ok: true });
    }

    if (path === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse({ detail: 'Expected Upgrade: websocket' }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: 'scanner_status', data: this.buildStatus(), ts: this.nowSec }));
      this.ctx.waitUntil(this.ensureAlarmScheduled(this.telemetry.last_poll_at === null ? 150 : undefined));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === '/api/status' && method === 'GET') {
      if (this.telemetry.last_poll_at === null && !this.isScanning) {
        await this.runPolymarketScan();
      }
      await this.ensureAlarmScheduled();
      return jsonResponse(this.buildStatus());
    }

    if (path === '/api/markets' && method === 'GET') {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? '50') || 50));
      if (this.telemetry.last_poll_at === null && !this.isScanning) {
        await this.runPolymarketScan();
      }
      return jsonResponse(this.getMarkets(limit));
    }

    if (path === '/api/anomalies' && method === 'GET') {
      const activeOnly = url.searchParams.get('active_only') === 'true';
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '100') || 100));
      return jsonResponse(this.listAnomalies(activeOnly, limit));
    }

    if (path === '/api/posts' && method === 'GET') {
      const correlatedOnly = url.searchParams.get('correlated_only') === 'true';
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '100') || 100));
      return jsonResponse(this.listPosts(correlatedOnly, limit));
    }

    if (path === '/api/settings' && method === 'GET') {
      return jsonResponse(this.getSettings());
    }

    if (path === '/api/settings' && method === 'POST') {
      let body: Record<string, unknown> = {};
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonResponse({ detail: 'Invalid JSON body' }, 400);
      }
      const res = validateSettingsUpdate(this.getSettings(), body);
      if (!res.ok) {
        return jsonResponse({ detail: res.error }, 422);
      }
      this.saveSettings(res.settings);
      await this.ensureAlarmScheduled(500);
      this.broadcast('scanner_status', this.buildStatus());
      this.broadcast('settings_updated', res.settings);
      return jsonResponse(res.settings);
    }

    if (path === '/api/settings/test-webhook' && method === 'POST') {
      let body: Record<string, unknown> = {};
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const merged = validateSettingsUpdate(this.getSettings(), body);
      if (!merged.ok) {
        return jsonResponse({ detail: merged.error }, 422);
      }
      const result = await sendTestWebhook(merged.settings);
      return jsonResponse(result);
    }

    if (path === '/api/backtest' && method === 'POST') {
      let body: BacktestRequest = {};
      try {
        body = (await request.json()) as BacktestRequest;
      } catch {
        body = {};
      }
      try {
        const res = await this.runBacktest(body);
        if (!res.ok) {
          return jsonResponse({ detail: res.error }, res.status);
        }
        return jsonResponse(res.data);
      } catch (err) {
        return jsonResponse({ detail: err instanceof Error ? err.message : 'Backtest failed' }, 502);
      }
    }

    if (path === '/api/simulate/anomaly' && method === 'POST') {
      let body: { side?: AnomalySide; total_vol?: number; question?: string } = {};
      try {
        body = (await request.json()) as typeof body;
      } catch {
        body = {};
      }
      const anomaly = await this.simulateAnomaly(body);
      this.broadcast('scanner_status', this.buildStatus());
      return jsonResponse(anomaly);
    }

    if (path === '/api/simulate/post' && method === 'POST') {
      let body: { content?: string; author?: string; match_active?: boolean } = {};
      try {
        body = (await request.json()) as typeof body;
      } catch {
        body = {};
      }
      const post = this.simulatePost(body);
      this.broadcast('scanner_status', this.buildStatus());
      return jsonResponse(post);
    }

    return jsonResponse({ detail: 'Not found' }, 404);
  }
}
