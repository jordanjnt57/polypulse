import type {
  AnomalySide,
  BacktestHit,
  BacktestTopWindow,
  MarketRecord,
  Settings,
  SocialPostInput,
  TradeRecord,
  WindowMetrics,
} from './types';

export const GAMMA_MARKETS_URL = 'https://gamma-api.polymarket.com/markets';
export const DATA_API_TRADES_URL = 'https://data-api.polymarket.com/v2/trades';
export const POLYMARKET_EVENT_BASE_URL = 'https://polymarket.com/event';
export const TRACKED_MARKETS_LIMIT = 40;
export const BUCKET_SECONDS = 300;
export const MAX_HISTORY_BUCKETS = 24;

export const DEFAULT_SETTINGS: Settings = {
  min_usd_spike: 10000,
  volume_multiplier: 4.0,
  imbalance_threshold: 0.75,
  ttl_seconds: 7200,
  poll_interval_sec: 30,
  truth_poll_interval_sec: 15,
  webhook_url: '',
  telegram_bot_token: '',
  telegram_chat_id: '',
  truth_feed_url: '',
};

export const SHORT_KEEP_TOKENS = new Set([
  'us', 'uk', 'eu', 'un', 'ai', 'fed', 'gdp', 'cpi', 'gop', 'sec',
  'btc', 'eth', 'sol', 'xrp', 'oil', 'war', 'tax', 'fda', 'doj', 'fbi', 'irs', 'usa',
]);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'would',
  'could', 'should', 'what', 'when', 'where', 'which', 'who', 'how', 'into',
  'over', 'under', 'more', 'less', 'than', 'then', 'also', 'just', 'very',
  'been', 'being', 'were', 'are', 'was', 'has', 'had', 'not', 'but', 'all',
  'any', 'our', 'your', 'their', 'they', 'them', 'his', 'her', 'its', 'out',
  'about', 'after', 'before', 'during', 'between', 'through', 'again', 'next',
  'last', 'first', 'win', 'does', 'did', 'make', 'made', 'take', 'gets', 'get',
  'year', 'month', 'week', 'day', 'today', 'now', 'market', 'yes', 'new', 'end',
  '2025', '2026', '2027', '2028', '2029', '2030', 'january', 'february', 'march',
  'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
  'bps', 'above', 'below', 'hit', 'reach', 'price', 'percent',
]);

export const SIMULATOR_GENERIC_POSTS = [
  'Great crowds tonight across the country — energy has NEVER been higher! Big week ahead for American jobs and manufacturing.',
  'Just wrapped up a tremendous meeting with top business leaders. Announcements coming VERY soon!',
  'The mainstream media refuses to report the real numbers. We are moving faster than anyone thought possible!',
  'Thank you to all the patriots standing strong. America is coming back bigger, stronger, and wealthier than ever!',
];

function parseJsonList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function parseGammaMarket(raw: Record<string, unknown>, nowSec: number): MarketRecord | null {
  const conditionId = String(raw.conditionId ?? raw.condition_id ?? '').trim();
  const question = String(raw.question ?? '').trim();
  const slug = String(raw.slug ?? '').trim();
  if (!conditionId || !question || !slug) return null;

  let eventSlug = slug;
  const events = raw.events;
  if (Array.isArray(events) && events.length > 0 && events[0] && typeof events[0] === 'object') {
    const first = events[0] as Record<string, unknown>;
    const candidate = String(first.slug ?? '').trim();
    if (candidate) eventSlug = candidate;
  }

  const outcomesRaw = parseJsonList(raw.outcomes);
  const outcomes = outcomesRaw.length > 0 ? outcomesRaw.map((o) => String(o)) : ['Yes', 'No'];

  const pricesRaw = parseJsonList(raw.outcomePrices);
  const outcomePrices = pricesRaw.map((p) => {
    const num = Number(p);
    return Number.isFinite(num) ? num : 0;
  });

  const volRaw = Number(raw.volume24hr ?? raw.volume24Hr ?? 0);
  const volume24hr = Number.isFinite(volRaw) ? Math.round(volRaw * 100) / 100 : 0;

  return {
    condition_id: conditionId,
    question,
    slug,
    event_slug: eventSlug,
    outcomes,
    outcome_prices: outcomePrices,
    volume_24hr: volume24hr,
    updated_at: nowSec,
    polymarket_url: `${POLYMARKET_EVENT_BASE_URL}/${eventSlug}`,
  };
}

