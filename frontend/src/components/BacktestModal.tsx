import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ExternalLink,
  History,
  Loader2,
  Play,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { BacktestResponse, Settings } from '../types';
import { formatRelativeTime, formatUsd } from '../utils/format';

interface BacktestModalProps {
  open: boolean;
  settings: Settings | null;
  onClose: () => void;
  onApplySettings: (updated: Settings) => void;
}

const LOOKBACK_OPTIONS = [6, 12, 24, 48] as const;
const MARKET_COUNT_OPTIONS = [15, 20, 25] as const;

function formatBucketDate(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function BacktestModal({ open, settings, onClose, onApplySettings }: BacktestModalProps) {
  const [lookbackHours, setLookbackHours] = useState<number>(24);
  const [marketsLimit, setMarketsLimit] = useState<number>(15);
  const [minUsd, setMinUsd] = useState<number>(settings?.min_usd_spike ?? 10000);
  const [multiplier, setMultiplier] = useState<number>(settings?.volume_multiplier ?? 4.0);
  const [imbalancePct, setImbalancePct] = useState<number>(
    Math.round((settings?.imbalance_threshold ?? 0.75) * 100),
  );
  const [sortBy, setSortBy] = useState<'newest' | 'largest'>('newest');
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BacktestResponse | null>(null);
  const autoRanRef = useRef(false);

  const runReplay = useCallback(
    async (overrides?: {
      lookbackHours?: number;
      marketsLimit?: number;
      minUsd?: number;
      multiplier?: number;
      imbalancePct?: number;
    }) => {
      const lb = overrides?.lookbackHours ?? lookbackHours;
      const ml = overrides?.marketsLimit ?? marketsLimit;
      const usd = overrides?.minUsd ?? minUsd;
      const mult = overrides?.multiplier ?? multiplier;
      const imb = (overrides?.imbalancePct ?? imbalancePct) / 100;

      if (!Number.isFinite(usd) || usd < 100) {
        setError('Minimum USD spike must be at least $100.');
        return;
      }
      if (!Number.isFinite(mult) || mult < 1 || mult > 100) {
        setError('Volume multiplier must be between 1.0x and 100.0x.');
        return;
      }
      if (!Number.isFinite(imb) || imb < 0.5 || imb > 1.0) {
        setError('Imbalance must be between 50% and 100%.');
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const res = await api.runBacktest({
          lookback_hours: lb,
          markets_limit: ml,
          min_usd_spike: usd,
          volume_multiplier: mult,
          imbalance_threshold: imb,
          ttl_seconds: settings?.ttl_seconds,
        });
        setResult(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Backtest failed');
      } finally {
        setLoading(false);
      }
    },
    [lookbackHours, marketsLimit, minUsd, multiplier, imbalancePct, settings?.ttl_seconds],
  );

  // Sync form from live settings & auto-run once when opened for instant mobile feedback
  useEffect(() => {
    if (!open) {
      autoRanRef.current = false;
      return;
    }
    const nextUsd = settings?.min_usd_spike ?? 10000;
    const nextMult = settings?.volume_multiplier ?? 4.0;
    const nextImbPct = Math.round((settings?.imbalance_threshold ?? 0.75) * 100);
    setMinUsd(nextUsd);
    setMultiplier(nextMult);
    setImbalancePct(nextImbPct);
    setError(null);

    if (!autoRanRef.current) {
      autoRanRef.current = true;
      void runReplay({
        lookbackHours: 24,
        marketsLimit: 15,
        minUsd: nextUsd,
        multiplier: nextMult,
        imbalancePct: nextImbPct,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [open, onClose]);

  const sortedHits = useMemo(() => {
    if (!result) return [];
    const copy = [...result.hits];
    if (sortBy === 'largest') {
      copy.sort((a, b) => b.total_vol - a.total_vol || b.bucket_ts - a.bucket_ts);
    } else {
      copy.sort((a, b) => b.bucket_ts - a.bucket_ts || b.total_vol - a.total_vol);
    }
    return copy;
  }, [result, sortBy]);

  const differsFromLive = useMemo(() => {
    if (!settings) return false;
    return (
      Math.abs(minUsd - settings.min_usd_spike) > 0.01 ||
      Math.abs(multiplier - settings.volume_multiplier) > 0.01 ||
      Math.abs(imbalancePct / 100 - settings.imbalance_threshold) > 0.005
    );
  }, [settings, minUsd, multiplier, imbalancePct]);

  const handleApplyLive = async () => {
    setApplying(true);
    setError(null);
    try {
      const updated = await api.updateSettings({
        min_usd_spike: minUsd,
        volume_multiplier: multiplier,
        imbalance_threshold: Number((imbalancePct / 100).toFixed(4)),
      });
      onApplySettings(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply thresholds');
    } finally {
      setApplying(false);
    }
  };

  if (!open) return null;

  const nowSec = Date.now() / 1000;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Historical Backtest"
    >
      <button
        type="button"
        aria-label="Close backtest overlay"
        onClick={onClose}
        className="absolute inset-0 bg-black/70 backdrop-blur-[2px]"
      />

      <div className="animate-fade-in relative z-10 flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[#27272a] bg-[#0f0f12] shadow-2xl shadow-black/80">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#27272a] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
              <History className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Historical Backtest</h2>
              <p className="text-[11px] text-zinc-500">
                Replay real Polymarket Data API v2 trades against your Stage 1 rules (read-only)
              </p>
            </div>
          </div>
          <button
            id="close-backtest-btn"
            type="button"
            onClick={onClose}
            className="rounded-md border border-[#27272a] bg-[#18181b] p-1.5 text-zinc-400 transition hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          {/* Controls Panel */}
          <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              {/* Lookback Pills */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                  Window
                </span>
                <div className="flex items-center gap-1 rounded-md border border-[#27272a] bg-[#09090b] p-0.5">
                  {LOOKBACK_OPTIONS.map((hrs) => (
                    <button
                      key={hrs}
                      type="button"
                      onClick={() => setLookbackHours(hrs)}
                      className={`rounded px-2.5 py-1 font-mono text-xs font-medium transition ${
                        lookbackHours === hrs
                          ? 'bg-[#18181b] text-emerald-300'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {hrs}h
                    </button>
                  ))}
                </div>

                <span className="ml-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                  Markets
                </span>
                <select
                  aria-label="Markets to scan"
                  value={marketsLimit}
                  onChange={(e) => setMarketsLimit(Number(e.target.value))}
                  className="rounded-md border border-[#27272a] bg-[#09090b] px-2 py-1 font-mono text-xs text-zinc-200 outline-none focus:border-emerald-500/60"
                >
                  {MARKET_COUNT_OPTIONS.map((n) => (
                    <option key={n} value={n}>
                      Top {n}
                    </option>
                  ))}
                </select>
              </div>

              <button
                id="run-backtest-btn"
                type="button"
                disabled={loading}
                onClick={() => void runReplay()}
                className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-60"
              >
                {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                <span>{loading ? 'Replaying…' : 'Run Backtest'}</span>
              </button>
            </div>

            {/* Editable Thresholds */}
            <div className="mt-3 grid grid-cols-1 gap-3 border-t border-[#27272a] pt-3 sm:grid-cols-3">
              <div>
                <label htmlFor="bt-min-usd" className="block text-[11px] font-medium text-zinc-400">
                  Min 5m USD Spike
                </label>
                <input
                  id="bt-min-usd"
                  type="number"
                  min="100"
                  step="500"
                  value={minUsd}
                  onChange={(e) => setMinUsd(Number(e.target.value))}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#09090b] px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
              </div>
              <div>
                <label htmlFor="bt-multiplier" className="block text-[11px] font-medium text-zinc-400">
                  Volume Multiplier (x)
                </label>
                <input
                  id="bt-multiplier"
                  type="number"
                  min="1"
                  max="100"
                  step="0.5"
                  value={multiplier}
                  onChange={(e) => setMultiplier(Number(e.target.value))}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#09090b] px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
              </div>
              <div>
                <label htmlFor="bt-imbalance" className="block text-[11px] font-medium text-zinc-400">
                  Imbalance (%)
                </label>
                <input
                  id="bt-imbalance"
                  type="number"
                  min="50"
                  max="100"
                  step="1"
                  value={imbalancePct}
                  onChange={(e) => setImbalancePct(Number(e.target.value))}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#09090b] px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
              </div>
            </div>

            {differsFromLive && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-amber-400" />
                  Testing custom thresholds (different from live scanner).
                </span>
                <button
                  id="apply-backtest-settings-btn"
                  type="button"
                  disabled={applying}
                  onClick={() => void handleApplyLive()}
                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/20 px-2.5 py-1 font-medium text-amber-100 transition hover:bg-amber-500/30 disabled:opacity-50"
                >
                  {applying ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3 w-3" />}
                  <span>Apply to Live Scanner</span>
                </button>
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Loading State */}
          {loading && !result && (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[#27272a] py-14 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
              <p className="mt-3 text-xs font-medium text-zinc-300">
                Fetching live Polymarket trade tape…
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">
                Replaying 5-minute rolling windows across the top {marketsLimit} markets
              </p>
            </div>
          )}

          {/* Results */}
          {result && (
            <>
              {/* 4-Card Summary Strip */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">
                    Anomalies Found
                  </div>
                  <div id="bt-summary-total" className="mt-1 font-mono text-xl font-semibold text-zinc-100 tabular-nums">
                    {result.summary.total_hits}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] tabular-nums">
                    <span className="text-emerald-400">{result.summary.yes_hits} YES</span>
                    <span className="mx-1 text-zinc-600">/</span>
                    <span className="text-rose-400">{result.summary.no_hits} NO</span>
                  </div>
                </div>

                <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">
                    Trades Replayed
                  </div>
                  <div id="bt-summary-trades" className="mt-1 font-mono text-xl font-semibold text-zinc-100 tabular-nums">
                    {result.trades_analyzed.toLocaleString()}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-zinc-500 tabular-nums">
                    {result.markets_scanned} mkts · {(result.duration_ms / 1000).toFixed(1)}s
                  </div>
                </div>

                <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">
                    Largest Spike
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-emerald-400 tabular-nums">
                    {result.summary.largest_hit_usd > 0
                      ? formatUsd(result.summary.largest_hit_usd, true)
                      : '$0'}
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    {result.summary.unique_markets_hit} unique market{result.summary.unique_markets_hit === 1 ? '' : 's'}
                  </div>
                </div>

                <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">
                    Avg Spike Size
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-zinc-100 tabular-nums">
                    {result.summary.avg_hit_usd > 0
                      ? formatUsd(result.summary.avg_hit_usd, true)
                      : '$0'}
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    Last {result.lookback_hours}h window
                  </div>
                </div>
              </div>

              {/* Historical Hits List */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                    Triggered Historical Anomalies ({sortedHits.length})
                  </h3>
                  {sortedHits.length > 1 && (
                    <div className="flex items-center gap-1 rounded-md border border-[#27272a] bg-[#09090b] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setSortBy('newest')}
                        className={`rounded px-2 py-0.5 transition ${
                          sortBy === 'newest' ? 'bg-[#18181b] text-zinc-100' : 'text-zinc-400'
                        }`}
                      >
                        Newest
                      </button>
                      <button
                        type="button"
                        onClick={() => setSortBy('largest')}
                        className={`rounded px-2 py-0.5 transition ${
                          sortBy === 'largest' ? 'bg-[#18181b] text-zinc-100' : 'text-zinc-400'
                        }`}
                      >
                        Largest
                      </button>
                    </div>
                  )}
                </div>

                {sortedHits.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[#27272a] bg-[#18181b]/40 px-4 py-8 text-center">
                    <p className="text-xs font-medium text-zinc-300">
                      No historical anomalies fired at these thresholds over the last {result.lookback_hours}h.
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      Try lowering Min USD Spike or check the top 5-minute windows observed below.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {sortedHits.map((hit) => {
                      const isYes = hit.side === 'YES';
                      const yesPct = hit.total_vol > 0 ? (hit.yes_vol / hit.total_vol) * 100 : isYes ? 100 : 0;
                      const noPct = 100 - yesPct;
                      return (
                        <article
                          key={hit.id}
                          className="rounded-lg border border-[#27272a] bg-[#18181b] p-3.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                  isYes
                                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                                    : 'border-rose-500/35 bg-rose-500/15 text-rose-300'
                                }`}
                              >
                                {isYes ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
                                {hit.side} SPIKE
                              </span>
                              <span className="rounded border border-zinc-600/70 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-300">
                                HISTORICAL
                              </span>
                              {hit.warmup_triggered && (
                                <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                                  WARMUP
                                </span>
                              )}
                            </div>
                            <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                              {formatBucketDate(hit.bucket_ts)} · {formatRelativeTime(hit.bucket_ts, nowSec)}
                            </span>
                          </div>

                          <a
                            href={hit.polymarket_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="group mt-2 inline-flex items-start gap-1.5 text-sm font-medium text-zinc-100 hover:text-white"
                          >
                            <span>{hit.question}</span>
                            <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500 transition group-hover:text-emerald-400" />
                          </a>

                          <div className="mt-2.5 grid grid-cols-2 gap-2.5 rounded-md border border-[#27272a] bg-[#09090b]/70 px-3 py-2 sm:grid-cols-4">
                            <div>
                              <div className="text-[10px] uppercase tracking-wider text-zinc-500">5m Volume</div>
                              <div className={`font-mono text-xs font-semibold tabular-nums ${isYes ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {formatUsd(hit.total_vol)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] uppercase tracking-wider text-zinc-500">Multiplier</div>
                              <div className="font-mono text-xs font-semibold text-zinc-100 tabular-nums">
                                {hit.warmup_triggered ? '3x+ min' : hit.multiplier > 0 ? `${hit.multiplier.toFixed(1)}x avg` : '—'}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] uppercase tracking-wider text-zinc-500">Imbalance</div>
                              <div className="font-mono text-xs font-semibold text-zinc-100 tabular-nums">
                                {(hit.imbalance * 100).toFixed(1)}%
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] uppercase tracking-wider text-zinc-500">Trades</div>
                              <div className="font-mono text-xs font-semibold text-zinc-300 tabular-nums">
                                {hit.trade_count}
                              </div>
                            </div>
                          </div>

                          <div className="mt-2.5 flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div className="h-full bg-emerald-500" style={{ width: `${yesPct}%` }} />
                            <div className="h-full bg-rose-500" style={{ width: `${noPct}%` }} />
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Top 5m Windows Observed (always shown to prove live Polymarket data flows) */}
              {result.top_windows.length > 0 && (
                <div className="border-t border-[#27272a] pt-4">
                  <div className="mb-2 flex items-center gap-1.5">
                    <Activity className="h-3.5 w-3.5 text-zinc-400" />
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                      Top 5m Windows Observed
                    </h3>
                  </div>
                  <div className="divide-y divide-[#27272a] overflow-hidden rounded-lg border border-[#27272a] bg-[#18181b]">
                    {result.top_windows.map((w, idx) => (
                      <div
                        key={`${w.condition_id}-${w.bucket_ts}-${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <a
                            href={w.polymarket_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block truncate font-medium text-zinc-200 hover:text-white"
                          >
                            {w.question}
                          </a>
                          <div className="mt-0.5 font-mono text-[10px] text-zinc-500 tabular-nums">
                            {formatBucketDate(w.bucket_ts)} · {w.trade_count} trade{w.trade_count === 1 ? '' : 's'}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                          <span className={w.side === 'YES' ? 'text-emerald-400' : 'text-rose-400'}>
                            {formatUsd(w.total_vol, true)} {w.side}
                          </span>
                          <span className="text-zinc-400">{(w.imbalance * 100).toFixed(0)}%</span>
                          <span className="text-zinc-400">
                            {w.multiplier > 0 ? `${w.multiplier.toFixed(1)}x` : 'warmup'}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                              w.triggered
                                ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                                : 'border-zinc-700 bg-zinc-800/80 text-zinc-400'
                            }`}
                          >
                            {w.triggered ? 'TRIGGERED' : 'BELOW'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
