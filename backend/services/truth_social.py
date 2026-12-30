from __future__ import annotations

import asyncio
import email.utils
import html
import logging
import random
import re
import time
import xml.etree.ElementTree as ET
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal

import httpx

from database import Database
from models import SettingsModel
from services.alerts import AlertService
from ws_manager import ConnectionManager

logger = logging.getLogger(__name__)

TAG_RE = re.compile(r"<[^>]+>")
TOKEN_RE = re.compile(r"[a-zA-Z0-9]+")

SHORT_KEEP_TOKENS = {
    "us", "uk", "eu", "un", "ai", "fed", "gdp", "cpi", "gop", "sec",
    "btc", "eth", "sol", "xrp", "oil", "war", "tax", "fda", "doj", "fbi", "irs", "usa",
}

STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "have", "will", "would",
    "could", "should", "what", "when", "where", "which", "who", "how", "into",
    "over", "under", "more", "less", "than", "then", "also", "just", "very",
    "been", "being", "were", "are", "was", "has", "had", "not", "but", "all",
    "any", "our", "your", "their", "they", "them", "his", "her", "its", "out",
    "about", "after", "before", "during", "between", "through", "again", "next",
    "last", "first", "win", "does", "did", "make", "made", "take", "gets", "get",
    "year", "month", "week", "day", "today", "now", "market", "yes", "new", "end",
    "2025", "2026", "2027", "2028", "2029", "2030", "january", "february", "march",
    "april", "june", "july", "august", "september", "october", "november", "december",
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    "bps", "above", "below", "hit", "reach", "price", "percent",
}


def strip_html(raw: str) -> str:
    text = TAG_RE.sub(" ", raw or "")
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def _parse_timestamp(value: Any) -> float:
    if value is None:
        return time.time()
    if isinstance(value, (int, float)):
        # Convert milliseconds to seconds if clearly ms
        return float(value) / 1000.0 if value > 10_000_000_000 else float(value)
    text = str(value).strip()
    if not text:
        return time.time()
    if text.isdigit():
        num = float(text)
        return num / 1000.0 if num > 10_000_000_000 else num
    try:
        iso = text.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except (TypeError, ValueError):
        return time.time()


def extract_keywords(text: str) -> list[str]:
    tokens = [t.lower() for t in TOKEN_RE.findall(text or "")]
    result: list[str] = []
    seen: set[str] = set()
    for tok in tokens:
        if tok in STOPWORDS or tok in seen:
            continue
        if len(tok) >= 4 or tok in SHORT_KEEP_TOKENS:
            seen.add(tok)
            result.append(tok)
    return result


def compute_keyword_overlap(post_text: str, market_question: str) -> list[str]:
    """Returns matched significant keywords using exact match or 5+ char prefix stems."""
    post_kw = extract_keywords(post_text)
    q_kw = extract_keywords(market_question)
    if not post_kw or not q_kw:
        return []

    post_set = set(post_kw)
    matches: list[str] = []
    seen: set[str] = set()

    for q_word in q_kw:
        if q_word in post_set and q_word not in seen:
            seen.add(q_word)
            matches.append(q_word)
            continue
        if len(q_word) >= 5:
            q_stem = q_word[:5]
            for p_word in post_kw:
                if len(p_word) >= 5 and p_word[:5] == q_stem and q_word not in seen:
                    seen.add(q_word)
                    matches.append(q_word)
                    break
    return matches


@dataclass
class SocialPost:
    external_id: str
    author: str
    content: str
    url: str | None
    published_at: float
    source: str


