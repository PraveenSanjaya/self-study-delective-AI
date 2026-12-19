"""Calendar sync logic. The application is the source of truth for exported events.

Only events this app created (tracked in ExternalEventMapping) are ever updated or deleted.
Sync is idempotent: the Google event id is derived from the mapping id, so a retried insert that
already succeeded returns a conflict that we turn into an update.
"""
import hashlib
import logging
import re
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.errors import ApiError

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
    if conn is None or conn.provider != "google":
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
    if conn is None or conn.provider != "google":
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
    if conn is None or conn.provider != "google":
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


def _parse_google_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt.astimezone(UTC) if dt.tzinfo else dt.replace(tzinfo=UTC)
    except ValueError:
        return None


def _unescape_ics(val: str) -> str:
    return (
        val.replace("\\n", "\n")
        .replace("\\N", "\n")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
    )


def _parse_ics_dt(raw_key: str, raw_val: str) -> datetime | None:
    """Parses RFC 5545 DATE-TIME values (skips all-day VALUE=DATE entries)."""
    key_upper = raw_key.upper()
    val = raw_val.strip()
    if "VALUE=DATE" in key_upper and "DATE-TIME" not in key_upper:
        return None
    if len(val) == 8 and val.isdigit():
        return None  # all-day event (YYYYMMDD)
    if val.endswith("Z"):
        try:
            return datetime.strptime(val, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
        except ValueError:
            return None
    tz_match = re.search(r"TZID=([^;:]+)", raw_key, flags=re.IGNORECASE)
    tz: ZoneInfo | object = UTC
    if tz_match:
        tz_name = tz_match.group(1).strip().strip('"')
        try:
            tz = ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError, OSError):
            tz = UTC
    try:
        naive = datetime.strptime(val, "%Y%m%dT%H%M%S")
        return naive.replace(tzinfo=tz).astimezone(UTC)  # type: ignore[arg-type]
    except ValueError:
        return None


def parse_ical_events(ics_text: str, window_start: datetime, window_end: datetime) -> list[dict]:
    """Parses VEVENT blocks from an iCalendar (.ics) feed into Google-like event dicts."""
    unfolded = re.sub(r"\r?\n[ \t]", "", ics_text)
    events: list[dict] = []
    current: dict[str, tuple[str, str]] | None = None

    for line in unfolded.splitlines():
        line = line.strip()
        if line == "BEGIN:VEVENT":
            current = {}
            continue
        if line == "END:VEVENT":
            if current is not None:
                uid = current.get("UID", ("", ""))[1].strip()
                status = current.get("STATUS", ("", "CONFIRMED"))[1].strip().lower()
                summary = _unescape_ics(current.get("SUMMARY", ("", ""))[1])
                description = _unescape_ics(current.get("DESCRIPTION", ("", ""))[1])
                dtstart_pair = current.get("DTSTART")
                dtend_pair = current.get("DTEND")
                start_dt = _parse_ics_dt(*dtstart_pair) if dtstart_pair else None
                end_dt = _parse_ics_dt(*dtend_pair) if dtend_pair else None
                if start_dt is not None and end_dt is None:
                    end_dt = start_dt + timedelta(hours=1)
                if uid and status == "cancelled":
                    events.append({"id": uid, "status": "cancelled"})
                elif uid and start_dt and end_dt and end_dt > start_dt:
                    if end_dt >= window_start and start_dt <= window_end:
                        events.append(
                            {
                                "id": uid,
                                "status": "confirmed",
                                "summary": summary,
                                "description": description,
                                "start": {"dateTime": start_dt.isoformat().replace("+00:00", "Z")},
                                "end": {"dateTime": end_dt.isoformat().replace("+00:00", "Z")},
                            }
                        )
            current = None
            continue
        if current is None or ":" not in line:
            continue
        raw_key, raw_val = line.split(":", 1)
        prop_name = raw_key.split(";", 1)[0].upper()
        if prop_name in ("UID", "SUMMARY", "DESCRIPTION", "DTSTART", "DTEND", "STATUS"):
            current[prop_name] = (raw_key, raw_val)
    return events


def validate_ical_url(url: str) -> str:
    cleaned = url.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ApiError(422, "invalid_ical_url", "Provide a valid https:// Google Calendar iCal (.ics) URL")
    host = parsed.hostname or ""
    if host in ("localhost", "127.0.0.1", "::1") or host.startswith("10.") or host.startswith("192.168."):
        raise ApiError(422, "invalid_ical_url", "Local or private network URLs are not allowed")
    if not (host.endswith("google.com") or cleaned.lower().endswith(".ics")):
        raise ApiError(
            422,
            "invalid_ical_url",
            "URL must be a Google Calendar iCal feed (https://calendar.google.com/calendar/ical/.../basic.ics)",
        )
    return cleaned


def _has_overlap(db: Session, user_id, start: datetime, end: datetime, exclude_id: uuid.UUID | None = None) -> bool:
    q = select(ScheduleEntry).where(
        ScheduleEntry.user_id == user_id,
        ScheduleEntry.start_at < end,
        ScheduleEntry.end_at > start,
    )
    return any(e.id != exclude_id for e in db.scalars(q))


