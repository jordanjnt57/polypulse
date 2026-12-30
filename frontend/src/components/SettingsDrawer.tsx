import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, Save, Send, X, XCircle } from 'lucide-react';
import { api } from '../api';
import type { Settings, WebhookTestResult } from '../types';
import { formatDurationHuman } from '../utils/format';

interface SettingsDrawerProps {
  open: boolean;
  settings: Settings | null;
  onClose: () => void;
  onSaved: (updated: Settings) => void;
}

type FieldErrors = Partial<Record<keyof Settings, string>>;

function validateSettings(form: Settings): FieldErrors {
  const errs: FieldErrors = {};
  if (!Number.isFinite(form.min_usd_spike) || form.min_usd_spike < 100) {
    errs.min_usd_spike = 'Must be at least $100';
  }
  if (!Number.isFinite(form.volume_multiplier) || form.volume_multiplier < 1 || form.volume_multiplier > 100) {
    errs.volume_multiplier = 'Must be between 1.0x and 100.0x';
  }
  if (
    !Number.isFinite(form.imbalance_threshold) ||
    form.imbalance_threshold < 0.5 ||
    form.imbalance_threshold > 1.0
  ) {
    errs.imbalance_threshold = 'Must be between 0.50 (50%) and 1.00 (100%)';
  }
  if (!Number.isFinite(form.ttl_seconds) || form.ttl_seconds < 60 || form.ttl_seconds > 86400) {
    errs.ttl_seconds = 'Must be between 60s and 86400s (24h)';
  }
  if (
    !Number.isFinite(form.poll_interval_sec) ||
    form.poll_interval_sec < 5 ||
    form.poll_interval_sec > 3600
  ) {
    errs.poll_interval_sec = 'Must be between 5s and 3600s';
  }
  if (
    !Number.isFinite(form.truth_poll_interval_sec) ||
    form.truth_poll_interval_sec < 5 ||
    form.truth_poll_interval_sec > 3600
  ) {
    errs.truth_poll_interval_sec = 'Must be between 5s and 3600s';
  }
  if (
    form.truth_feed_url.trim() &&
    !/^https?:\/\//i.test(form.truth_feed_url.trim())
  ) {
    errs.truth_feed_url = 'Must start with http:// or https://';
  }
  if (
    form.webhook_url.trim() &&
    !/^https?:\/\//i.test(form.webhook_url.trim())
  ) {
    errs.webhook_url = 'Must start with http:// or https://';
  }
  return errs;
}

