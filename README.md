# PolyPulse

**Real-Time Polymarket Whale Anomaly & Truth Social Correlation Dashboard**

PolyPulse monitors active, liquid Polymarket prediction markets using Polymarket's public read-only APIs (**no API keys required**), detects sudden one-sided 5-minute volume spikes ("whale anomalies"), and correlates them against incoming Truth Social posts over a live WebSocket terminal.

---

## Architecture

```mermaid
flowchart LR
  Gamma["Polymarket Gamma API\n(Top 50 Active Markets)"] --> Scanner["PolymarketScanner\n(Rolling 5m Baselines)"]
  DataV2["Polymarket Data API v2\n(/v2/trades?condition=...)"] --> Scanner
  Scanner -->|"Stage 1 Anomaly\n(TTL Watchlist)"| DB[("SQLite (WAL)\naiosqlite")]
  Feed["Truth Social Feed\n(RSS / Mastodon / JSON / Simulator)"] --> Watcher["TruthSocialWatcher\n(BaseSocialProvider)"]
  Watcher -->|"Stage 2 Correlation\n(HIGH keyword / MEDIUM time)"| DB
  DB --> API["FastAPI REST + WS /ws"]
  API --> Alerts["Discord / Telegram /\nGeneric Webhooks"]
  API --> UI["React + Vite + Tailwind\nDark-Mode Terminal"]
```

### Stage 1: Polymarket Whale Anomaly Detection
Uses Polymarket's current public APIs:
- **Gamma API:** `GET https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=50`
- **Data API v2:** `GET https://data-api.polymarket.com/v2/trades?condition={conditionId}&limit=100&taker_only=true` (replaces retired v1 `/trades?market=...`)

For every tracked market, PolyPulse maintains rolling 5-minute volume windows (`yes_vol`, `no_vol`, `total_vol`, `imbalance = |yes_vol - no_vol| / total_vol`). Trade notional in USD is calculated as `size * price`, mapping `BUY YES` / `SELL NO` to **YES pressure** and `BUY NO` / `SELL YES` to **NO pressure**.

A **Stage 1 Anomaly** fires when all three conditions hold:
1. `total_vol >= min_usd_spike` (default: `$10,000`)
2. `total_vol >= rolling_avg * volume_multiplier` (default: `4.0x`, or `3 * min_usd_spike` while the baseline is still warming up)
3. `imbalance >= imbalance_threshold` (default: `0.75` — 75%+ on one side)

Anomalies are persisted in SQLite with a configurable TTL (`ttl_seconds`, default `7200` / 2 hours) and deduplicated per active market window.

### Stage 2: Truth Social Correlation
Implements a pluggable `BaseSocialProvider` adapter with two built-in providers:
1. **Configurable Feed Provider:** Polls any JSON, Mastodon-compatible, Apify dataset, or RSS/Atom feed URL every `15s` (set via `.env` or live in the Settings drawer).
2. **Simulator / Mock Mode:** Built-in test triggers in the dashboard (`Test Pipeline`) to fire realistic whale spikes and Truth Social posts end-to-end.

Whenever a new post arrives while active Stage 1 anomalies exist, PolyPulse creates a **Stage 2 Correlated Alert** linking the post to every non-expired spike and assigns:
- **`HIGH` confidence** when extracted post keywords match the market question (exact token or 5-char stem match)
- **`MEDIUM` confidence** when correlated strictly by the active time window

---

## Quick Start

### 1. Configure Environment (optional)
```bash
cp .env.example .env
```
All thresholds, feed URLs, and webhooks can also be updated live in the dashboard's **Settings** drawer without restarting the server.

### 2. Run Backend (FastAPI + Scanners)
```bash
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && .venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000 --reload
```

### 3. Run Frontend (Vite Dev Server)
In a second terminal:
```bash
cd frontend && npm install && npm run dev
```
Open `http://localhost:5173`. Vite proxies `/api` and `/ws` directly to `http://127.0.0.1:8000`.

