import { AlertTriangle, BellRing, Flame, Radio } from 'lucide-react';
import type { ScannerStatus } from '../types';
import { formatRelativeTime, formatUsd, truncate } from '../utils/format';

interface KpiRowProps {
  status: ScannerStatus | null;
  nowSec: number;
}

export function KpiRow({ status, nowSec }: KpiRowProps) {
  const kpis = status?.kpis;
  const activeCount = kpis?.active_anomalies ?? 0;
  const activeYes = kpis?.active_yes ?? 0;
  const activeNo = kpis?.active_no ?? 0;
  const alerts24h = kpis?.alerts_24h ?? 0;
  const stage1 = kpis?.stage1_alerts_24h ?? 0;
  const stage2 = kpis?.stage2_alerts_24h ?? 0;
  const largest = kpis?.largest_spike_24h ?? null;
  const truth = status?.truth_watcher;

  const truthBadge = (() => {
    if (!truth || truth.status === 'simulator') {
      return {
        label: 'SIMULATOR MODE',
        dot: 'bg-amber-400',
        cls: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
        sub: 'Ready for synthetic tests or feed URL',
      };
    }
    if (truth.status === 'error') {
      return {
        label: 'FEED ERROR',
        dot: 'bg-rose-400',
        cls: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
        sub: truncate(truth.last_error || 'Failed to poll feed URL', 42),
      };
    }
    return {
      label: 'FEED ACTIVE',
      dot: 'bg-emerald-400',
      cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
      sub: `Last check: ${formatRelativeTime(truth.last_check_at, nowSec)}`,
    };
  })();

  return (
    <section
      aria-label="Key Performance Indicators"
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
    >
      {/* Card 1: Active Anomalies */}
      <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-4">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Active Anomalies
          </span>
          <AlertTriangle
            className={`h-4 w-4 ${activeCount > 0 ? 'text-amber-400' : 'text-zinc-500'}`}
          />
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <span
            id="kpi-active-anomalies"
            className="font-mono text-2xl font-semibold text-zinc-100 tabular-nums"
          >
            {activeCount}
          </span>
          <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
            <span className="text-emerald-400">{activeYes} YES</span>
            <span className="text-zinc-600">/</span>
            <span className="text-rose-400">{activeNo} NO</span>
          </div>
        </div>
        <p className="mt-1.5 text-[11px] text-zinc-500">
          Open correlation windows (TTL active)
        </p>
      </div>

      {/* Card 2: 24h Alerts Fired */}
      <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-4">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            24h Alerts Fired
          </span>
          <BellRing className="h-4 w-4 text-zinc-400" />
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <span
            id="kpi-alerts-24h"
            className="font-mono text-2xl font-semibold text-zinc-100 tabular-nums"
          >
            {alerts24h}
          </span>
          <span className="font-mono text-xs text-zinc-400 tabular-nums">
            S1: <strong className="text-zinc-200">{stage1}</strong> · S2:{' '}
            <strong className="text-amber-400">{stage2}</strong>
          </span>
        </div>
        <p className="mt-1.5 text-[11px] text-zinc-500">
          Stage 1 whale spikes + Stage 2 matches
        </p>
      </div>

      {/* Card 3: Largest Spike (24h) */}
      <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-4">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Largest Spike (24h)
          </span>
          <Flame
            className={`h-4 w-4 ${
              largest ? (largest.side === 'YES' ? 'text-emerald-400' : 'text-rose-400') : 'text-zinc-500'
            }`}
          />
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <span
            id="kpi-largest-spike"
            className={`font-mono text-2xl font-semibold tabular-nums ${
              largest
                ? largest.side === 'YES'
                  ? 'text-emerald-400'
                  : 'text-rose-400'
                : 'text-zinc-500'
            }`}
          >
            {largest ? formatUsd(largest.total_vol, true) : '$0'}
          </span>
          {largest && (
            <span className="font-mono text-xs text-zinc-400 tabular-nums">
              {largest.multiplier > 0 ? `${largest.multiplier.toFixed(1)}x avg` : largest.side}
            </span>
          )}
        </div>
        <p
          className="mt-1.5 truncate text-[11px] text-zinc-500"
          title={largest?.question || 'No spikes detected yet'}
        >
          {largest ? truncate(largest.question, 46) : 'No spikes recorded in last 24h'}
        </p>
      </div>

      {/* Card 4: Truth Social Watcher */}
      <div className="rounded-lg border border-[#27272a] bg-[#18181b] p-4">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Truth Social Watcher
          </span>
          <Radio className="h-4 w-4 text-zinc-400" />
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <span
            id="kpi-truth-status"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wide ${truthBadge.cls}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${truthBadge.dot}`} />
            {truthBadge.label}
          </span>
          <span className="font-mono text-xs text-zinc-400 tabular-nums">
            {truth?.posts_count ?? 0} {(truth?.posts_count ?? 0) === 1 ? 'post' : 'posts'}
          </span>
        </div>
        <p className="mt-2 truncate text-[11px] text-zinc-500" title={truth?.last_error || truthBadge.sub}>
          {truthBadge.sub}
        </p>
      </div>
    </section>
  );
}
