from __future__ import annotations

import html
import logging
from typing import Any

import httpx

from config import POLYMARKET_EVENT_BASE_URL
from models import SettingsModel

logger = logging.getLogger(__name__)


def _format_usd(amount: float) -> str:
    return f"${amount:,.0f}"


def _is_discord_webhook(url: str) -> bool:
    lower = url.lower()
    return "discord.com/api/webhooks" in lower or "discordapp.com/api/webhooks" in lower


def _is_telegram_bot_url(url: str) -> bool:
    return url.lower().startswith("https://api.telegram.org/bot")


class AlertService:
    """Dispatches optional Discord, Telegram, or generic JSON webhook notifications."""

    def __init__(self, timeout: float = 10.0) -> None:
        self._client = httpx.AsyncClient(timeout=timeout, headers={"User-Agent": "PolyPulse/1.0"})

    async def close(self) -> None:
        await self._client.aclose()

    async def _post_discord(self, url: str, embed: dict[str, Any], content: str | None = None) -> tuple[bool, str]:
        payload: dict[str, Any] = {"username": "PolyPulse", "embeds": [embed]}
        if content:
            payload["content"] = content
        resp = await self._client.post(url, json=payload)
        if 200 <= resp.status_code < 300:
            return True, f"Discord HTTP {resp.status_code}"
        return False, f"Discord HTTP {resp.status_code}: {resp.text[:160]}"

    async def _post_telegram(
        self,
        bot_token: str,
        chat_id: str,
        message_html: str,
    ) -> tuple[bool, str]:
        endpoint = f"https://api.telegram.org/bot{bot_token}/sendMessage"
        payload = {
            "chat_id": chat_id,
            "text": message_html,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        resp = await self._client.post(endpoint, json=payload)
        if 200 <= resp.status_code < 300:
            return True, f"Telegram HTTP {resp.status_code}"
        return False, f"Telegram HTTP {resp.status_code}: {resp.text[:160]}"

    async def _post_telegram_raw_url(self, url: str, message_html: str) -> tuple[bool, str]:
        payload = {
            "text": message_html,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        resp = await self._client.post(url, json=payload)
        if 200 <= resp.status_code < 300:
            return True, f"Telegram HTTP {resp.status_code}"
        return False, f"Telegram HTTP {resp.status_code}: {resp.text[:160]}"

    async def _post_generic(self, url: str, event: str, text: str, data: dict[str, Any]) -> tuple[bool, str]:
        resp = await self._client.post(url, json={"event": event, "text": text, "data": data})
        if 200 <= resp.status_code < 300:
            return True, f"Webhook HTTP {resp.status_code}"
        return False, f"Webhook HTTP {resp.status_code}: {resp.text[:160]}"

    async def _dispatch(
        self,
        settings: SettingsModel,
        event_name: str,
        discord_embed: dict[str, Any],
        plain_text: str,
        telegram_html: str,
        raw_data: dict[str, Any],
    ) -> tuple[str, str, list[dict[str, Any]]]:
        channels: list[dict[str, Any]] = []
        webhook_url = (settings.webhook_url or "").strip()
        tg_token = (settings.telegram_bot_token or "").strip()
        tg_chat = (settings.telegram_chat_id or "").strip()

        if webhook_url:
            try:
                if _is_discord_webhook(webhook_url):
                    ok, detail = await self._post_discord(webhook_url, discord_embed)
                    channels.append({"channel": "discord", "ok": ok, "detail": detail})
                elif _is_telegram_bot_url(webhook_url):
                    ok, detail = await self._post_telegram_raw_url(webhook_url, telegram_html)
                    channels.append({"channel": "telegram_url", "ok": ok, "detail": detail})
                else:
                    ok, detail = await self._post_generic(webhook_url, event_name, plain_text, raw_data)
                    channels.append({"channel": "webhook", "ok": ok, "detail": detail})
            except Exception as exc:
                logger.warning("Webhook dispatch failed: %s", exc)
                channels.append({"channel": "webhook", "ok": False, "detail": str(exc)})

        if tg_token and tg_chat:
            try:
                ok, detail = await self._post_telegram(tg_token, tg_chat, telegram_html)
                channels.append({"channel": "telegram", "ok": ok, "detail": detail})
            except Exception as exc:
                logger.warning("Telegram dispatch failed: %s", exc)
                channels.append({"channel": "telegram", "ok": False, "detail": str(exc)})

        if not channels:
            return "skipped", "No webhook or Telegram credentials configured", channels

        succeeded = sum(1 for c in channels if c["ok"])
        if succeeded == len(channels):
            return "sent", "; ".join(c["detail"] for c in channels), channels
        if succeeded > 0:
            return "partial", "; ".join(c["detail"] for c in channels), channels
        return "failed", "; ".join(c["detail"] for c in channels), channels

    async def send_stage1_alert(self, anomaly: dict[str, Any], settings: SettingsModel) -> tuple[str, str]:
        side = anomaly["side"]
        is_yes = side == "YES"
        color = 0x10B981 if is_yes else 0xF43F5E
        slug = anomaly["slug"]
        url = anomaly.get("polymarket_url") or f"{POLYMARKET_EVENT_BASE_URL}/{slug}"
        question = anomaly["question"]
        vol_str = _format_usd(float(anomaly["total_vol"]))
        mult = float(anomaly.get("multiplier", 0.0))
        mult_str = f"{mult:.1f}x avg" if not anomaly.get("warmup_triggered") else "Warmup (3x+ min)"
        imb_pct = float(anomaly["imbalance"]) * 100.0
        sim_tag = " [SIM]" if anomaly.get("is_simulated") else ""

        embed = {
            "title": f"Stage 1 {side} SPIKE{sim_tag}: {question[:200]}",
            "url": url,
            "color": color,
            "fields": [
                {"name": "5m Volume", "value": vol_str, "inline": True},
                {"name": "Multiplier", "value": mult_str, "inline": True},
                {"name": "Imbalance", "value": f"{imb_pct:.1f}% {side}", "inline": True},
                {"name": "YES / NO Split", "value": f"{_format_usd(float(anomaly['yes_vol']))} / {_format_usd(float(anomaly['no_vol']))}", "inline": True},
                {"name": "Trades (5m)", "value": str(anomaly.get("trade_count", 0)), "inline": True},
                {"name": "Market Link", "value": f"[Open on Polymarket]({url})", "inline": False},
            ],
            "footer": {"text": "PolyPulse • Stage 1 Whale Anomaly"},
        }

        plain = (
            f"[Stage 1 {side} SPIKE{sim_tag}] {question}\n"
            f"5m Vol: {vol_str} | {mult_str} | {imb_pct:.1f}% {side}\n"
            f"{url}"
        )
        tg_html = (
            f"<b>{'🟢' if is_yes else '🔴'} Stage 1 {side} SPIKE{html.escape(sim_tag)}</b>\n"
            f"{html.escape(question)}\n\n"
            f"• <b>5m Volume:</b> {html.escape(vol_str)}\n"
            f"• <b>Baseline:</b> {html.escape(mult_str)}\n"
            f"• <b>Imbalance:</b> {imb_pct:.1f}% {side}\n"
            f"• <a href=\"{html.escape(url)}\">View on Polymarket</a>"
        )

        status, detail, _ = await self._dispatch(settings, "stage1_anomaly", embed, plain, tg_html, anomaly)
        return status, detail

    async def send_stage2_alert(self, post: dict[str, Any], settings: SettingsModel) -> tuple[str, str]:
        confidence = post.get("confidence") or "MEDIUM"
        author = post.get("author", "@realDonaldTrump")
        content = post.get("content", "")
        correlated = post.get("correlated_anomalies") or []
        keywords = post.get("matched_keywords") or []
        sim_tag = " [SIM]" if post.get("is_simulated") else ""

        market_lines_md = [
            f"• **[{c['side']}]** [{c['question'][:90]}]({c.get('polymarket_url') or f'{POLYMARKET_EVENT_BASE_URL}/{c['slug']}'}) ({_format_usd(float(c['total_vol']))})"
            for c in correlated[:5]
        ]
        market_lines_html = [
            f"• <b>[{c['side']}]</b> <a href=\"{html.escape(c.get('polymarket_url') or f'{POLYMARKET_EVENT_BASE_URL}/{c['slug']}')}\">{html.escape(c['question'][:90])}</a> ({html.escape(_format_usd(float(c['total_vol'])))})"
            for c in correlated[:5]
        ]

        embed = {
            "title": f"Stage 2 CORRELATED ALERT ({confidence}){sim_tag}",
            "description": f"**{author}:** {content[:400]}",
            "color": 0xF59E0B,
            "fields": [
                {"name": "Confidence", "value": confidence, "inline": True},
                {"name": "Matched Keywords", "value": ", ".join(keywords) if keywords else "Time-window correlation", "inline": True},
                {"name": "Linked Polymarket Spikes", "value": "\n".join(market_lines_md) or "None", "inline": False},
            ],
            "footer": {"text": "PolyPulse • Stage 2 Truth Social Correlation"},
        }

        plain = (
            f"[Stage 2 CORRELATED ALERT - {confidence}{sim_tag}] {author}: {content}\n"
            f"Keywords: {', '.join(keywords) if keywords else 'time-only'}\n"
            + "\n".join(
                f"- [{c['side']}] {c['question']} ({c.get('polymarket_url') or f'{POLYMARKET_EVENT_BASE_URL}/{c['slug']}'})"
                for c in correlated[:5]
            )
        )
        tg_html = (
            f"<b>🟠 Stage 2 CORRELATED ALERT ({html.escape(confidence)}){html.escape(sim_tag)}</b>\n"
            f"<b>{html.escape(author)}:</b> {html.escape(content[:500])}\n\n"
            f"• <b>Keywords:</b> {html.escape(', '.join(keywords) if keywords else 'Time-window correlation')}\n"
            f"<b>Linked Spikes:</b>\n"
            + ("\n".join(market_lines_html) or "None")
        )

        status, detail, _ = await self._dispatch(settings, "stage2_correlation", embed, plain, tg_html, post)
        return status, detail

    async def send_test_webhook(self, settings: SettingsModel) -> dict[str, Any]:
        embed = {
            "title": "PolyPulse Webhook Test",
            "description": "Your PolyPulse alert channel is connected and ready for Stage 1 & Stage 2 notifications.",
            "color": 0x10B981,
            "fields": [
                {"name": "Stage 1 Threshold", "value": _format_usd(settings.min_usd_spike), "inline": True},
                {"name": "Multiplier", "value": f"{settings.volume_multiplier:.1f}x", "inline": True},
                {"name": "Imbalance", "value": f"{settings.imbalance_threshold * 100:.0f}%", "inline": True},
            ],
            "footer": {"text": "PolyPulse • Diagnostics"},
        }
        plain = "PolyPulse Webhook Test: Notifications are configured correctly."
        tg_html = (
            "<b>✅ PolyPulse Webhook Test</b>\n"
            "Your PolyPulse alert channel is connected and ready for Stage 1 &amp; Stage 2 notifications."
        )
        status, detail, channels = await self._dispatch(
            settings,
            "webhook_test",
            embed,
            plain,
            tg_html,
            {"test": True},
        )
        return {
            "ok": status in {"sent", "partial"},
            "status": status,
            "detail": detail,
            "channels": channels,
        }
