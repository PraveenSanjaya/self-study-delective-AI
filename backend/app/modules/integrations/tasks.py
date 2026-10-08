import logging
import uuid
from datetime import UTC, datetime

from celery import Celery
from sqlalchemy import select

from app.config import get_settings
from app.db import session_factory
from app.models import BackgroundJobStatus, ExternalEventMapping, UserPreferences
from app.modules.integrations import google as g
from app.modules.integrations import service

log = logging.getLogger("app.tasks")
_s = get_settings()

celery_app = Celery("study", broker=_s.redis_url, backend=None)
celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    task_acks_late=True,
    broker_connection_retry_on_startup=True,
    broker_transport_options={"max_retries": 1, "socket_connect_timeout": 2},
    beat_schedule={
        "sweep-pending-calendar-sync": {"task": "app.sweep_pending", "schedule": 300.0},
        "scan-reminders": {"task": "app.scan_reminders", "schedule": 60.0},
    },
)


def _mark(db, mapping_id: str, status: str, attempts: int, error: str | None = None) -> None:
    for job in db.scalars(select(BackgroundJobStatus).where(BackgroundJobStatus.kind == "calendar_sync",
                                                           BackgroundJobStatus.status.in_(["queued", "running"]))):
        if job.detail.get("mapping_id") == mapping_id:
            job.status, job.attempts, job.last_error = status, attempts, error
    db.commit()


@celery_app.task(
    name="app.sync_mapping",
    bind=True,
    autoretry_for=(g.GoogleTransientError,),
    retry_backoff=True,
    retry_backoff_max=900,
    retry_jitter=True,
    max_retries=6,
)
def sync_mapping(self, mapping_id: str) -> str:
    db = session_factory()()
    try:
        _mark(db, mapping_id, "running", self.request.retries + 1)
        result = service.sync_mapping_now(db, uuid.UUID(mapping_id))
        _mark(db, mapping_id, "succeeded" if result in ("synced", "deleted", "skipped") else "failed",
              self.request.retries + 1, None if result != "auth_failed" else "Reconnect Google Calendar")
        return result
    except g.GoogleTransientError:
        _mark(db, mapping_id, "queued", self.request.retries + 1, "Temporary Google error; retrying")
        raise
    finally:
        db.close()


@celery_app.task(name="app.sweep_pending")
def sweep_pending() -> int:
    db = session_factory()()
    try:
        n = 0
        for m in db.scalars(select(ExternalEventMapping).where(
                ExternalEventMapping.sync_status.in_(["pending", "deleting"]))):
            sync_mapping.delay(str(m.id))
            n += 1
        return n
    finally:
        db.close()


@celery_app.task(name="app.scan_reminders")
def scan_reminders() -> int:
    """Counts users with reminders enabled. Delivery is by browser notification: the client polls
    /api/reminders/upcoming. There is deliberately no email/push channel in this version."""
    db = session_factory()()
    try:
        n = len(list(db.scalars(select(UserPreferences.user_id).where(UserPreferences.reminders_enabled.is_(True)))))
        log.info("reminder scan at %s: %d users with reminders enabled", datetime.now(UTC).isoformat(), n)
        return n
    finally:
        db.close()
