import { Clock, ExternalLink, Link2, TrendingDown, TrendingUp } from 'lucide-react';
import type { Anomaly } from '../types';
import { formatCountdown, formatRelativeTime, formatUsd } from '../utils/format';

interface AnomalyCardProps {
  anomaly: Anomaly;
  nowSec: number;
  highlighted: boolean;
}

export function AnomalyCard({ anomaly, nowSec, highlighted }: AnomalyCardProps) {
  const isYes = anomaly.side === 'YES';
  const remainingSec = Math.max(0, Math.floor(anomaly.expires_at - nowSec));
  const isActive = remainingSec > 0;
  const ttlTotal = Math.max(1, anomaly.expires_at - anomaly.detected_at);
  const ttlPct = Math.max(0, Math.min(100, (remainingSec / ttlTotal) * 100));

  const total = anomaly.yes_vol + anomaly.no_vol;
  const yesPct = total > 0 ? (anomaly.yes_vol / total) * 100 : isYes ? 100 : 0;
  const noPct = 100 - yesPct;
  const imbPct = anomaly.imbalance * 100;

  return (
    <article
      id={`anomaly-${anomaly.id}`}
      className={`animate-fade-in relative overflow-hidden rounded-lg border bg-[#18181b] transition ${
        highlighted
          ? 'animate-highlight-pulse border-amber-400'
          : isActive
            ? 'border-[#27272a] hover:border-zinc-600'
            : 'border-[#27272a]/70 opacity-75'
      }`}
    >
      {/* Subtle top directional hairline */}
      <div
        className={`h-[2px] w-full ${
          !isActive ? 'bg-zinc-700' : isYes ? 'bg-emerald-500/80' : 'bg-rose-500/80'
        }`}
      />

      <div className="p-4">
        {/* Top Row: Side badge + tags + TTL */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wide ${
                isYes
                  ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/35 bg-rose-500/15 text-rose-300'
              }`}
            >
              {isYes ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
              {anomaly.side} SPIKE
            </span>

            {anomaly.is_simulated && (
              <span className="rounded border border-zinc-600/70 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-zinc-300">
                SIM
              </span>
            )}

            {anomaly.warmup_triggered && (
              <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">
                WARMUP
              </span>
            )}

            {anomaly.correlated_post_count > 0 && (
              <span className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                <Link2 className="h-3 w-3" />
                {anomaly.correlated_post_count} MATCH{anomaly.correlated_post_count > 1 ? 'ES' : ''}
              </span>
            )}
          </div>

          <div
            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
              isActive
                ? remainingSec < 600
                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                  : 'border-[#27272a] bg-[#09090b] text-zinc-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-500'
            }`}
            title={`Detected ${formatRelativeTime(anomaly.detected_at, nowSec)}`}
          >
            <Clock className="h-3 w-3" />
            <span>{isActive ? formatCountdown(remainingSec) : 'EXPIRED'}</span>
          </div>
        </div>

        {/* Market Question Link */}
        <h3 className="mt-2.5 text-sm font-medium leading-snug text-zinc-100">
          <a
            href={anomaly.polymarket_url}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex items-start gap-1.5 hover:text-white"
          >
            <span>{anomaly.question}</span>
            <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500 transition group-hover:text-emerald-400" />
          </a>
        </h3>

        {/* Metrics Row */}
        <div className="mt-3 grid grid-cols-2 gap-3 rounded-md border border-[#27272a] bg-[#09090b]/70 px-3 py-2.5 sm:grid-cols-4">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">5m Volume</div>
            <div
              className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                isYes ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {formatUsd(anomaly.total_vol)}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">Baseline Mult</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-zinc-100 tabular-nums">
              {anomaly.warmup_triggered
                ? '3x+ min'
                : anomaly.multiplier > 0
                  ? `${anomaly.multiplier.toFixed(1)}x avg`
                  : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">Imbalance</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-zinc-100 tabular-nums">
              {imbPct.toFixed(1)}%
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">Trades / Age</div>
            <div className="mt-0.5 font-mono text-sm font-medium text-zinc-300 tabular-nums">
              {anomaly.trade_count} ·{' '}
              <span className="text-xs text-zinc-400">
                {formatRelativeTime(anomaly.detected_at, nowSec)}
              </span>
            </div>
          </div>
        </div>

        {/* YES vs NO Imbalance Progress Bar */}
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between font-mono text-[11px] tabular-nums">
            <span className="text-emerald-400">
              YES {yesPct.toFixed(1)}% <span className="text-zinc-500">({formatUsd(anomaly.yes_vol, true)})</span>
            </span>
            <span className="text-rose-400">
              <span className="text-zinc-500">({formatUsd(anomaly.no_vol, true)})</span> NO {noPct.toFixed(1)}%
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${yesPct}%` }}
            />
            <div
              className="h-full bg-rose-500 transition-all duration-300"
              style={{ width: `${noPct}%` }}
            />
          </div>
        </div>

        {/* TTL Progress Strip */}
        {isActive && (
          <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-zinc-800/80">
            <div
              className={`h-full transition-all duration-1000 ${
                remainingSec < 600 ? 'bg-amber-500/80' : 'bg-zinc-500/60'
              }`}
              style={{ width: `${ttlPct}%` }}
            />
          </div>
        )}
      </div>
    </article>
  );
}
