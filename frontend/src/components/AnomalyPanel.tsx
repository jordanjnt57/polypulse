import { useMemo, useState } from 'react';
import { Radar } from 'lucide-react';
import type { Anomaly } from '../types';
import { AnomalyCard } from './AnomalyCard';

interface AnomalyPanelProps {
  anomalies: Anomaly[];
  nowSec: number;
  highlightedAnomalyId: string | null;
  activeTab: 'active' | 'history';
  onTabChange: (tab: 'active' | 'history') => void;
}

export function AnomalyPanel({
  anomalies,
  nowSec,
  highlightedAnomalyId,
  activeTab,
  onTabChange,
}: AnomalyPanelProps) {
  const [sideFilter, setSideFilter] = useState<'ALL' | 'YES' | 'NO'>('ALL');

  const activeList = useMemo(
    () => anomalies.filter((a) => a.expires_at > nowSec),
    [anomalies, nowSec],
  );

  const visibleAnomalies = useMemo(() => {
    const base = activeTab === 'active' ? activeList : anomalies;
    if (sideFilter === 'ALL') return base;
    return base.filter((a) => a.side === sideFilter);
  }, [activeList, anomalies, activeTab, sideFilter]);

  return (
    <section
      aria-label="Polymarket Anomalies"
      className="flex flex-col rounded-lg border border-[#27272a] bg-[#0f0f12]"
    >
      {/* Header & Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272a] px-4 py-3">
        <div className="flex items-center gap-1 rounded-md border border-[#27272a] bg-[#09090b] p-0.5">
          <button
            id="tab-active-watchlist"
            type="button"
            onClick={() => onTabChange('active')}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition ${
              activeTab === 'active'
                ? 'bg-[#18181b] text-zinc-100 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Active Watchlist</span>
            <span
              className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                activeList.length > 0
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'bg-zinc-800 text-zinc-400'
              }`}
            >
              {activeList.length}
            </span>
          </button>
          <button
            id="tab-all-history"
            type="button"
            onClick={() => onTabChange('history')}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition ${
              activeTab === 'history'
                ? 'bg-[#18181b] text-zinc-100 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>All History</span>
            <span className="rounded-full bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 tabular-nums">
              {anomalies.length}
            </span>
          </button>
        </div>

        {/* Side filter */}
        <div className="flex items-center gap-1 text-[11px] font-medium">
          {(['ALL', 'YES', 'NO'] as const).map((side) => (
            <button
              key={side}
              type="button"
              onClick={() => setSideFilter(side)}
              className={`rounded border px-2 py-1 transition ${
                sideFilter === side
                  ? side === 'YES'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : side === 'NO'
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                      : 'border-zinc-600 bg-zinc-800 text-zinc-100'
                  : 'border-[#27272a] bg-transparent text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {side}
            </button>
          ))}
        </div>
      </div>

      {/* Anomaly Cards List */}
      <div className="flex-1 space-y-3 p-4">
        {visibleAnomalies.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[#27272a] bg-[#18181b]/40 px-6 py-16 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[#27272a] bg-[#18181b] text-zinc-500">
              <Radar className="h-5 w-5" />
            </div>
            <h3 className="mt-3 text-sm font-medium text-zinc-200">
              {activeTab === 'active'
                ? 'No active whale anomalies in the watchlist'
                : 'No historical anomalies recorded yet'}
            </h3>
            <p className="mt-1 max-w-sm text-xs text-zinc-500">
              PolyPulse is continuously scanning live Polymarket order flow. Use{' '}
              <span className="font-medium text-amber-300">Test Pipeline</span> in the top bar to
              simulate a YES or NO spike and watch Stage 1 &rarr; Stage 2 alerts fire live.
            </p>
          </div>
        ) : (
          visibleAnomalies.map((anomaly) => (
            <AnomalyCard
              key={anomaly.id}
              anomaly={anomaly}
              nowSec={nowSec}
              highlighted={highlightedAnomalyId === anomaly.id}
            />
          ))
        )}
      </div>
    </section>
  );
}