export function classifyTradeDirection(trade: TradeRecord): AnomalySide {
  const outcome = String(trade.outcome ?? '').trim().toLowerCase();
  const rawIdx = Number(trade.outcome_index ?? 0);
  const idx = Number.isFinite(rawIdx) ? rawIdx : 0;

  const isYesToken = outcome === 'yes' || (outcome !== 'no' && idx === 0);
  const isBuy = String(trade.side ?? 'BUY').trim().toUpperCase() === 'BUY';

  if ((isYesToken && isBuy) || (!isYesToken && !isBuy)) {
    return 'YES';
  }
  return 'NO';
}

export function computeWindowMetrics(
  trades: TradeRecord[],
  nowSec: number,
  existingBuckets?: Record<string, number>,
): WindowMetrics {
  const buckets: Record<string, number> = existingBuckets ? { ...existingBuckets } : {};
  const currentBucket = Math.floor(nowSec / BUCKET_SECONDS);
  const cutoffRecent = nowSec - BUCKET_SECONDS;
  const minBucket = currentBucket - MAX_HISTORY_BUCKETS;

  const seen = new Set<string>();
  let yesVol = 0;
  let noVol = 0;
  let tradeCount = 0;
  const histFromTrades = new Map<number, number>();

  for (const t of trades) {
    const size = Number(t.size ?? 0);
    const price = Number(t.price ?? 0);
    const ts = Number(t.timestamp ?? 0);
    if (!Number.isFinite(size) || !Number.isFinite(price) || !Number.isFinite(ts)) continue;
    if (size <= 0 || price <= 0 || ts <= 0) continue;

    const key = `${t.transaction_hash ?? ''}|${t.token_id ?? ''}|${ts}|${size.toFixed(6)}|${price.toFixed(6)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const usd = size * price;
    if (ts >= cutoffRecent) {
      if (classifyTradeDirection(t) === 'YES') {
        yesVol += usd;
      } else {
        noVol += usd;
      }
      tradeCount += 1;
    } else {
      const bId = Math.floor(ts / BUCKET_SECONDS);
      if (bId >= minBucket && bId < currentBucket) {
        histFromTrades.set(bId, (histFromTrades.get(bId) ?? 0) + usd);
      }
    }
  }

  for (const [bId, vol] of histFromTrades.entries()) {
    const k = String(bId);
    if (vol > (buckets[k] ?? 0)) {
      buckets[k] = Math.round(vol * 100) / 100;
    }
  }

  const totalVol = yesVol + noVol;
  const curKey = String(currentBucket);
  if (totalVol > (buckets[curKey] ?? 0)) {
    buckets[curKey] = Math.round(totalVol * 100) / 100;
  }

  // Prune stale buckets older than MAX_HISTORY_BUCKETS
  for (const k of Object.keys(buckets)) {
    const bId = Number(k);
    if (!Number.isFinite(bId) || bId < minBucket) {
      delete buckets[k];
    }
  }

  const histVals: number[] = [];
  for (const [k, vol] of Object.entries(buckets)) {
    const bId = Number(k);
    if (Number.isFinite(bId) && bId < currentBucket && vol > 0) {
      histVals.push(vol);
    }
  }

  const rollingAvg = histVals.length > 0 ? histVals.reduce((a, b) => a + b, 0) / histVals.length : 0;
  const isWarmedUp = histVals.length >= 3 && rollingAvg > 0;
  const imbalance = totalVol > 0 ? Math.abs(yesVol - noVol) / totalVol : 0;
  const multiplier = rollingAvg > 0 ? totalVol / rollingAvg : 0;
  const side: AnomalySide = yesVol >= noVol ? 'YES' : 'NO';

  return {
    yes_vol: yesVol,
    no_vol: noVol,
    total_vol: totalVol,
    trade_count: tradeCount,
    imbalance,
    rolling_avg: rollingAvg,
    multiplier,
    is_warmed_up: isWarmedUp,
    side,
    buckets,
    history_bucket_count: histVals.length,
  };
}

export function evaluateStage1Trigger(
  metrics: WindowMetrics,
  settings: Settings,
): { triggered: boolean; warmupTriggered: boolean } {
  if (metrics.total_vol < settings.min_usd_spike) {
    return { triggered: false, warmupTriggered: false };
  }
  if (metrics.imbalance < settings.imbalance_threshold) {
    return { triggered: false, warmupTriggered: false };
  }
  if (metrics.is_warmed_up) {
    if (metrics.total_vol >= metrics.rolling_avg * settings.volume_multiplier) {
      return { triggered: true, warmupTriggered: false };
    }
    return { triggered: false, warmupTriggered: false };
  }
  if (metrics.total_vol >= 3.0 * settings.min_usd_spike) {
    return { triggered: true, warmupTriggered: true };
  }
  return { triggered: false, warmupTriggered: false };
}

export function extractKeywords(text: string): string[] {
  const matches = (text || '').match(/[a-zA-Z0-9]+/g) ?? [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const tok = raw.toLowerCase();
    if (STOPWORDS.has(tok) || seen.has(tok)) continue;
    if (tok.length >= 4 || SHORT_KEEP_TOKENS.has(tok)) {
      seen.add(tok);
      result.push(tok);
    }
  }
  return result;
}

export function computeKeywordOverlap(postText: string, marketQuestion: string): string[] {
  const postKw = extractKeywords(postText);
  const qKw = extractKeywords(marketQuestion);
  if (postKw.length === 0 || qKw.length === 0) return [];

  const postSet = new Set(postKw);
  const matches: string[] = [];
  const seen = new Set<string>();

  for (const qWord of qKw) {
    if (postSet.has(qWord) && !seen.has(qWord)) {
      seen.add(qWord);
      matches.push(qWord);
      continue;
    }
    if (qWord.length >= 5) {
      const qStem = qWord.slice(0, 5);
      for (const pWord of postKw) {
        if (pWord.length >= 5 && pWord.slice(0, 5) === qStem && !seen.has(qWord)) {
          seen.add(qWord);
          matches.push(qWord);
          break;
        }
      }
    }
  }
  return matches;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

export function stripHtml(raw: string): string {
  const decoded = decodeHtmlEntities(raw || '');
  const noTags = decoded.replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(noTags).replace(/\s+/g, ' ').trim();
}

function parseTimestampSec(value: unknown): number {
  const nowSec = Date.now() / 1000;
  if (value === null || value === undefined) return nowSec;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 10_000_000_000 ? value / 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return nowSec;
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    return num > 10_000_000_000 ? num / 1000 : num;
  }
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) {
    return parsed / 1000;
  }
  return nowSec;
}

function extractXmlTag(block: string, ...tagNames: string[]): string {
  for (const tag of tagNames) {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'i');
    const m = block.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

function parseXmlFeed(xmlText: string): SocialPostInput[] {
  const posts: SocialPostInput[] = [];
  const isAtom = /<(?:\w+:)?feed[\s>]/i.test(xmlText);

  if (isAtom) {
    const feedTitle = stripHtml(extractXmlTag(xmlText.split(/<(?:\w+:)?entry[\s>]/i)[0] ?? '', 'title')) || '@realDonaldTrump';
    const author = feedTitle.startsWith('@') ? feedTitle : `@${feedTitle}`;
    const entryMatches = xmlText.match(/<(?:\w+:)?entry[\s>][\s\S]*?<\/(?:\w+:)?entry>/gi) ?? [];
    for (const entry of entryMatches) {
      const content = stripHtml(extractXmlTag(entry, 'content', 'summary', 'title'));
      if (!content) continue;
      const hrefMatch = entry.match(/<(?:\w+:)?link[^>]*\bhref=["']([^"']+)["']/i);
      const link = hrefMatch?.[1] || stripHtml(extractXmlTag(entry, 'link')) || null;
      const extId = stripHtml(extractXmlTag(entry, 'id')) || link || content.slice(0, 64);
      const pub = stripHtml(extractXmlTag(entry, 'published', 'updated'));
      posts.push({
        external_id: extId,
        author,
        content,
        url: link,
        published_at: parseTimestampSec(pub),
        source: 'feed',
      });
    }
    return posts;
  }

  const itemMatches = xmlText.match(/<(?:\w+:)?item[\s>][\s\S]*?<\/(?:\w+:)?item>/gi) ?? [];
  for (const item of itemMatches) {
    const content = stripHtml(extractXmlTag(item, 'description', 'encoded', 'title'));
    if (!content) continue;
    const link = stripHtml(extractXmlTag(item, 'link')) || null;
    const extId = stripHtml(extractXmlTag(item, 'guid')) || link || content.slice(0, 64);
    const pub = stripHtml(extractXmlTag(item, 'pubDate', 'date'));
    const rawAuthor = stripHtml(extractXmlTag(item, 'author', 'creator')) || '@realDonaldTrump';
    const author = rawAuthor.startsWith('@') ? rawAuthor : `@${rawAuthor}`;
    posts.push({
      external_id: extId,
      author,
      content,
      url: link,
      published_at: parseTimestampSec(pub),
      source: 'feed',
    });
  }
  return posts;
}

export function parseFeedPayload(rawText: string, contentType = ''): SocialPostInput[] {
  const stripped = (rawText || '').trim();
  if (!stripped) return [];

  const ct = contentType.toLowerCase();
  if (stripped.startsWith('<') || ct.includes('xml') || ct.includes('rss')) {
    return parseXmlFeed(stripped);
  }

  const data: unknown = JSON.parse(stripped);
  let items: unknown[] = [];
  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const listKey = ['items', 'data', 'posts', 'statuses', 'results'].find((k) => Array.isArray(obj[k]));
    items = listKey ? (obj[listKey] as unknown[]) : [obj];
  } else {
    return [];
  }

  const posts: SocialPostInput[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawContent = rec.content ?? rec.text ?? rec.body ?? rec.title ?? '';
    const content = stripHtml(String(rawContent));
    if (!content) continue;

    const account = rec.account && typeof rec.account === 'object' ? (rec.account as Record<string, unknown>) : {};
    const authorRaw = String(
      account.acct ?? account.username ?? rec.author ?? rec.username ?? rec.handle ?? '@realDonaldTrump',
    ).trim();
    const author = authorRaw.startsWith('@') ? authorRaw : `@${authorRaw}`;

    const urlRaw = rec.url ?? rec.link ?? rec.uri;
    const url = urlRaw ? String(urlRaw).trim() : null;
    const extRaw = rec.id ?? rec.guid ?? url ?? `${author}:${content.slice(0, 64)}`;
    const pubRaw = rec.created_at ?? rec.createdAt ?? rec.published_at ?? rec.timestamp ?? rec.pubDate;

    posts.push({
      external_id: String(extRaw),
      author,
      content,
      url,
      published_at: parseTimestampSec(pubRaw),
      source: 'feed',
    });
  }
  return posts;
}

function isValidOptionalHttpUrl(value: string): boolean {
  const cleaned = value.trim();
  return !cleaned || cleaned.startsWith('http://') || cleaned.startsWith('https://');
}

export function validateSettingsUpdate(
  current: Settings,
  patch: Partial<Record<keyof Settings, unknown>>,
): { ok: true; settings: Settings } | { ok: false; error: string } {
  const next: Settings = { ...current };

  const numField = (
    key: 'min_usd_spike' | 'volume_multiplier' | 'imbalance_threshold' | 'ttl_seconds' | 'poll_interval_sec' | 'truth_poll_interval_sec',
    min: number,
    max: number,
    integer = false,
  ): string | null => {
    if (!(key in patch) || patch[key] === undefined || patch[key] === null) return null;
    const n = Number(patch[key]);
    if (!Number.isFinite(n)) return `${key} must be a valid number`;
    if (n < min || n > max) return `${key} must be between ${min} and ${max}`;
    next[key] = integer ? Math.round(n) : n;
    return null;
  };

  const err =
    numField('min_usd_spike', 100, 100_000_000) ??
    numField('volume_multiplier', 1.0, 100.0) ??
    numField('imbalance_threshold', 0.5, 1.0) ??
    numField('ttl_seconds', 60, 86400, true) ??
    numField('poll_interval_sec', 5, 3600, true) ??
    numField('truth_poll_interval_sec', 5, 3600, true);
  if (err) return { ok: false, error: err };

  for (const key of ['webhook_url', 'truth_feed_url'] as const) {
    if (key in patch && patch[key] !== undefined && patch[key] !== null) {
      const val = String(patch[key]).trim();
      if (!isValidOptionalHttpUrl(val)) {
        return { ok: false, error: `${key} must start with http:// or https://` };
      }
      next[key] = val;
    }
  }

  for (const key of ['telegram_bot_token', 'telegram_chat_id'] as const) {
    if (key in patch && patch[key] !== undefined && patch[key] !== null) {
      next[key] = String(patch[key]).trim();
    }
  }

  return { ok: true, settings: next };
}

