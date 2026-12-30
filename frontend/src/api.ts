import type {
  Anomaly,
  AnomalySide,
  BacktestRequest,
  BacktestResponse,
  ScannerStatus,
  Settings,
  SocialPost,
  WebhookTestResult,
} from './types';

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
    ...options,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) {
        detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
      }
    } catch {
      // ignore parse errors
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getStatus: () => requestJson<ScannerStatus>('/api/status'),
  getAnomalies: (activeOnly = false, limit = 100) =>
    requestJson<Anomaly[]>(`/api/anomalies?active_only=${activeOnly}&limit=${limit}`),
  getPosts: (correlatedOnly = false, limit = 100) =>
    requestJson<SocialPost[]>(`/api/posts?correlated_only=${correlatedOnly}&limit=${limit}`),
  getSettings: () => requestJson<Settings>('/api/settings'),
  updateSettings: (payload: Partial<Settings>) =>
    requestJson<Settings>('/api/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testWebhook: (payload: {
    webhook_url: string;
    telegram_bot_token: string;
    telegram_chat_id: string;
  }) =>
    requestJson<WebhookTestResult>('/api/settings/test-webhook', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runBacktest: (payload: BacktestRequest) =>
    requestJson<BacktestResponse>('/api/backtest', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  simulateAnomaly: (side?: AnomalySide) =>
    requestJson<Anomaly>('/api/simulate/anomaly', {
      method: 'POST',
      body: JSON.stringify(side ? { side } : {}),
    }),
  simulatePost: (matchActive: boolean) =>
    requestJson<SocialPost>('/api/simulate/post', {
      method: 'POST',
      body: JSON.stringify({ match_active: matchActive }),
    }),
};

export function getWebSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}