def import_events_now(db: Session, user: User, days_ahead: int = 30) -> dict:
    """Pulls timed events from the user's connected Google Calendar (OAuth or iCal URL) into ScheduleEntry rows.

    Idempotent via ExternalEventMapping(connection_id, external_event_id):
    - New Google events become 'study' ScheduleEntry items at the exact same time.
    - Updated Google events update their mapped local ScheduleEntry.
    - Cancelled Google events remove their mapped local ScheduleEntry.
    - Events that overlap unrelated local schedule blocks are safely skipped.
    """
    conn = _connection(db, user.id)
    if conn is None or conn.status != "connected":
        raise ApiError(409, "not_connected", "Google Calendar is not connected")

    now = datetime.now(UTC)
    window_start = now - timedelta(hours=1)
    window_end = now + timedelta(days=days_ahead)
    time_min = window_start.isoformat().replace("+00:00", "Z")
    time_max = window_end.isoformat().replace("+00:00", "Z")
    client = g.get_client()
    try:
        if conn.provider == "google_ical":
            ics_text = client.fetch_ical(conn.calendar_id)
            items = parse_ical_events(ics_text, window_start, window_end)
        else:
            at = client.access_token(decrypt(conn.encrypted_refresh_token))
            items = client.list_events(at, conn.calendar_id, time_min, time_max)
    except g.GoogleAuthError:
        conn.status, conn.last_error = "revoked", "Access was revoked or expired. Reconnect Google Calendar."
        db.commit()
        raise ApiError(409, "reauthorization_required", conn.last_error) from None
    except g.GoogleNotFound:
        conn.last_error = "Google Calendar iCal URL returned 404 Not Found. Check your Secret address in iCal format."
        db.commit()
        raise ApiError(404, "ical_not_found", conn.last_error) from None
    except g.GoogleTransientError:
        raise ApiError(503, "google_unavailable", "Google Calendar is temporarily unavailable") from None
    except g.GoogleError as exc:
        conn.last_error = str(exc)
        db.commit()
        raise ApiError(502, "google_error", "Failed to read events from Google Calendar") from None

    imported = 0
    updated = 0
    deleted = 0
    skipped_overlaps = 0

    for item in items:
        ext_id = item.get("id")
        if not ext_id:
            continue
        mapping = db.scalar(
            select(ExternalEventMapping).where(
                ExternalEventMapping.connection_id == conn.id,
                ExternalEventMapping.external_event_id == ext_id,
            )
        )
        if item.get("status") == "cancelled":
            if mapping is not None:
                entry = db.get(ScheduleEntry, mapping.schedule_entry_id)
                if entry is not None:
                    db.delete(entry)
                db.delete(mapping)
                deleted += 1
            continue

        start_dt = _parse_google_dt((item.get("start") or {}).get("dateTime"))
        end_dt = _parse_google_dt((item.get("end") or {}).get("dateTime"))
        if start_dt is None or end_dt is None or end_dt <= start_dt:
            continue  # ignore all-day or invalid events

        title = ((item.get("summary") or "Google Calendar Study").strip())[:160]
        notes = ((item.get("description") or "").strip())[:4000]

        if mapping is not None:
            entry = db.get(ScheduleEntry, mapping.schedule_entry_id)
            if entry is None:
                continue
            changed = (
                entry.title != title
                or entry.notes != notes
                or entry.start_at != start_dt
                or entry.end_at != end_dt
            )
            if changed:
                if _has_overlap(db, user.id, start_dt, end_dt, exclude_id=entry.id):
                    skipped_overlaps += 1
                    continue
                entry.title = title
                entry.notes = notes
                entry.start_at = start_dt
                entry.end_at = end_dt
                mapping.content_hash = content_hash(entry, conn.calendar_id)
                mapping.sync_status = "synced"
                mapping.synced_at = now
                updated += 1
            continue

        if _has_overlap(db, user.id, start_dt, end_dt):
            skipped_overlaps += 1
            continue

        entry = ScheduleEntry(
            user_id=user.id,
            kind="study",
            title=title,
            notes=notes,
            subject_id=None,
            start_at=start_dt,
            end_at=end_dt,
        )
        db.add(entry)
        db.flush()
        db.add(
            ExternalEventMapping(
                user_id=user.id,
                connection_id=conn.id,
                schedule_entry_id=entry.id,
                external_event_id=ext_id,
                calendar_id=conn.calendar_id,
                content_hash=content_hash(entry, conn.calendar_id),
                sync_status="synced",
                synced_at=now,
            )
        )
        imported += 1

    conn.last_sync_at = now
    conn.last_error = None
    db.commit()
    return {
        "imported": imported,
        "updated": updated,
        "deleted": deleted,
        "skipped_overlaps": skipped_overlaps,
        "last_sync_at": now.isoformat(),
    }
