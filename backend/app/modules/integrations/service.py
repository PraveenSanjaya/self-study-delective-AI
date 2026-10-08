"""Calendar sync logic. The application is the source of truth for exported events.

Only events this app created (tracked in ExternalEventMapping) are ever updated or deleted.
Sync is idempotent: the Google event id is derived from the mapping id, so a retried insert that
already succeeded returns a conflict that we turn into an update.
"""
import hashlib
import logging
import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import (
    BackgroundJobStatus,
    CalendarConnection,
    ExternalEventMapping,
    ScheduleEntry,
    Subject,
    User,
)
from app.modules.integrations import google as g
from app.security import decrypt

log = logging.getLogger("app.integrations")

_dispatch = None  # callable(mapping_id: str) -> None ; set by tasks module or tests


def set_dispatcher(fn) -> None:
    global _dispatch
    _dispatch = fn


def _enqueue(db: Session, mapping: ExternalEventMapping) -> None:
    job = BackgroundJobStatus(user_id=mapping.user_id, kind="calendar_sync", status="queued",
                              detail={"mapping_id": str(mapping.id)})
    db.add(job)
    db.commit()
    try:
        if _dispatch:
            _dispatch(str(mapping.id))
        else:
            from app.modules.integrations.tasks import sync_mapping

            sync_mapping.apply_async(args=[str(mapping.id)], retry=False)
    except Exception as exc:  # broker unavailable: the periodic sweep picks pending mappings up
        log.warning("could not enqueue calendar sync: %s", type(exc).__name__)
        job.last_error = "queue unavailable; will retry automatically"
        db.commit()


def _connection(db: Session, user_id) -> CalendarConnection | None:
    return db.scalar(select(CalendarConnection).where(CalendarConnection.user_id == user_id))


def event_body(entry: ScheduleEntry, subject: Subject | None, mapping_id: uuid.UUID) -> dict:
    title = entry.title or ("Break" if entry.kind == "break" else (subject.name if subject else "Study"))
    return {
        "id": mapping_id.hex,
        "summary": title,
        "description": entry.notes or "",
        "start": {"dateTime": entry.start_at.astimezone(UTC).isoformat().replace("+00:00", "Z")},
        "end": {"dateTime": entry.end_at.astimezone(UTC).isoformat().replace("+00:00", "Z")},
        "extendedProperties": {"private": {"app": "self-study-delective-ai", "entry": str(entry.id)}},
    }


def content_hash(entry: ScheduleEntry, calendar_id: str) -> str:
    raw = "|".join([calendar_id, entry.kind, entry.title, entry.notes, entry.start_at.isoformat(), entry.end_at.isoformat()])
    return hashlib.sha256(raw.encode()).hexdigest()


# ---- hooks called by the planning module ----
def on_entry_changed(db: Session, user: User, entry: ScheduleEntry) -> None:
    conn = _connection(db, user.id)
    if conn is None:
        return
    m = db.scalar(select(ExternalEventMapping).where(
        ExternalEventMapping.connection_id == conn.id, ExternalEventMapping.schedule_entry_id == entry.id))
    if m is None:
        return  # never exported: nothing to keep in sync
    if m.sync_status == "synced" and m.content_hash == content_hash(entry, conn.calendar_id):
        return  # nothing Google would see has changed
    m.sync_status = "pending"
    db.commit()
    _enqueue(db, m)


def on_entry_deleted(db: Session, user: User, entry: ScheduleEntry) -> None:
    conn = _connection(db, user.id)
    if conn is None:
        return
    m = db.scalar(select(ExternalEventMapping).where(
        ExternalEventMapping.connection_id == conn.id, ExternalEventMapping.schedule_entry_id == entry.id))
    if m is None:
        return
    m.sync_status = "deleting"
    db.commit()
    _enqueue(db, m)


def on_account_delete(db: Session, user: User) -> None:
    conn = _connection(db, user.id)
    if conn is None:
        return
    try:
        client = g.get_client()
        at = client.access_token(decrypt(conn.encrypted_refresh_token))
        for m in db.scalars(select(ExternalEventMapping).where(ExternalEventMapping.connection_id == conn.id)):
            if m.external_event_id:
                try:
                    client.delete_event(at, m.calendar_id, m.external_event_id)
                except Exception:  # best effort
                    pass
        client.revoke(decrypt(conn.encrypted_refresh_token))
    except Exception as exc:
        log.warning("google cleanup on account deletion failed: %s", type(exc).__name__)


# ---- the sync itself ----
def sync_mapping_now(db: Session, mapping_id: uuid.UUID) -> str:
    """Returns synced | deleted | skipped | auth_failed. Raises GoogleTransientError for retry."""
    m = db.get(ExternalEventMapping, mapping_id)
    if m is None:
        return "skipped"
    conn = db.get(CalendarConnection, m.connection_id)
    if conn is None or conn.status != "connected":
        m.sync_status, m.last_error = "failed", "Google Calendar is not connected"
        db.commit()
        return "auth_failed"
    entry = db.get(ScheduleEntry, m.schedule_entry_id)
    client = g.get_client()
    try:
        at = client.access_token(decrypt(conn.encrypted_refresh_token))
        if m.sync_status == "deleting" or entry is None:
            if m.external_event_id:
                client.delete_event(at, m.calendar_id, m.external_event_id)
            db.delete(m)
            db.commit()
            return "deleted"
        h = content_hash(entry, conn.calendar_id)
        if m.sync_status == "synced" and m.content_hash == h and m.external_event_id:
            return "skipped"  # idempotent: nothing changed
        subject = db.get(Subject, entry.subject_id) if entry.subject_id else None
        body = event_body(entry, subject, m.id)
        if m.calendar_id != conn.calendar_id and m.external_event_id:
            client.delete_event(at, m.calendar_id, m.external_event_id)  # calendar changed: move
            m.external_event_id = None
        m.calendar_id = conn.calendar_id
        try:
            if m.external_event_id:
                res = client.update_event(at, m.calendar_id, m.external_event_id, body)
            else:
                res = client.insert_event(at, m.calendar_id, body)
        except g.GoogleConflict:
            res = client.update_event(at, m.calendar_id, m.id.hex, body)
        except g.GoogleNotFound:
            res = client.insert_event(at, m.calendar_id, body)  # user deleted it remotely: recreate
        m.external_event_id = res.get("id", m.id.hex)
        m.content_hash, m.sync_status, m.last_error = h, "synced", None
        m.synced_at = datetime.now(UTC)
        conn.last_sync_at, conn.last_error = m.synced_at, None
        db.commit()
        return "synced"
    except g.GoogleAuthError:
        conn.status, conn.last_error = "revoked", "Access was revoked or expired. Reconnect Google Calendar."
        m.sync_status, m.last_error = "failed", conn.last_error
        db.commit()
        return "auth_failed"
    except g.GoogleTransientError:
        m.last_error = "Temporary Google error; retrying"
        db.commit()
        raise
    except g.GoogleError as exc:
        m.sync_status, m.last_error = "failed", str(exc)
        db.commit()
        return "skipped"