const DEFAULT_FORM: Settings = {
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

export function SettingsDrawer({ open, settings, onClose, onSaved }: SettingsDrawerProps) {
  const [form, setForm] = useState<Settings>(settings ?? DEFAULT_FORM);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveOk, setSaveOk] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<WebhookTestResult | null>(null);

  useEffect(() => {
    if (open) {
      if (settings) setForm(settings);
      setSaveError(null);
      setSaveOk(false);
      setTestResult(null);
    }
    // Only reset drawer feedback when transitioning open state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [open, onClose]);

  if (!open) return null;

  const errors = validateSettings(form);
  const hasErrors = Object.keys(errors).length > 0;

  const setNum = (key: keyof Settings, raw: string) => {
    const val = Number(raw);
    setForm((prev) => ({ ...prev, [key]: Number.isNaN(val) ? 0 : val }));
    setSaveOk(false);
  };

  const setStr = (key: keyof Settings, raw: string) => {
    setForm((prev) => ({ ...prev, [key]: raw }));
    setSaveOk(false);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hasErrors) return;
    setSaving(true);
    setSaveError(null);
    setSaveOk(false);
    try {
      const updated = await api.updateSettings({
        ...form,
        ttl_seconds: Math.round(form.ttl_seconds),
        poll_interval_sec: Math.round(form.poll_interval_sec),
        truth_poll_interval_sec: Math.round(form.truth_poll_interval_sec),
      });
      setForm(updated);
      setSaveOk(true);
      onSaved(updated);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleTestWebhook = async () => {
    if (errors.webhook_url) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.testWebhook({
        webhook_url: form.webhook_url.trim(),
        telegram_bot_token: form.telegram_bot_token.trim(),
        telegram_chat_id: form.telegram_chat_id.trim(),
      });
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        status: 'failed',
        detail: err instanceof Error ? err.message : 'Request failed',
        channels: [],
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Settings">
      {/* Backdrop */}
      <button
        type="button"
        aria-label="Close settings overlay"
        onClick={onClose}
        className="absolute inset-0 bg-black/65 backdrop-blur-[2px]"
      />

      {/* Drawer Panel */}
      <aside className="animate-slide-in relative z-10 flex h-full w-full max-w-md flex-col border-l border-[#27272a] bg-[#0f0f12] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#27272a] px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Scanner &amp; Alert Settings</h2>
            <p className="text-[11px] text-zinc-500">Applied live — no server restart required</p>
          </div>
          <button
            id="close-settings-btn"
            type="button"
            onClick={onClose}
            className="rounded-md border border-[#27272a] bg-[#18181b] p-1.5 text-zinc-400 transition hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSave(e)} className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {/* Group 1: Anomaly Detection */}
          <div className="space-y-3.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
              Stage 1 • Anomaly Detection Thresholds
            </h3>

            <div>
              <label htmlFor="setting-min-usd" className="block text-xs font-medium text-zinc-300">
                Minimum 5m USD Spike
              </label>
              <input
                id="setting-min-usd"
                type="number"
                step="100"
                min="100"
                value={form.min_usd_spike}
                onChange={(e) => setNum('min_usd_spike', e.target.value)}
                className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
              />
              {errors.min_usd_spike ? (
                <p className="mt-1 text-[11px] text-rose-400">{errors.min_usd_spike}</p>
              ) : (
                <p className="mt-1 text-[11px] text-zinc-500">
                  Warmup trigger requires 3x this amount (${(form.min_usd_spike * 3).toLocaleString()}).
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="setting-multiplier" className="block text-xs font-medium text-zinc-300">
                  Volume Multiplier (x)
                </label>
                <input
                  id="setting-multiplier"
                  type="number"
                  step="0.1"
                  min="1"
                  max="100"
                  value={form.volume_multiplier}
                  onChange={(e) => setNum('volume_multiplier', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
                {errors.volume_multiplier && (
                  <p className="mt-1 text-[11px] text-rose-400">{errors.volume_multiplier}</p>
                )}
              </div>

              <div>
                <label htmlFor="setting-imbalance" className="block text-xs font-medium text-zinc-300">
                  Imbalance ({Math.round(form.imbalance_threshold * 100)}%)
                </label>
                <input
                  id="setting-imbalance"
                  type="number"
                  step="0.01"
                  min="0.5"
                  max="1"
                  value={form.imbalance_threshold}
                  onChange={(e) => setNum('imbalance_threshold', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
                {errors.imbalance_threshold && (
                  <p className="mt-1 text-[11px] text-rose-400">{errors.imbalance_threshold}</p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div>
                <label htmlFor="setting-ttl" className="block text-xs font-medium text-zinc-300">
                  TTL (sec)
                </label>
                <input
                  id="setting-ttl"
                  type="number"
                  step="60"
                  min="60"
                  max="86400"
                  value={form.ttl_seconds}
                  onChange={(e) => setNum('ttl_seconds', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-2.5 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
                <p className="mt-1 text-[10px] text-zinc-500">
                  {errors.ttl_seconds || formatDurationHuman(Math.max(0, Math.round(form.ttl_seconds)))}
                </p>
              </div>
              <div>
                <label htmlFor="setting-poll" className="block text-xs font-medium text-zinc-300">
                  Scan (sec)
                </label>
                <input
                  id="setting-poll"
                  type="number"
                  step="5"
                  min="5"
                  max="3600"
                  value={form.poll_interval_sec}
                  onChange={(e) => setNum('poll_interval_sec', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-2.5 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
                <p className="mt-1 text-[10px] text-rose-400">{errors.poll_interval_sec || ''}</p>
              </div>
              <div>
                <label htmlFor="setting-truth-poll" className="block text-xs font-medium text-zinc-300">
                  Feed (sec)
                </label>
                <input
                  id="setting-truth-poll"
                  type="number"
                  step="5"
                  min="5"
                  max="3600"
                  value={form.truth_poll_interval_sec}
                  onChange={(e) => setNum('truth_poll_interval_sec', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-2.5 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
                <p className="mt-1 text-[10px] text-rose-400">{errors.truth_poll_interval_sec || ''}</p>
              </div>
            </div>
          </div>

          {/* Group 2: Truth Social Provider */}
          <div className="space-y-3 border-t border-[#27272a] pt-5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
              Stage 2 • Truth Social Feed Provider
            </h3>
            <div>
              <label htmlFor="setting-truth-url" className="block text-xs font-medium text-zinc-300">
                JSON / RSS / Mastodon / Apify Feed URL
              </label>
              <input
                id="setting-truth-url"
                type="url"
                placeholder="https://example.com/truth-feed.json (leave blank for Simulator)"
                value={form.truth_feed_url}
                onChange={(e) => setStr('truth_feed_url', e.target.value)}
                className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-amber-500/60"
              />
              {errors.truth_feed_url ? (
                <p className="mt-1 text-[11px] text-rose-400">{errors.truth_feed_url}</p>
              ) : (
                <p className="mt-1 text-[11px] text-zinc-500">
                  Leave empty to stay in Simulator Mode for manual pipeline testing.
                </p>
              )}
            </div>
          </div>

          {/* Group 3: Webhooks */}
          <div className="space-y-3 border-t border-[#27272a] pt-5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-300">
              External Alerting Webhooks
            </h3>
            <div>
              <label htmlFor="setting-webhook-url" className="block text-xs font-medium text-zinc-300">
                Discord / Webhook URL
              </label>
              <input
                id="setting-webhook-url"
                type="url"
                placeholder="https://discord.com/api/webhooks/..."
                value={form.webhook_url}
                onChange={(e) => setStr('webhook_url', e.target.value)}
                className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500/60"
              />
              {errors.webhook_url && (
                <p className="mt-1 text-[11px] text-rose-400">{errors.webhook_url}</p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="setting-tg-token" className="block text-xs font-medium text-zinc-300">
                  Telegram Bot Token
                </label>
                <input
                  id="setting-tg-token"
                  type="password"
                  placeholder="Optional"
                  value={form.telegram_bot_token}
                  onChange={(e) => setStr('telegram_bot_token', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500/60"
                />
              </div>
              <div>
                <label htmlFor="setting-tg-chat" className="block text-xs font-medium text-zinc-300">
                  Telegram Chat ID
                </label>
                <input
                  id="setting-tg-chat"
                  type="text"
                  placeholder="Optional"
                  value={form.telegram_chat_id}
                  onChange={(e) => setStr('telegram_chat_id', e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#27272a] bg-[#18181b] px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500/60"
                />
              </div>
            </div>

            <button
              id="test-webhook-btn"
              type="button"
              onClick={() => void handleTestWebhook()}
              disabled={testing || Boolean(errors.webhook_url)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#27272a] bg-[#18181b] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 disabled:opacity-50"
            >
              {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              <span>Test Webhook</span>
            </button>

            {testResult && (
              <div
                className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                  testResult.ok
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : testResult.status === 'skipped'
                      ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{testResult.detail}</span>
              </div>
            )}
          </div>

          {saveError && (
            <div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {saveError}
            </div>
          )}

          {saveOk && (
            <div className="flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>Settings saved and applied live.</span>
            </div>
          )}

          {/* Footer Submit */}
          <div className="sticky bottom-0 -mx-5 flex items-center justify-end gap-2 border-t border-[#27272a] bg-[#0f0f12] px-5 py-3.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[#27272a] bg-transparent px-3 py-2 text-xs font-medium text-zinc-400 transition hover:text-zinc-200"
            >
              Cancel
            </button>
            <button
              id="save-settings-btn"
              type="submit"
              disabled={saving || hasErrors}
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>Save Changes</span>
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
