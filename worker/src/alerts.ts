import { POLYMARKET_EVENT_BASE_URL } from './logic';
import type { AnomalyResponse, PostResponse, Settings, WebhookTestResult } from './types';

function formatUsd(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(amount);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isDiscordWebhook(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.includes('discord.com/api/webhooks') || lower.includes('discordapp.com/api/webhooks');
}

function isTelegramBotUrl(url: string): boolean {
  return url.toLowerCase().startsWith('https://api.telegram.org/bot');
}

async function postJson(url: string, body: unknown, label: string): Promise<{ ok: boolean; detail: string }> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'PolyPulse/1.0',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (resp.ok) {
    return { ok: true, detail: `${label} HTTP ${resp.status}` };
  }
  const text = (await resp.text()).slice(0, 160);
  return { ok: false, detail: `${label} HTTP ${resp.status}: ${text}` };
}

async function dispatch(
  settings: Settings,
  eventName: string,
  discordEmbed: Record<string, unknown>,
  plainText: string,
  telegramHtml: string,
  rawData: unknown,
): Promise<WebhookTestResult> {
  const channels: Array<{ channel: string; ok: boolean; detail: string }> = [];
  const webhookUrl = settings.webhook_url.trim();
  const tgToken = settings.telegram_bot_token.trim();
  const tgChat = settings.telegram_chat_id.trim();

  if (webhookUrl) {
    try {
      if (isDiscordWebhook(webhookUrl)) {
        const res = await postJson(webhookUrl, { username: 'PolyPulse', embeds: [discordEmbed] }, 'Discord');
        channels.push({ channel: 'discord', ...res });
      } else if (isTelegramBotUrl(webhookUrl)) {
        const res = await postJson(
          webhookUrl,
          { text: telegramHtml, parse_mode: 'HTML', disable_web_page_preview: true },
          'Telegram',
        );
        channels.push({ channel: 'telegram_url', ...res });
      } else {
        const res = await postJson(webhookUrl, { event: eventName, text: plainText, data: rawData }, 'Webhook');
        channels.push({ channel: 'webhook', ...res });
      }
    } catch (err) {
      channels.push({
        channel: 'webhook',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (tgToken && tgChat) {
    try {
      const endpoint = `https://api.telegram.org/bot${tgToken}/sendMessage`;
      const res = await postJson(
        endpoint,
        {
          chat_id: tgChat,
          text: telegramHtml,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
        'Telegram',
      );
      channels.push({ channel: 'telegram', ...res });
    } catch (err) {
      channels.push({
        channel: 'telegram',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (channels.length === 0) {
    return {
      ok: false,
      status: 'skipped',
      detail: 'No webhook or Telegram credentials configured',
      channels,
    };
  }

  const okCount = channels.filter((c) => c.ok).length;
  const detail = channels.map((c) => c.detail).join('; ');
  if (okCount === channels.length) {
    return { ok: true, status: 'sent', detail, channels };
  }
  if (okCount > 0) {
    return { ok: true, status: 'partial', detail, channels };
  }
  return { ok: false, status: 'failed', detail, channels };
}

export async function sendStage1Alert(
  anomaly: AnomalyResponse,
  settings: Settings,
): Promise<{ status: string; detail: string }> {
  const isYes = anomaly.side === 'YES';
  const color = isYes ? 0x10b981 : 0xf43f5e;
  const url = anomaly.polymarket_url || `${POLYMARKET_EVENT_BASE_URL}/${anomaly.slug}`;
  const volStr = formatUsd(anomaly.total_vol);
  const multStr = anomaly.warmup_triggered ? 'Warmup (3x+ min)' : `${anomaly.multiplier.toFixed(1)}x avg`;
  const imbPct = (anomaly.imbalance * 100).toFixed(1);
  const simTag = anomaly.is_simulated ? ' [SIM]' : '';

  const embed = {
    title: `Stage 1 ${anomaly.side} SPIKE${simTag}: ${anomaly.question.slice(0, 200)}`,
    url,
    color,
    fields: [
      { name: '5m Volume', value: volStr, inline: true },
      { name: 'Multiplier', value: multStr, inline: true },
      { name: 'Imbalance', value: `${imbPct}% ${anomaly.side}`, inline: true },
      { name: 'YES / NO Split', value: `${formatUsd(anomaly.yes_vol)} / ${formatUsd(anomaly.no_vol)}`, inline: true },
      { name: 'Trades (5m)', value: String(anomaly.trade_count), inline: true },
      { name: 'Market Link', value: `[Open on Polymarket](${url})`, inline: false },
    ],
    footer: { text: 'PolyPulse • Stage 1 Whale Anomaly' },
  };

  const plain = `[Stage 1 ${anomaly.side} SPIKE${simTag}] ${anomaly.question}\n5m Vol: ${volStr} | ${multStr} | ${imbPct}% ${anomaly.side}\n${url}`;
  const tgHtml =
    `<b>${isYes ? '🟢' : '🔴'} Stage 1 ${anomaly.side} SPIKE${escapeHtml(simTag)}</b>\n` +
    `${escapeHtml(anomaly.question)}\n\n` +
    `• <b>5m Volume:</b> ${escapeHtml(volStr)}\n` +
    `• <b>Baseline:</b> ${escapeHtml(multStr)}\n` +
    `• <b>Imbalance:</b> ${imbPct}% ${anomaly.side}\n` +
    `• <a href="${escapeHtml(url)}">View on Polymarket</a>`;

  const res = await dispatch(settings, 'stage1_anomaly', embed, plain, tgHtml, anomaly);
  return { status: res.status, detail: res.detail };
}

export async function sendStage2Alert(
  post: PostResponse,
  settings: Settings,
): Promise<{ status: string; detail: string }> {
  const confidence = post.confidence || 'MEDIUM';
  const simTag = post.is_simulated ? ' [SIM]' : '';
  const correlated = post.correlated_anomalies.slice(0, 5);
  const kwText = post.matched_keywords.length > 0 ? post.matched_keywords.join(', ') : 'Time-window correlation';

  const marketLinesMd = correlated.map((c) => {
    const link = c.polymarket_url || `${POLYMARKET_EVENT_BASE_URL}/${c.slug}`;
    return `• **[${c.side}]** [${c.question.slice(0, 90)}](${link}) (${formatUsd(c.total_vol)})`;
  });
  const marketLinesHtml = correlated.map((c) => {
    const link = c.polymarket_url || `${POLYMARKET_EVENT_BASE_URL}/${c.slug}`;
    return `• <b>[${c.side}]</b> <a href="${escapeHtml(link)}">${escapeHtml(c.question.slice(0, 90))}</a> (${escapeHtml(formatUsd(c.total_vol))})`;
  });

  const embed = {
    title: `Stage 2 CORRELATED ALERT (${confidence})${simTag}`,
    description: `**${post.author}:** ${post.content.slice(0, 400)}`,
    color: 0xf59e0b,
    fields: [
      { name: 'Confidence', value: confidence, inline: true },
      { name: 'Matched Keywords', value: kwText, inline: true },
      { name: 'Linked Polymarket Spikes', value: marketLinesMd.join('\n') || 'None', inline: false },
    ],
    footer: { text: 'PolyPulse • Stage 2 Truth Social Correlation' },
  };

  const plain =
    `[Stage 2 CORRELATED ALERT - ${confidence}${simTag}] ${post.author}: ${post.content}\n` +
    `Keywords: ${kwText}\n` +
    correlated
      .map((c) => `- [${c.side}] ${c.question} (${c.polymarket_url || `${POLYMARKET_EVENT_BASE_URL}/${c.slug}`})`)
      .join('\n');

  const tgHtml =
    `<b>🟠 Stage 2 CORRELATED ALERT (${escapeHtml(confidence)})${escapeHtml(simTag)}</b>\n` +
    `<b>${escapeHtml(post.author)}:</b> ${escapeHtml(post.content.slice(0, 500))}\n\n` +
    `• <b>Keywords:</b> ${escapeHtml(kwText)}\n` +
    `<b>Linked Spikes:</b>\n${marketLinesHtml.join('\n') || 'None'}`;

  const res = await dispatch(settings, 'stage2_correlation', embed, plain, tgHtml, post);
  return { status: res.status, detail: res.detail };
}

export async function sendTestWebhook(settings: Settings): Promise<WebhookTestResult> {
  const embed = {
    title: 'PolyPulse Webhook Test',
    description: 'Your PolyPulse alert channel is connected and ready for Stage 1 & Stage 2 notifications.',
    color: 0x10b981,
    fields: [
      { name: 'Stage 1 Threshold', value: formatUsd(settings.min_usd_spike), inline: true },
      { name: 'Multiplier', value: `${settings.volume_multiplier.toFixed(1)}x`, inline: true },
      { name: 'Imbalance', value: `${Math.round(settings.imbalance_threshold * 100)}%`, inline: true },
    ],
    footer: { text: 'PolyPulse • Diagnostics' },
  };
  const plain = 'PolyPulse Webhook Test: Notifications are configured correctly.';
  const tgHtml =
    '<b>✅ PolyPulse Webhook Test</b>\n' +
    'Your PolyPulse alert channel is connected and ready for Stage 1 &amp; Stage 2 notifications.';

  return dispatch(settings, 'webhook_test', embed, plain, tgHtml, { test: true });
}