export function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

export function runMarketBacktest(
  market: MarketRecord,
  trades: TradeRecord[],
  nowSec: number,
  lookbackHours: number,
  settings: Settings,
): { hits: BacktestHit[]; windows: BacktestTopWindow[]; uniqueTrades: number } {
  const startSec = nowSec - lookbackHours * 3600;
  const prefixStartSec = startSec - MAX_HISTORY_BUCKETS * BUCKET_SECONDS;

  const seen = new Set<string>();
  const buckets = new Map<number, { yesVol: number; noVol: number; count: number }>();

  for (const t of trades) {
    const size = Number(t.size ?? 0);
    const price = Number(t.price ?? 0);
    const ts = Number(t.timestamp ?? 0);
    if (!Number.isFinite(size) || !Number.isFinite(price) || !Number.isFinite(ts)) continue;
    if (size <= 0 || price <= 0 || ts < prefixStartSec || ts > nowSec) continue;

    const key = `${t.transaction_hash ?? ''}|${t.token_id ?? ''}|${ts}|${size.toFixed(6)}|${price.toFixed(6)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const bId = Math.floor(ts / BUCKET_SECONDS);
    const entry = buckets.get(bId) ?? { yesVol: 0, noVol: 0, count: 0 };
    const usd = size * price;
    if (classifyTradeDirection(t) === 'YES') {
      entry.yesVol += usd;
    } else {
      entry.noVol += usd;
    }
    entry.count += 1;
    buckets.set(bId, entry);
  }

  const sortedBucketIds = Array.from(buckets.keys()).sort((a, b) => a - b);
  const startBucket = Math.floor(startSec / BUCKET_SECONDS);

  const hits: BacktestHit[] = [];
  const windows: BacktestTopWindow[] = [];
  let lastHitTs = -Infinity;

  for (const bId of sortedBucketIds) {
    const bucket = buckets.get(bId)!;
    const totalVol = bucket.yesVol + bucket.noVol;
    if (totalVol <= 0) continue;

    const bucketTs = bId * BUCKET_SECONDS;
    if (bId < startBucket) continue;

    // Collect non-zero volumes from preceding 24 buckets (up to 2h prior)
    const priorVols: number[] = [];
    for (let prev = bId - MAX_HISTORY_BUCKETS; prev < bId; prev++) {
      const p = buckets.get(prev);
      if (p) {
        const pTotal = p.yesVol + p.noVol;
        if (pTotal > 0) priorVols.push(pTotal);
      }
    }

    const rollingAvg =
      priorVols.length > 0 ? priorVols.reduce((acc, v) => acc + v, 0) / priorVols.length : 0;
    const isWarmedUp = priorVols.length >= 3 && rollingAvg > 0;
    const imbalance = Math.abs(bucket.yesVol - bucket.noVol) / totalVol;
    const multiplier = rollingAvg > 0 ? totalVol / rollingAvg : 0;
    const side: AnomalySide = bucket.yesVol >= bucket.noVol ? 'YES' : 'NO';

    const { triggered, warmupTriggered } = evaluateStage1Trigger(
      {
        yes_vol: bucket.yesVol,
        no_vol: bucket.noVol,
        total_vol: totalVol,
        trade_count: bucket.count,
        imbalance,
        rolling_avg: rollingAvg,
        multiplier,
        is_warmed_up: isWarmedUp,
        side,
        buckets: {},
        history_bucket_count: priorVols.length,
      },
      settings,
    );

    const slug = market.event_slug || market.slug;
    const polymarketUrl = `${POLYMARKET_EVENT_BASE_URL}/${slug}`;

    let recordedHit = false;
    if (triggered && bucketTs - lastHitTs >= settings.ttl_seconds) {
      recordedHit = true;
      lastHitTs = bucketTs;
      hits.push({
        id: `bt_${market.condition_id.slice(2, 10)}_${bId}`,
        condition_id: market.condition_id,
        question: market.question,
        slug,
        polymarket_url: polymarketUrl,
        side,
        yes_vol: round2(bucket.yesVol),
        no_vol: round2(bucket.noVol),
        total_vol: round2(totalVol),
        imbalance: round4(imbalance),
        rolling_avg: round2(rollingAvg),
        multiplier: round2(multiplier),
        warmup_triggered: warmupTriggered,
        trade_count: bucket.count,
        bucket_ts: bucketTs,
      });
    }

    windows.push({
      condition_id: market.condition_id,
      question: market.question,
      slug,
      polymarket_url: polymarketUrl,
      side,
      yes_vol: round2(bucket.yesVol),
      no_vol: round2(bucket.noVol),
      total_vol: round2(totalVol),
      imbalance: round4(imbalance),
      rolling_avg: round2(rollingAvg),
      multiplier: round2(multiplier),
      warmup_triggered: warmupTriggered,
      trade_count: bucket.count,
      bucket_ts: bucketTs,
      triggered: recordedHit || triggered,
    });
  }

  return { hits, windows, uniqueTrades: seen.size };
}