### Single-Server Production Mode
Build the frontend once and FastAPI serves both the API/WebSocket and the compiled React dashboard on port `8000`:
```bash
cd frontend && npm install && npm run build && cd ../backend && .venv/bin/uvicorn main:app --host 0.0.0.0 --port 8000
```
Then open `http://localhost:8000`.

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8000` | Backend HTTP/WS port |
| `DATABASE_PATH` | `./polypulse.db` | SQLite database file path (resolved relative to `backend/` if relative) |
| `MIN_USD_SPIKE` | `10000` | Minimum 5-minute USD volume to trigger Stage 1 |
| `VOLUME_MULTIPLIER` | `4.0` | Required multiplier over rolling 5m average |
| `IMBALANCE_THRESHOLD` | `0.75` | Minimum directional imbalance ratio (`0.50`–`1.00`) |
| `TTL_SECONDS` | `7200` | Correlation window lifetime in seconds (2 hours) |
| `POLL_INTERVAL_SEC` | `30` | Polymarket scanner polling interval |
| `TRUTH_POLL_INTERVAL_SEC` | `15` | Truth Social feed polling interval |
| `TRACKED_MARKETS_LIMIT` | `50` | Number of top-volume active Polymarket markets watched |
| `TRUTH_FEED_URL` | `""` | Optional RSS/Atom/JSON/Mastodon/Apify feed URL |
| `WEBHOOK_URL` | `""` | Optional Discord webhook, Telegram Bot API URL, or generic JSON webhook |
| `TELEGRAM_BOT_TOKEN` | `""` | Optional Telegram Bot token (used with `TELEGRAM_CHAT_ID`) |
| `TELEGRAM_CHAT_ID` | `""` | Optional Telegram target chat/channel ID |

---

## REST & WebSocket API

| Endpoint | Method | Description |
| --- | --- | --- |
| `/api/status` | `GET` | Scanner health, last poll timestamp, tracked market count, KPIs, Truth watcher status |
| `/api/markets` | `GET` | Currently tracked live Polymarket markets (`?limit=50`) |
| `/api/anomalies` | `GET` | Active and historical Stage 1 anomalies (`?active_only=true&limit=100`) |
| `/api/posts` | `GET` | Recent Truth Social posts with linked correlations (`?correlated_only=true&limit=100`) |
| `/api/settings` | `GET` / `POST` | Read or live-update detection thresholds, intervals, feed URL, and webhooks |
| `/api/settings/test-webhook` | `POST` | Send a test notification to configured Discord/Telegram/generic webhook |
| `/api/simulate/anomaly` | `POST` | Trigger a synthetic Stage 1 whale spike (`{"side": "YES" | "NO"}`) |
| `/api/simulate/post` | `POST` | Trigger a synthetic Truth Social post (`{"match_active": true | false}`) |
| `/ws` | `WS` | Live stream emitting `scanner_status`, `anomaly_created`, `post_received`, and `settings_updated` |

---

## Running Tests

```bash
cd backend && .venv/bin/pytest -v
```

---

## Cloudflare Workers Deployment & GitHub Auto-Deploy

In addition to the local Python/FastAPI backend in `backend/`, PolyPulse ships with a full-stack **Cloudflare Workers** runtime (`wrangler.jsonc` + `worker/`) compatible with both the **Workers Free** and **Workers Paid** plans:

- **Static Assets:** Serves the compiled React dashboard (`frontend/dist`) directly from Cloudflare's edge CDN with SPA fallback.
- **SQLite-Backed Durable Object (`PolyPulseEngine`):** Persists `settings`, `anomalies`, `posts`, `correlations`, `alert_history`, and cached market/baseline state in embedded Durable Object SQLite.
- **WebSocket Hibernation (`/ws`):** Keeps real-time dashboards connected with auto-ping/pong responses and zero idle compute burn.
- **Background Polling:** Durable Object Alarms + a 1-minute Cron Trigger (`* * * * *`) poll Polymarket Gamma + batched Data API v2 trades (11 subrequests total per scan) and any configured Truth Social feed URL.

### Recommended: Automatic Deploy via Cloudflare Workers Builds (Zero API Tokens)
1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → **Import a repository**.
2. Connect GitHub and select `jordanjnt57/polypulse`.
3. Keep Worker name `polypulse`, set **Build command** to `npm run build`, and keep **Deploy command** as `npx wrangler deploy`.
4. Tap **Save and Deploy**. Cloudflare builds the frontend + Worker + SQLite Durable Object and redeploys automatically on every push to `main`.

### Local Worker Preview
```bash
npm install && npm run build && npx wrangler dev
```

### Manual Deploy
```bash
npm install && npm run build && npx wrangler deploy
```

### Alternative: GitHub Actions Auto-Deploy
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) builds `frontend/` and type-checks `worker/` on every push to `main`. It also deploys via `cloudflare/wrangler-action@v4` automatically if you add these two secrets in **GitHub → Settings → Secrets and variables → Actions** (otherwise the deploy step is skipped cleanly so CI stays green):

| Secret | Description |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token created with the **Edit Cloudflare Workers** template |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare Account ID |

