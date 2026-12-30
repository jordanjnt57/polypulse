import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { api, getWebSocketUrl } from './api';
import { AnomalyPanel } from './components/AnomalyPanel';
import { BacktestModal } from './components/BacktestModal';
import { KpiRow } from './components/KpiRow';
import { SettingsDrawer } from './components/SettingsDrawer';
import { ToastContainer } from './components/ToastContainer';
import { TopStatusBar } from './components/TopStatusBar';
import { TruthFeedPanel } from './components/TruthFeedPanel';
import type {
  Anomaly,
  AnomalySide,
  ScannerStatus,
  Settings,
  SocialPost,
  ToastItem,
  WsMessage,
} from './types';
import { formatUsd, truncate } from './utils/format';
import { playAlertChime } from './utils/sound';

export default function App() {
  const [status, setStatus] = useState<ScannerStatus | null>(null);
  const [anomalies, setAnomalies] = useState<Anomaly[]>([]);
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [backtestOpen, setBacktestOpen] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);
  const [activeTab, setActiveTab] = useState<'active' | 'history'>('active');
  const [highlightedAnomalyId, setHighlightedAnomalyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const audioRef = useRef(audioEnabled);
  audioRef.current = audioEnabled;
  const highlightTimerRef = useRef<number | null>(null);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (item: Omit<ToastItem, 'id' | 'createdAt'>) => {
      const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const full: ToastItem = { ...item, id, createdAt: Date.now() };
      setToasts((prev) => [full, ...prev].slice(0, 5));
      window.setTimeout(() => dismissToast(id), 6000);
    },
    [dismissToast],
  );

  // Live 1-second clock for TTL countdowns and relative timestamps
  useEffect(() => {
    const id = window.setInterval(() => {
      setNowSec(Date.now() / 1000);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Initial REST hydration
  const loadInitialData = useCallback(async () => {
    try {
      const [statusData, anomalyList, postList, settingsData] = await Promise.all([
        api.getStatus(),
        api.getAnomalies(false, 100),
        api.getPosts(false, 100),
        api.getSettings(),
      ]);
      setStatus(statusData);
      setAnomalies(anomalyList);
      setPosts(postList);
      setSettings(settingsData);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach PolyPulse backend');
    }
  }, []);

  useEffect(() => {
    void loadInitialData();
  }, [loadInitialData]);

  // Real-time WebSocket connection with automatic reconnect
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let closedByUnmount = false;

    const connect = () => {
      if (closedByUnmount) return;
      ws = new WebSocket(getWebSocketUrl());

      ws.onopen = () => {
        setWsConnected(true);
        pingTimer = window.setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data) as WsMessage;
          if (msg.type === 'scanner_status') {
            setStatus(msg.data);
          } else if (msg.type === 'anomaly_created') {
            const incoming = msg.data;
            setAnomalies((prev) => {
              if (prev.some((a) => a.id === incoming.id)) return prev;
              return [incoming, ...prev].slice(0, 200);
            });
            pushToast({
              kind: incoming.side === 'YES' ? 'yes' : 'no',
              title: `Stage 1 • ${incoming.side} SPIKE (${formatUsd(incoming.total_vol, true)})`,
              message: truncate(incoming.question, 92),
            });
            if (audioRef.current) {
              playAlertChime(incoming.side === 'YES' ? 'stage1_yes' : 'stage1_no');
            }
          } else if (msg.type === 'post_received') {
            const post = msg.data;
            setPosts((prev) => {
              if (prev.some((p) => p.id === post.id)) return prev;
              return [post, ...prev].slice(0, 200);
            });
            if (post.is_correlated) {
              const linkedIds = new Set(post.correlated_anomalies.map((c) => c.anomaly_id));
              setAnomalies((prev) =>
                prev.map((a) =>
                  linkedIds.has(a.id)
                    ? { ...a, correlated_post_count: a.correlated_post_count + 1 }
                    : a,
                ),
              );
              pushToast({
                kind: 'correlated',
                title: `Stage 2 • CORRELATED ALERT (${post.confidence || 'MEDIUM'})`,
                message: `${post.author}: ${truncate(post.content, 90)}`,
              });
              if (audioRef.current) {
                playAlertChime('stage2');
              }
            }
          } else if (msg.type === 'settings_updated') {
            setSettings(msg.data);
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!closedByUnmount) {
          reconnectTimer = window.setTimeout(connect, 2500);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closedByUnmount = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      ws?.close();
    };
  }, [pushToast]);

  const handleToggleAudio = () => {
    setAudioEnabled((prev) => {
      const next = !prev;
      if (next) playAlertChime('stage1_yes');
      return next;
    });
  };

  const handleSimulateAnomaly = async (side: AnomalySide) => {
    try {
      await api.simulateAnomaly(side);
      setActiveTab('active');
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Simulation failed',
        message: err instanceof Error ? err.message : 'Unable to simulate whale spike',
      });
    }
  };

  const handleSimulatePost = async (matchActive: boolean) => {
    try {
      await api.simulatePost(matchActive);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Simulation failed',
        message: err instanceof Error ? err.message : 'Unable to simulate Truth Social post',
      });
    }
  };

  const handleFocusAnomaly = useCallback(
    (anomalyId: string) => {
      const target = anomalies.find((a) => a.id === anomalyId);
      if (target && target.expires_at <= nowSec) {
        setActiveTab('history');
      } else {
        setActiveTab('active');
      }
      setHighlightedAnomalyId(anomalyId);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedAnomalyId(null);
      }, 3000);

      window.setTimeout(() => {
        const el = document.getElementById(`anomaly-${anomalyId}`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    },
    [anomalies, nowSec],
  );

  const handleSettingsSaved = (updated: Settings) => {
    setSettings(updated);
    pushToast({
      kind: 'info',
      title: 'Settings updated',
      message: `Min spike ${formatUsd(updated.min_usd_spike)} • ${updated.volume_multiplier.toFixed(1)}x • ${Math.round(updated.imbalance_threshold * 100)}% imbalance`,
    });
  };

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100">
      <TopStatusBar
        status={status}
        wsConnected={wsConnected}
        nowSec={nowSec}
        audioEnabled={audioEnabled}
        onToggleAudio={handleToggleAudio}
        onOpenBacktest={() => setBacktestOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onSimulateAnomaly={handleSimulateAnomaly}
        onSimulatePost={handleSimulatePost}
      />

      <main className="mx-auto max-w-[1600px] space-y-4 px-4 py-4 sm:px-6">
        {(loadError || status?.polymarket_error) && (
          <div className="flex items-center gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>
              {loadError || `Polymarket scanner notice: ${status?.polymarket_error}`}
            </span>
          </div>
        )}

        <KpiRow status={status} nowSec={nowSec} />

        {/* Main 65% / 35% Workspace */}
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,65fr)_minmax(0,35fr)]">
          <AnomalyPanel
            anomalies={anomalies}
            nowSec={nowSec}
            highlightedAnomalyId={highlightedAnomalyId}
            activeTab={activeTab}
            onTabChange={setActiveTab}
          />
          <TruthFeedPanel
            posts={posts}
            nowSec={nowSec}
            onFocusAnomaly={handleFocusAnomaly}
          />
        </div>
      </main>

      <BacktestModal
        open={backtestOpen}
        settings={settings}
        onClose={() => setBacktestOpen(false)}
        onApplySettings={handleSettingsSaved}
      />

      <SettingsDrawer
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSaved={handleSettingsSaved}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
