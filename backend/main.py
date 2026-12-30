from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from config import DATABASE_PATH, FRONTEND_DIST_DIR
from database import Database
from models import (
    AnomalyResponse,
    BacktestRequest,
    BacktestResponse,
    MarketResponse,
    PostResponse,
    SettingsModel,
    SettingsUpdate,
    SimulateAnomalyRequest,
    SimulatePostRequest,
    StatusResponse,
    TestWebhookRequest,
    WebhookTestResult,
)
from services.alerts import AlertService
from services.polymarket import PolymarketScanner
from services.truth_social import TruthSocialWatcher
from ws_manager import ConnectionManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("polypulse")


class AppState:
    def __init__(self, db_path: Path | str = DATABASE_PATH) -> None:
        self.db = Database(db_path)
        self.ws_manager = ConnectionManager()
        self.alert_service = AlertService()
        self.scanner = PolymarketScanner(self.db, self.ws_manager, self.alert_service)
        self.truth_watcher = TruthSocialWatcher(self.db, self.ws_manager, self.alert_service)
        self._tasks: list[asyncio.Task[Any]] = []

    async def build_status(self) -> dict[str, Any]:
        truth_status = await self.truth_watcher.get_status()
        return await self.scanner.get_status_snapshot(truth_status=truth_status)


def create_app(db_path: Path | str = DATABASE_PATH, start_workers: bool = True) -> FastAPI:
    state = AppState(db_path=db_path)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await state.db.initialize()
        if start_workers:
            state._tasks = [
                asyncio.create_task(state.scanner.run_loop(state.build_status)),
                asyncio.create_task(state.truth_watcher.run_loop(state.build_status)),
            ]
        logger.info("PolyPulse initialized (db=%s, workers=%s)", state.db.db_path, start_workers)
        try:
            yield
        finally:
            state.scanner.stop()
            state.truth_watcher.stop()
            for task in state._tasks:
                task.cancel()
            if state._tasks:
                await asyncio.gather(*state._tasks, return_exceptions=True)
            await state.scanner.close()
            await state.truth_watcher.close()
            await state.alert_service.close()
            await state.db.close()

    app = FastAPI(
        title="PolyPulse API",
        description="Real-time Polymarket whale volume anomaly & Truth Social correlation dashboard",
        version="1.0.0",
        lifespan=lifespan,
    )
    app.state.polypulse = state

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/status", response_model=StatusResponse)
    async def get_status() -> dict[str, Any]:
        return await state.build_status()

    @app.get("/api/markets", response_model=list[MarketResponse])
    async def get_markets(limit: int = Query(default=50, ge=1, le=200)) -> list[dict[str, Any]]:
        return await state.db.list_markets(limit=limit)

    @app.get("/api/anomalies", response_model=list[AnomalyResponse])
    async def get_anomalies(
        active_only: bool = Query(default=False),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> list[dict[str, Any]]:
        return await state.db.list_anomalies(active_only=active_only, limit=limit)

    @app.get("/api/posts", response_model=list[PostResponse])
    async def get_posts(
        correlated_only: bool = Query(default=False),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> list[dict[str, Any]]:
        return await state.db.list_posts(limit=limit, correlated_only=correlated_only)

    @app.get("/api/settings", response_model=SettingsModel)
    async def get_settings() -> SettingsModel:
        return await state.db.get_settings()

    @app.post("/api/settings", response_model=SettingsModel)
    async def update_settings(payload: SettingsUpdate) -> SettingsModel:
        updated = await state.db.update_settings(payload.model_dump(exclude_unset=True))
        state.scanner.wake()
        state.truth_watcher.wake()
        status = await state.build_status()
        await state.ws_manager.broadcast("scanner_status", status)
        await state.ws_manager.broadcast("settings_updated", updated.model_dump())
        return updated

    @app.post("/api/settings/test-webhook", response_model=WebhookTestResult)
    async def test_webhook(payload: TestWebhookRequest | None = None) -> dict[str, Any]:
        current = await state.db.get_settings()
        merged = current.model_dump()
        if payload is not None:
            for k, v in payload.model_dump(exclude_unset=True).items():
                if v is not None:
                    merged[k] = v
        test_settings = SettingsModel(**merged)
        return await state.alert_service.send_test_webhook(test_settings)

    @app.post("/api/backtest", response_model=BacktestResponse)
    async def run_backtest(payload: BacktestRequest | None = None) -> dict[str, Any]:
        req = payload or BacktestRequest()
        try:
            return await state.scanner.run_backtest(
                lookback_hours=req.lookback_hours,
                markets_limit=req.markets_limit,
                min_usd_spike=req.min_usd_spike,
                volume_multiplier=req.volume_multiplier,
                imbalance_threshold=req.imbalance_threshold,
                ttl_seconds=req.ttl_seconds,
            )
        except Exception as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/simulate/anomaly", response_model=AnomalyResponse)
    async def simulate_anomaly(payload: SimulateAnomalyRequest | None = None) -> dict[str, Any]:
        req = payload or SimulateAnomalyRequest()
        anomaly = await state.scanner.simulate_anomaly(
            side=req.side,
            total_vol=req.total_vol,
            question=req.question,
        )
        status = await state.build_status()
        await state.ws_manager.broadcast("scanner_status", status)
        return anomaly

    @app.post("/api/simulate/post", response_model=PostResponse)
    async def simulate_post(payload: SimulatePostRequest | None = None) -> dict[str, Any]:
        req = payload or SimulatePostRequest()
        post = await state.truth_watcher.simulate_post(
            content=req.content,
            author=req.author,
            match_active=req.match_active,
        )
        status = await state.build_status()
        await state.ws_manager.broadcast("scanner_status", status)
        return post

    @app.websocket("/ws")
    async def websocket_endpoint(websocket: WebSocket) -> None:
        await state.ws_manager.connect(websocket)
        try:
            initial_status = await state.build_status()
            await state.ws_manager.send_personal(websocket, "scanner_status", initial_status)
            while True:
                msg = await websocket.receive_text()
                if msg.strip().lower() == "ping":
                    await state.ws_manager.send_personal(websocket, "pong", {"ok": True})
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            logger.debug("WebSocket client closed with error: %s", exc)
        finally:
            await state.ws_manager.disconnect(websocket)

    # Serve built React dashboard if frontend/dist exists
    if FRONTEND_DIST_DIR.is_dir():
        assets_dir = FRONTEND_DIST_DIR / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

        @app.get("/", include_in_schema=False)
        async def serve_root() -> FileResponse:
            return FileResponse(str(FRONTEND_DIST_DIR / "index.html"))

        @app.get("/{full_path:path}", include_in_schema=False)
        async def serve_spa(full_path: str) -> FileResponse:
            if full_path.startswith("api/") or full_path == "ws":
                raise HTTPException(status_code=404, detail="Not found")
            candidate = (FRONTEND_DIST_DIR / full_path).resolve()
            if (
                candidate.is_file()
                and str(candidate).startswith(str(FRONTEND_DIST_DIR.resolve()))
            ):
                return FileResponse(str(candidate))
            return FileResponse(str(FRONTEND_DIST_DIR / "index.html"))

    return app


app = create_app()