def parse_feed_payload(raw_text: str, content_type: str = "") -> list[SocialPost]:
    """Parses RSS 2.0, Atom XML, Mastodon API JSON, Apify JSON, or generic JSON feeds."""
    stripped = (raw_text or "").strip()
    if not stripped:
        return []

    if stripped.startswith("<") or "xml" in content_type.lower() or "rss" in content_type.lower():
        return _parse_xml_feed(stripped)

    import json

    data = json.loads(stripped)
    items: list[Any]
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        for key in ("items", "data", "posts", "statuses", "results"):
            if isinstance(data.get(key), list):
                items = data[key]
                break
        else:
            items = [data]
    else:
        return []

    posts: list[SocialPost] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        raw_content = item.get("content") or item.get("text") or item.get("body") or item.get("title") or ""
        clean_content = strip_html(str(raw_content))
        if not clean_content:
            continue

        account = item.get("account") if isinstance(item.get("account"), dict) else {}
        author_raw = (
            account.get("acct")
            or account.get("username")
            or item.get("author")
            or item.get("username")
            or item.get("handle")
            or "@realDonaldTrump"
        )
        author = str(author_raw)
        if not author.startswith("@"):
            author = f"@{author}"

        url_raw = item.get("url") or item.get("link") or item.get("uri")
        url = str(url_raw).strip() if url_raw else None

        ext_raw = item.get("id") or item.get("guid") or url or f"{author}:{clean_content[:64]}"
        pub_raw = (
            item.get("created_at")
            or item.get("createdAt")
            or item.get("published_at")
            or item.get("timestamp")
            or item.get("pubDate")
        )
        posts.append(
            SocialPost(
                external_id=str(ext_raw),
                author=author,
                content=clean_content,
                url=url,
                published_at=_parse_timestamp(pub_raw),
                source="feed",
            )
        )
    return posts


def _parse_xml_feed(xml_text: str) -> list[SocialPost]:
    root = ET.fromstring(xml_text)
    posts: list[SocialPost] = []

    def local_name(tag: str) -> str:
        return tag.split("}", 1)[-1].lower() if "}" in tag else tag.lower()

    def child_text(node: ET.Element, *names: str) -> str:
        wanted = {n.lower() for n in names}
        for child in node:
            if local_name(child.tag) in wanted and child.text:
                return child.text.strip()
        return ""

    root_name = local_name(root.tag)
    if root_name == "feed":
        entries = [el for el in root if local_name(el.tag) == "entry"]
        feed_author = "@realDonaldTrump"
        for child in root:
            if local_name(child.tag) == "title" and child.text:
                feed_author = child.text.strip()
                break
        for entry in entries:
            raw_content = child_text(entry, "content", "summary", "title")
            clean = strip_html(raw_content)
            if not clean:
                continue
            link = ""
            for child in entry:
                if local_name(child.tag) == "link":
                    link = child.attrib.get("href") or (child.text or "").strip()
                    if link:
                        break
            ext_id = child_text(entry, "id") or link or clean[:64]
            pub = child_text(entry, "published", "updated")
            posts.append(
                SocialPost(
                    external_id=ext_id,
                    author=feed_author if feed_author.startswith("@") else f"@{feed_author}",
                    content=clean,
                    url=link or None,
                    published_at=_parse_timestamp(pub),
                    source="feed",
                )
            )
    else:
        channel = next((el for el in root if local_name(el.tag) == "channel"), root)
        for item in [el for el in channel if local_name(el.tag) == "item"]:
            raw_content = child_text(item, "description", "encoded", "title")
            clean = strip_html(raw_content)
            if not clean:
                continue
            link = child_text(item, "link")
            ext_id = child_text(item, "guid") or link or clean[:64]
            pub = child_text(item, "pubDate", "date")
            author = child_text(item, "author", "creator") or "@realDonaldTrump"
            posts.append(
                SocialPost(
                    external_id=ext_id,
                    author=author if author.startswith("@") else f"@{author}",
                    content=clean,
                    url=link or None,
                    published_at=_parse_timestamp(pub),
                    source="feed",
                )
            )
    return posts


class BaseSocialProvider(ABC):
    """Pluggable provider interface for Truth Social ingestion."""

    @abstractmethod
    async def fetch_new_posts(self) -> list[SocialPost]:
        raise NotImplementedError


class ConfigurableFeedProvider(BaseSocialProvider):
    """Polls a user-configured JSON, Mastodon-compatible, Apify, or RSS/Atom feed URL."""

    def __init__(self, feed_url: str, timeout: float = 15.0) -> None:
        self.feed_url = feed_url.strip()
        self._timeout = timeout
        self._client = httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=True,
            headers={"User-Agent": "PolyPulse/1.0"},
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def fetch_new_posts(self) -> list[SocialPost]:
        if not self.feed_url:
            return []
        resp = await self._client.get(self.feed_url)
        resp.raise_for_status()
        content_type = resp.headers.get("content-type", "")
        return parse_feed_payload(resp.text, content_type=content_type)


