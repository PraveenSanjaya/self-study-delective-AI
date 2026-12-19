import logging
import sys
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.orm import Session

from app import errors
from app.config import get_settings
from app.db import get_db
from app.modules.analytics.router import router as analytics_router
from app.modules.auth import account, manager
from app.modules.auth.router import router as auth_router
from app.modules.integrations.router import reminders
from app.modules.integrations.router import router as integrations_router
from app.modules.planning.router import router as planning_router
from app.modules.tracking.router import router as tracking_router
from app.telemetry import setup_telemetry

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def configure_logging() -> None:
    """Structured one-line logs. Request bodies, cookies and headers are never logged."""
    logging.basicConfig(
        level=logging.INFO,
        stream=sys.stdout,
        format='{"ts":"%(asctime)s","level":"%(levelname)s","logger":"%(name)s","msg":"%(message)s"}',
    )


def create_app() -> FastAPI:
    settings = get_settings()
    configure_logging()
    if settings.is_production and settings.secret_key == "dev-only-change-me":
        raise RuntimeError("SECRET_KEY must be set in production")

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield

    app = FastAPI(title="Self-study-delective-AI API", version="1.0.0", lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
    errors.install(app)
    app.add_middleware(
        CORSMiddleware, allow_origins=settings.cors_origin_list, allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"], allow_headers=["Content-Type", "X-CSRF-Token"],
    )

    @app.middleware("http")
    async def origin_check(request: Request, call_next):
        # Defence in depth next to SameSite + CSRF token: reject cross-origin browser mutations.
        if request.method not in SAFE_METHODS:
            origin = request.headers.get("origin")
            if origin and origin not in settings.cors_origin_list:
                return JSONResponse(errors.body("origin_not_allowed", "Cross-origin request rejected"), status_code=403)
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        response.headers.setdefault("Cache-Control", "no-store")
        return response

    for r in (auth_router, account.router, manager.router, planning_router, tracking_router, analytics_router,
              integrations_router, reminders):
        app.include_router(r)

    @app.get("/api/health", tags=["ops"])
    def health():
        return {"status": "ok"}

    @app.get("/api/ready", tags=["ops"])
    def ready(db: Session = Depends(get_db)):
        try:
            db.execute(text("SELECT 1"))
        except Exception:
            return JSONResponse(errors.body("not_ready", "Database unavailable"), status_code=503)
        return {"status": "ready"}

    setup_telemetry(app)
    return app


app = create_app()
