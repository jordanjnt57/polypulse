import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  FlaskConical,
  History,
  MessageSquareText,
  Radar,
  Settings,
  TrendingDown,
  TrendingUp,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import type { AnomalySide, ScannerStatus } from '../types';
import { formatExactTime, formatRelativeTime } from '../utils/format';

interface TopStatusBarProps {
  status: ScannerStatus | null;
  wsConnected: boolean;
  nowSec: number;
  audioEnabled: boolean;
  onToggleAudio: () => void;
  onOpenBacktest: () => void;
  onOpenSettings: () => void;
  onSimulateAnomaly: (side: AnomalySide) => Promise<void>;
  onSimulatePost: (matchActive: boolean) => Promise<void>;
}

export function TopStatusBar({
  status,
  wsConnected,
  nowSec,
  audioEnabled,
  onToggleAudio,
  onOpenBacktest,
  onOpenSettings,
  onSimulateAnomaly,
  onSimulatePost,
}: TopStatusBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, []);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
      setMenuOpen(false);
    }
  };

  const trackedMarkets = status?.tracked_markets ?? 0;
  const activeAnomalies = status?.active_anomalies ?? 0;
  const lastPollAt = status?.last_poll_at ?? null;

  return (
    <header className="sticky top-0 z-30 border-b border-[#27272a] bg-[#09090b]/95 backdrop-blur">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        {/* Left: Brand & WS indicator */}
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <Activity className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-base font-semibold tracking-tight text-zinc-100">PolyPulse</h1>
              <span
                id="ws-status-indicator"
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  wsConnected
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                }`}
              >
                <span className="relative flex h-2 w-2">
                  <span
                    className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${
                      wsConnected ? 'bg-emerald-400' : 'bg-rose-400'
                    }`}
                  />
                  <span
                    className={`relative inline-flex h-2 w-2 rounded-full ${
                      wsConnected ? 'bg-emerald-500' : 'bg-rose-500'
                    }`}
                  />
                </span>
                {wsConnected ? 'LIVE WS' : 'RECONNECTING'}
              </span>
            </div>
            <p className="text-[11px] text-zinc-500">
              Polymarket Anomaly &amp; Truth Social Correlation Terminal
            </p>
          </div>
        </div>

        {/* Center: Telemetry Strip */}
        <div className="hidden items-center gap-2 xl:flex">
          <div
            className="flex items-center gap-2 rounded-md border border-[#27272a] bg-[#18181b] px-3 py-1.5 text-xs"
            title={`Exact scan time: ${formatExactTime(lastPollAt)}`}
          >
            <Radar
              className={`h-3.5 w-3.5 ${
                status?.is_scanning ? 'animate-spin text-emerald-400' : 'text-zinc-400'
              }`}
            />
            <span className="text-zinc-500">Last Scan:</span>
            <span className="font-mono font-medium text-zinc-200 tabular-nums">
              {status?.is_scanning ? 'Scanning…' : formatRelativeTime(lastPollAt, nowSec)}
            </span>
          </div>
          <div className="flex items-center gap-2 rounded-md border border-[#27272a] bg-[#18181b] px-3 py-1.5 text-xs">
            <span className="text-zinc-500">Markets:</span>
            <span id="header-markets-count" className="font-mono font-medium text-zinc-200 tabular-nums">
              {trackedMarkets}
            </span>
          </div>
          <div className="flex items-center gap-2 rounded-md border border-[#27272a] bg-[#18181b] px-3 py-1.5 text-xs">
            <span className="text-zinc-500">Active Spikes:</span>
            <span
              id="header-active-anomalies"
              className={`font-mono font-semibold tabular-nums ${
                activeAnomalies > 0 ? 'text-amber-400' : 'text-zinc-300'
              }`}
            >
              {activeAnomalies}
            </span>
          </div>
        </div>

        {/* Right: Actions */}
        <div className="flex items-center gap-2">
          <button
            id="audio-toggle-btn"
            type="button"
            onClick={onToggleAudio}
            title={audioEnabled ? 'Mute alert chime' : 'Enable alert chime'}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
              audioEnabled
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/15'
                : 'border-[#27272a] bg-[#18181b] text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'
            }`}
          >
            {audioEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">{audioEnabled ? 'Chime On' : 'Chime Off'}</span>
          </button>

          {/* Test Pipeline Dropdown */}
          <div className="relative" ref={menuRef}>
            <button
              id="test-pipeline-btn"
              type="button"
              onClick={() => setMenuOpen((prev) => !prev)}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 transition hover:bg-amber-500/15 disabled:opacity-60"
            >
              <FlaskConical className="h-3.5 w-3.5" />
              <span>Test Pipeline</span>
              <ChevronDown className={`h-3.5 w-3.5 transition ${menuOpen ? 'rotate-180' : ''}`} />
            </button>

            {menuOpen && (
              <div
                id="test-pipeline-menu"
                className="animate-fade-in absolute right-0 mt-2 w-72 overflow-hidden rounded-lg border border-[#27272a] bg-[#18181b] shadow-2xl shadow-black/60"
              >
                <div className="border-b border-[#27272a] px-3 py-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Stage 1 • Whale Anomaly
                  </p>
                </div>
                <button
                  id="sim-yes-spike-btn"
                  type="button"
                  onClick={() => void runAction('yes', () => onSimulateAnomaly('YES'))}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-800/80"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded bg-emerald-500/15 text-emerald-400">
                    <TrendingUp className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <div className="font-medium text-emerald-300">Simulate YES Whale Spike</div>
                    <div className="text-[11px] text-zinc-500">Inject one-sided emerald Stage 1 alert</div>
                  </div>
                </button>
                <button
                  id="sim-no-spike-btn"
                  type="button"
                  onClick={() => void runAction('no', () => onSimulateAnomaly('NO'))}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-800/80"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded bg-rose-500/15 text-rose-400">
                    <TrendingDown className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <div className="font-medium text-rose-300">Simulate NO Whale Spike</div>
                    <div className="text-[11px] text-zinc-500">Inject one-sided rose Stage 1 alert</div>
                  </div>
                </button>

                <div className="border-y border-[#27272a] px-3 py-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Stage 2 • Truth Social Post
                  </p>
                </div>
                <button
                  id="sim-post-high-btn"
                  type="button"
                  onClick={() => void runAction('post_high', () => onSimulatePost(true))}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-800/80"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded bg-amber-500/15 text-amber-400">
                    <Zap className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <div className="font-medium text-amber-300">Post with Keyword Match (HIGH)</div>
                    <div className="text-[11px] text-zinc-500">Links active anomaly via keyword overlap</div>
                  </div>
                </button>
                <button
                  id="sim-post-medium-btn"
                  type="button"
                  onClick={() => void runAction('post_med', () => onSimulatePost(false))}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-800/80"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded bg-zinc-700/60 text-zinc-300">
                    <MessageSquareText className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <div className="font-medium text-zinc-200">Post Time-Only (MEDIUM)</div>
                    <div className="text-[11px] text-zinc-500">Generic post inside active TTL window</div>
                  </div>
                </button>
              </div>
            )}
          </div>

          <button
            id="open-backtest-btn"
            type="button"
            onClick={onOpenBacktest}
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/15"
          >
            <History className="h-3.5 w-3.5" />
            <span>Backtest</span>
          </button>

          <button
            id="open-settings-btn"
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#27272a] bg-[#18181b] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800"
          >
            <Settings className="h-3.5 w-3.5 text-zinc-400" />
            <span>Settings</span>
          </button>
        </div>
      </div>

      {/* Mobile / narrow telemetry sub-bar */}
      <div className="flex items-center justify-between border-t border-[#27272a]/70 px-4 py-1.5 text-[11px] text-zinc-400 xl:hidden">
        <span>
          Scan:{' '}
          <strong className="font-mono text-zinc-200">
            {status?.is_scanning ? 'Running…' : formatRelativeTime(lastPollAt, nowSec)}
          </strong>
        </span>
        <span>
          Markets: <strong className="font-mono text-zinc-200">{trackedMarkets}</strong>
        </span>
        <span>
          Active:{' '}
          <strong
            className={`font-mono ${activeAnomalies > 0 ? 'text-amber-400' : 'text-zinc-200'}`}
          >
            {activeAnomalies}
          </strong>
        </span>
      </div>
    </header>
  );
}