class SimulatorSocialProvider(BaseSocialProvider):
    """Generates realistic synthetic Truth Social posts for end-to-end pipeline testing."""

    GENERIC_POSTS = [
        "Great crowds tonight across the country — energy has NEVER been higher! Big week ahead for American jobs and manufacturing.",
        "Just wrapped up a tremendous meeting with top business leaders. Announcements coming VERY soon!",
        "The mainstream media refuses to report the real numbers. We are moving faster than anyone thought possible!",
        "Thank you to all the patriots standing strong. America is coming back bigger, stronger, and wealthier than ever!",
    ]

    def build_post(
        self,
        active_anomalies: list[dict[str, Any]],
        match_active: bool = True,
        content: str | None = None,
        author: str | None = None,
    ) -> SocialPost:
        handle = (author or "@realDonaldTrump").strip()
        if not handle.startswith("@"):
            handle = f"@{handle}"

        now = time.time()
        ext_id = f"sim_{int(now * 1000)}_{random.randint(100, 999)}"

        if content and content.strip():
            body = content.strip()
        elif match_active and active_anomalies:
            target = active_anomalies[0]
            keywords = extract_keywords(target["question"])[:3]
            kw_phrase = " ".join(k.upper() if k in SHORT_KEEP_TOKENS else k.title() for k in keywords) or "this issue"
            templates = [
                f"BREAKING: Major developments unfolding on {kw_phrase} right now! Big announcement coming from the White House very shortly. STAY TUNED!",
                f"Just spoke with key officials about {kw_phrase}. We are taking decisive action — nobody has ever seen anything like it!",
                f"People are asking about {kw_phrase}. The decision is practically made and it is going to be HUGE for America!",
            ]
            body = random.choice(templates)
        else:
            body = random.choice(self.GENERIC_POSTS)

        return SocialPost(
            external_id=ext_id,
            author=handle,
            content=body,
            url=f"https://truthsocial.com/{handle.lstrip('@')}/posts/{random.randint(110000000000000000, 119999999999999999)}",
            published_at=now,
            source="simulator",
        )

    async def fetch_new_posts(self) -> list[SocialPost]:
        return [self.build_post([])]


