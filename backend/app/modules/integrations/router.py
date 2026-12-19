import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import RedirectResponse
from itsdangerous import BadSignature, URLSafeTimedSerializer
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.deps import SESSION_COOKIE, Auth, current_auth, current_user
from app.errors import ApiError
from app.models import (
    BackgroundJobStatus,
    CalendarConnection,
    ExternalEventMapping,
    ScheduleEntry,
    User,
)
from app.modules.integrations import google as g
from app.modules.integrations import service
from app.security import decrypt, encrypt, new_token, sha256

router = APIRouter(prefix="/api/integrations/google", tags=["integrations"])
NONCE_COOKIE = "g_oauth_nonce"


def _signer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(get_settings().secret_key, salt="google-oauth-state")


def _require_configured() -> None:
    if not get_settings().google_configured:
        raise ApiError(503, "google_not_configured",
                       "Google Calendar is not configured on this server (client id/secret and ENCRYPTION_KEY required)")


def _conn(db: Session, user: User) -> CalendarConnection | None:
    return db.scalar(select(CalendarConnection).where(CalendarConnection.user_id == user.id))


@router.get("/status")
def status(user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    maps = list(db.scalars(select(ExternalEventMapping).where(ExternalEventMapping.user_id == user.id)))
    counts: dict[str, int] = {}
    for m in maps:
        counts[m.sync_status] = counts.get(m.sync_status, 0) + 1
    return {
        "configured": get_settings().google_configured,
        "connected": bool(c and c.status == "connected"),
        "provider": c.provider if c else None,
        "status": c.status if c else "disconnected",
        "calendar_id": c.calendar_id if c and c.provider != "google_ical" else ("iCal Feed" if c else None),
        "last_sync_at": c.last_sync_at.isoformat() if c and c.last_sync_at else None,
        "last_error": c.last_error if c else None,
        "mappings": counts,
        "exported_entry_ids": [str(m.schedule_entry_id) for m in maps if m.sync_status != "deleting"],
    }


@router.get("/connect")
def connect(auth: Auth = Depends(current_auth)):
    """Returns the Google consent URL. State is signed, time-limited and bound to the user and a nonce cookie."""
    _require_configured()
    nonce = new_token()
    state = _signer().dumps({"u": str(auth.user.id), "n": sha256(nonce)})
    from fastapi.responses import JSONResponse

    resp = JSONResponse({"authorization_url": g.get_client().auth_url(state)})
    s = get_settings()
    resp.set_cookie(NONCE_COOKIE, nonce, max_age=600, httponly=True, secure=s.cookie_secure, samesite="lax",
                    path="/api/integrations/google")
    return resp


@router.get("/callback")
def callback(request: Request, code: str | None = None, state: str | None = None, error: str | None = None,
             db: Session = Depends(get_db)):
    s = get_settings()
    back = f"{s.frontend_url}/settings"

    def fail(reason: str):
        r = RedirectResponse(f"{back}?google=error&reason={reason}", status_code=303)
        r.delete_cookie(NONCE_COOKIE, path="/api/integrations/google")
        return r

    if error or not code or not state:
        return fail("denied")
    try:
        data = _signer().loads(state, max_age=600)
    except BadSignature:
        return fail("invalid_state")
    nonce = request.cookies.get(NONCE_COOKIE, "")
    token = request.cookies.get(SESSION_COOKIE, "")
    from app.models import AuthSession

    row = db.scalar(select(AuthSession).where(AuthSession.token_hash == sha256(token))) if token else None
    if (not nonce or sha256(nonce) != data.get("n") or row is None or row.revoked_at is not None
            or row.expires_at <= datetime.now(UTC) or str(row.user_id) != data.get("u")):
        return fail("invalid_state")
    try:
        client = g.get_client()
        tokens = client.exchange_code(code)
    except (g.GoogleAuthError, g.GoogleTransientError, g.GoogleError):
        return fail("exchange_failed")
    refresh = tokens.get("refresh_token")
    if not refresh:
        return fail("no_refresh_token")
    conn = db.scalar(select(CalendarConnection).where(CalendarConnection.user_id == row.user_id))
    if conn is None:
        conn = CalendarConnection(user_id=row.user_id, encrypted_refresh_token=encrypt(refresh))
        db.add(conn)
    conn.encrypted_refresh_token = encrypt(refresh)
    conn.scopes, conn.status, conn.last_error = tokens.get("scope", ""), "connected", None
    conn.connected_at = datetime.now(UTC)
    db.commit()
    r = RedirectResponse(f"{back}?google=connected", status_code=303)
    r.delete_cookie(NONCE_COOKIE, path="/api/integrations/google")
    return r


@router.post("/disconnect", status_code=204)
def disconnect(user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    if c is None:
        return
    if c.provider == "google" and c.encrypted_refresh_token:
        try:
            g.get_client().revoke(decrypt(c.encrypted_refresh_token))
        except Exception:
            pass
    # Exported events stay in Google; the app simply stops managing them.
    db.execute(delete(ExternalEventMapping).where(ExternalEventMapping.connection_id == c.id))
    db.delete(c)
    db.commit()


class IcalConnectIn(BaseModel):
    ical_url: str = Field(min_length=12, max_length=2000)


@router.post("/ical")
def connect_ical(body: IcalConnectIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Connects a Google Calendar Secret iCal (.ics) URL with zero OAuth setup and immediately imports events."""
    url = service.validate_ical_url(body.ical_url)
    c = _conn(db, user)
    if c is None:
        c = CalendarConnection(
            user_id=user.id,
            provider="google_ical",
            encrypted_refresh_token="",
            calendar_id=url,
            status="connected",
        )
        db.add(c)
    else:
        db.execute(delete(ExternalEventMapping).where(ExternalEventMapping.connection_id == c.id))
        c.provider = "google_ical"
        c.encrypted_refresh_token = ""
        c.calendar_id = url
        c.status = "connected"
        c.last_error = None
        c.connected_at = datetime.now(UTC)
    db.commit()
    return service.import_events_now(db, user, days_ahead=30)


@router.get("/calendars")
def calendars(user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    if c is None or c.status != "connected":
        raise ApiError(409, "not_connected", "Google Calendar is not connected")
    if c.provider != "google":
        return []
    try:
        client = g.get_client()
        return client.list_calendars(client.access_token(decrypt(c.encrypted_refresh_token)))
    except g.GoogleAuthError:
        c.status, c.last_error = "revoked", "Access was revoked or expired. Reconnect Google Calendar."
        db.commit()
        raise ApiError(409, "reauthorization_required", c.last_error) from None
    except g.GoogleTransientError:
        raise ApiError(503, "google_unavailable", "Google is temporarily unavailable") from None


class CalendarSelect(BaseModel):
    calendar_id: str = Field(min_length=1, max_length=255)


@router.put("/calendar")
def select_calendar(body: CalendarSelect, user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    if c is None:
        raise ApiError(409, "not_connected", "Google Calendar is not connected")
    c.calendar_id = body.calendar_id
    db.commit()
    return {"calendar_id": c.calendar_id}


class ExportIn(BaseModel):
    entry_ids: list[uuid.UUID] = Field(min_length=1, max_length=500)


@router.post("/export", status_code=202)
def export_entries(body: ExportIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    if c is None or c.status != "connected" or c.provider != "google":
        raise ApiError(409, "not_connected", "Google Calendar OAuth is not connected")
    entries = list(db.scalars(select(ScheduleEntry).where(ScheduleEntry.user_id == user.id,
                                                          ScheduleEntry.id.in_(body.entry_ids))))
    if len(entries) != len(set(body.entry_ids)):
        raise ApiError(404, "not_found", "One or more schedule entries were not found")
    queued = []
    for e in entries:
        m = db.scalar(select(ExternalEventMapping).where(
            ExternalEventMapping.connection_id == c.id, ExternalEventMapping.schedule_entry_id == e.id))
        if m is None:
            m = ExternalEventMapping(user_id=user.id, connection_id=c.id, schedule_entry_id=e.id,
                                     calendar_id=c.calendar_id, sync_status="pending")
            db.add(m)
            db.commit()
        elif m.sync_status != "synced":
            m.sync_status = "pending"
            db.commit()
        else:
            continue  # already exported and in sync: idempotent
        queued.append(m)
    for m in queued:
        service._enqueue(db, m)
    return {"queued": len(queued), "already_synced": len(entries) - len(queued)}


@router.post("/import")
def import_from_google(
    days_ahead: int = Query(default=30, ge=1, le=90),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    """Pulls timed events from the user's connected Google Calendar into their local schedule."""
    return service.import_events_now(db, user, days_ahead=days_ahead)


@router.post("/retry", status_code=202)
def retry_failed(user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = _conn(db, user)
    if c is None or c.status != "connected":
        raise ApiError(409, "not_connected", "Reconnect Google Calendar first")
    n = 0
    for m in db.scalars(select(ExternalEventMapping).where(
            ExternalEventMapping.user_id == user.id, ExternalEventMapping.sync_status.in_(["failed", "pending"]))):
        m.sync_status = "pending" if m.sync_status != "deleting" else m.sync_status
        db.commit()
        service._enqueue(db, m)
        n += 1
    return {"queued": n}


@router.get("/jobs")
def jobs(user: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = db.scalars(select(BackgroundJobStatus).where(BackgroundJobStatus.user_id == user.id)
                      .order_by(BackgroundJobStatus.created_at.desc()).limit(25))
    return [{"id": str(r.id), "kind": r.kind, "status": r.status, "attempts": r.attempts, "last_error": r.last_error,
             "created_at": r.created_at.isoformat()} for r in rows]


reminders = APIRouter(prefix="/api/reminders", tags=["reminders"])


@reminders.get("/upcoming")
def upcoming(minutes: int = 15, user: User = Depends(current_user), db: Session = Depends(get_db)):
    from app.modules.planning.router import get_prefs

    if not get_prefs(db, user).reminders_enabled:
        return []
    now = datetime.now(UTC)
    rows = db.scalars(select(ScheduleEntry).where(
        ScheduleEntry.user_id == user.id, ScheduleEntry.kind == "study",
        ScheduleEntry.start_at >= now, ScheduleEntry.start_at <= now + timedelta(minutes=min(minutes, 120)))
        .order_by(ScheduleEntry.start_at))
    return [{"id": str(e.id), "title": e.title, "start_at": e.start_at.isoformat()} for e in rows]