class TruthSocialWatcher:
    """Monitors Truth Social posts and runs Stage 2 correlation against active Stage 1 anomalies."""

    def __init__(
        self,
        db: Database,
        ws_manager: ConnectionManager,
        alert_service: AlertService,
    ) -> None:
        self.db = db
        self.ws_manager = ws_manager
        self.alert_service = alert_service
        self.simulator = SimulatorSocialProvider()
        self._feed_provider: ConfigurableFeedProvider | None = None
        self._feed_url: str = ""
        self._wake_event = asyncio.Event()
        self._stop = False
        self._bg_tasks: set[asyncio.Task[Any]] = set()

        self.last_check_at: float | None = None
        self.last_error: str | None = None

    def wake(self) -> None:
        self._wake_event.set()

    def stop(self) -> None:
        self._stop = True
        self._wake_event.set()

    async def close(self) -> None:
        for task in list(self._bg_tasks):
            task.cancel()
        if self._bg_tasks:
            await asyncio.gather(*self._bg_tasks, return_exceptions=True)
        if self._feed_provider is not None:
            await self._feed_provider.close()
            self._feed_provider = None

    def _spawn_background(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def _get_feed_provider(self, url: str) -> ConfigurableFeedProvider:
        if self._feed_provider is None or self._feed_url != url:
            if self._feed_provider is not None:
                await self._feed_provider.close()
            self._feed_provider = ConfigurableFeedProvider(url)
            self._feed_url = url
        return self._feed_provider

    async def _dispatch_stage2_alert(self, post: dict[str, Any], alert_id: str, settings: SettingsModel) -> None:
        status, _detail = await self.alert_service.send_stage2_alert(post, settings)
        await self.db.update_alert_status(alert_id, status)

    async def process_post(self, post: SocialPost, is_simulated: bool = False) -> dict[str, Any] | None:
        if await self.db.post_exists(post.external_id):
            return None

        now = time.time()
        settings = await self.db.get_settings()
        active_anomalies = await self.db.get_active_anomalies(now)

        correlations: list[dict[str, Any]] = []
        for anom in active_anomalies:
            matched = compute_keyword_overlap(post.content, anom["question"])
            confidence: Literal["HIGH", "MEDIUM"] = "HIGH" if matched else "MEDIUM"
            correlations.append(
                {
                    "anomaly_id": anom["id"],
                    "confidence": confidence,
                    "matched_keywords": matched,
                }
            )

        saved = await self.db.insert_post_with_correlations(
            post={
                "external_id": post.external_id,
                "author": post.author,
                "content": post.content,
                "url": post.url,
                "source": post.source,
                "published_at": post.published_at,
                "received_at": now,
                "is_simulated": is_simulated,
            },
            correlations=correlations,
        )

        if saved["is_correlated"]:
            conf = saved["confidence"] or "MEDIUM"
            linked_count = len(saved["correlated_anomalies"])
            alert_id = await self.db.insert_alert_history(
                stage=2,
                ref_id=saved["id"],
                title=f"Stage 2 Correlated Alert ({conf})",
                summary=f"{post.author} correlated with {linked_count} active spike(s)",
                webhook_status="pending",
            )
            self._spawn_background(self._dispatch_stage2_alert(saved, alert_id, settings))
            logger.info(
                "Stage 2 correlated alert (%s): %s linked to %d active spike(s)",
                conf,
                post.author,
                linked_count,
            )

        await self.ws_manager.broadcast("post_received", saved)
        return saved

    async def poll_once(self) -> int:
        settings = await self.db.get_settings()
        feed_url = settings.truth_feed_url.strip()
        self.last_check_at = time.time()

        if not feed_url:
            self.last_error = None
            return 0

        try:
            provider = await self._get_feed_provider(feed_url)
            posts = await provider.fetch_new_posts()
            ingested = 0
            # Process oldest-first so chronological feed stays natural
            for post in reversed(posts[:25]):
                saved = await self.process_post(post, is_simulated=False)
                if saved is not None:
                    ingested += 1
            self.last_error = None
            return ingested
        except Exception as exc:
            self.last_error = str(exc)
            logger.warning("Truth Social feed poll failed: %s", exc)
            return 0

    async def get_status(self) -> dict[str, Any]:
        settings = await self.db.get_settings()
        has_url = bool(settings.truth_feed_url.strip())
        posts_count = await self.db.count_posts()
        if not has_url:
            mode: Literal["feed", "simulator"] = "simulator"
            status: Literal["active", "simulator", "error", "idle"] = "simulator"
        elif self.last_error:
            mode = "feed"
            status = "error"
        else:
            mode = "feed"
            status = "active"

        return {
            "mode": mode,
            "status": status,
            "feed_url_configured": has_url,
            "last_check_at": self.last_check_at,
            "last_error": self.last_error,
            "posts_count": posts_count,
        }

    async def run_loop(self, status_provider: Any) -> None:
        logger.info("Starting Truth Social watcher loop")
        while not self._stop:
            await self.poll_once()
            snapshot = await status_provider()
            await self.ws_manager.broadcast("scanner_status", snapshot)

            settings = await self.db.get_settings()
            wait_sec = max(5, settings.truth_poll_interval_sec)
            self._wake_event.clear()
            try:
                await asyncio.wait_for(self._wake_event.wait(), timeout=wait_sec)
            except asyncio.TimeoutError:
                continue

    async def simulate_post(
        self,
        content: str | None = None,
        author: str | None = None,
        match_active: bool = True,
    ) -> dict[str, Any]:
        active = await self.db.get_active_anomalies()
        post = self.simulator.build_post(
            active_anomalies=active,
            match_active=match_active,
            content=content,
            author=author,
        )
        saved = await self.process_post(post, is_simulated=True)
        assert saved is not None
        return saved
