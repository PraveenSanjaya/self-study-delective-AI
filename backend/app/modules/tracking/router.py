import uuid
from datetime import datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db, utcnow
from app.deps import current_user
from app.errors import ApiError
from app.models import ScheduleEntry, SessionEvent, SessionInterval, StudySession, Subject, User
from app.modules.tracking import reducer

router = APIRouter(prefix="/api/sessions", tags=["tracking"])


class StartIn(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    mode: Literal["camera", "manual"] = "camera"
    subject_id: uuid.UUID | None = None
    schedule_entry_id: uuid.UUID | None = None
    notes: str = Field(default="", max_length=4000)
    started_at: datetime | None = None


class EventIn(BaseModel):
    id: uuid.UUID
    seq: int = Field(ge=1)
    type: Literal["transition"] = "transition"
    to_state: Literal["STUDYING", "AWAY", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"]
    reason: str | None = Field(default=None, max_length=64)
    occurred_at: datetime


class BatchIn(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    events: list[EventIn] = Field(min_length=1, max_length=500)


class LeaseIn(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    takeover: bool = False


class CheckpointIn(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    at: datetime


class NotesIn(BaseModel):
    notes: str = Field(max_length=4000)


def _own(db: Session, user: User, sid: uuid.UUID) -> StudySession:
    sess = db.get(StudySession, sid)
    if sess is None or sess.user_id != user.id:
        raise ApiError(404, "not_found", "Session not found")
    return sess


def snapshot(db: Session, sess: StudySession) -> dict:
    ivs = list(
        db.scalars(
            select(SessionInterval).where(SessionInterval.session_id == sess.id).order_by(SessionInterval.start_at)
        )
    )
    totals: dict[str, int] = {}
    manual_study = 0
    items = []
    for iv in ivs:
        secs = int((iv.end_at - iv.start_at).total_seconds())
        totals[iv.kind] = totals.get(iv.kind, 0) + secs
        if iv.kind == "study" and iv.source == "manual":
            manual_study += secs
        items.append(
            {"kind": iv.kind, "source": iv.source, "start_at": iv.start_at.isoformat(), "end_at": iv.end_at.isoformat()}
        )
    open_interval = None
    kind = reducer.KIND.get(sess.state)
    if sess.ended_at is None and kind:
        # Open interval is credited only up to the last server-known checkpoint, never to "now".
        end = max(sess.last_event_at, sess.state_since)
        secs = int((end - sess.state_since).total_seconds())
        totals[kind] = totals.get(kind, 0) + secs
        if kind == "study" and sess.mode == "manual":
            manual_study += secs
        open_interval = {"kind": kind, "start_at": sess.state_since.isoformat(), "known_until": end.isoformat()}
    return {
        "id": str(sess.id),
        "mode": sess.mode,
        "subject_id": str(sess.subject_id) if sess.subject_id else None,
        "schedule_entry_id": str(sess.schedule_entry_id) if sess.schedule_entry_id else None,
        "notes": sess.notes,
        "started_at": sess.started_at.isoformat(),
        "ended_at": sess.ended_at.isoformat() if sess.ended_at else None,
        "state": sess.state,
        "state_since": sess.state_since.isoformat(),
        "last_event_at": sess.last_event_at.isoformat(),
        "last_seq": sess.last_seq,
        "lease": {
            "device_id": sess.lease_device_id,
            "expires_at": sess.lease_expires_at.isoformat() if sess.lease_expires_at else None,
        },
        "totals_seconds": {
            "study": totals.get("study", 0) - manual_study,
            "manual_study": manual_study,
            "away": totals.get("away", 0),
            "break": totals.get("break", 0),
            "manual_pause": totals.get("manual_pause", 0),
            "camera_unavailable": totals.get("camera_unavailable", 0),
        },
        "intervals": items,
        "open_interval": open_interval,
    }


def _lease_valid(sess: StudySession, now: datetime) -> bool:
    return bool(sess.lease_device_id and sess.lease_expires_at and sess.lease_expires_at > now)


def _claim_lease(sess: StudySession, device_id: str, now: datetime, takeover: bool = False) -> None:
    if _lease_valid(sess, now) and sess.lease_device_id != device_id and not takeover:
        raise ApiError(
            409, "lease_held", "Another device or tab is running this session",
            {"device_id_suffix": (sess.lease_device_id or "")[-4:], "expires_at": sess.lease_expires_at.isoformat() if sess.lease_expires_at else None},
        )
    sess.lease_device_id = device_id
    sess.lease_expires_at = now + timedelta(seconds=get_settings().lease_ttl_seconds)


@router.post("", status_code=201)
def start_session(body: StartIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    existing = db.scalar(select(StudySession).where(StudySession.user_id == user.id, StudySession.ended_at.is_(None)))
    if existing:
        raise ApiError(409, "active_session_exists", "End the current session before starting another",
                       {"session_id": str(existing.id)})
    if body.subject_id:
        sub = db.get(Subject, body.subject_id)
        if sub is None or sub.user_id != user.id:
            raise ApiError(404, "not_found", "Subject not found")
    if body.schedule_entry_id:
        ent = db.get(ScheduleEntry, body.schedule_entry_id)
        if ent is None or ent.user_id != user.id:
            raise ApiError(404, "not_found", "Schedule entry not found")
    now = utcnow()
    started = body.started_at or now
    if started > now + reducer.MAX_CLOCK_SKEW:
        raise ApiError(422, "future_event", "started_at is in the future")
    sess = StudySession(
        user_id=user.id, subject_id=body.subject_id, schedule_entry_id=body.schedule_entry_id, mode=body.mode,
        notes=body.notes, started_at=started, state="READY", state_since=started, last_event_at=started,
    )
    _claim_lease(sess, body.device_id, now)
    db.add(sess)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise ApiError(409, "active_session_exists", "End the current session before starting another") from None
    return snapshot(db, sess)


@router.get("/active")
def active_session(user: User = Depends(current_user), db: Session = Depends(get_db)):
    sess = db.scalar(select(StudySession).where(StudySession.user_id == user.id, StudySession.ended_at.is_(None)))
    return snapshot(db, sess) if sess else None


@router.get("")
def list_sessions(
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    base = select(StudySession).where(StudySession.user_id == user.id)
    rows = list(db.scalars(base.order_by(StudySession.started_at.desc()).limit(limit).offset(offset)))
    total = len(list(db.scalars(select(StudySession.id).where(StudySession.user_id == user.id))))
    return {"items": [snapshot(db, r) for r in rows], "total": total, "limit": limit, "offset": offset}


@router.get("/{sid}")
def get_session(sid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return snapshot(db, _own(db, user, sid))


@router.get("/{sid}/snapshot")
def recovery_snapshot(sid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return snapshot(db, _own(db, user, sid))


@router.patch("/{sid}/notes")
def set_notes(sid: uuid.UUID, body: NotesIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    sess = _own(db, user, sid)
    sess.notes = body.notes
    db.commit()
    return snapshot(db, sess)


@router.post("/{sid}/lease")
def lease(sid: uuid.UUID, body: LeaseIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    sess = _own(db, user, sid)
    if sess.ended_at is not None:
        raise ApiError(409, "session_ended", "Session already ended")
    _claim_lease(sess, body.device_id, utcnow(), body.takeover)
    db.commit()
    return snapshot(db, sess)


@router.post("/{sid}/checkpoint")
def checkpoint(sid: uuid.UUID, body: CheckpointIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    sess = _own(db, user, sid)
    now = utcnow()
    if sess.ended_at is not None:
        raise ApiError(409, "session_ended", "Session already ended")
    if _lease_valid(sess, now) and sess.lease_device_id != body.device_id:
        raise ApiError(409, "lease_lost", "This device no longer owns the session")
    _claim_lease(sess, body.device_id, now)
    if body.at > now + reducer.MAX_CLOCK_SKEW:
        raise ApiError(422, "future_event", "Checkpoint is in the future")
    sess.last_event_at = max(sess.last_event_at, body.at, sess.state_since)
    db.commit()
    return {"last_event_at": sess.last_event_at.isoformat()}


def _ingest(db: Session, user: User, sess: StudySession, ev: EventIn, device_id: str, now: datetime) -> None:
    closed = reducer.apply_transition(
        mode=sess.mode, state=sess.state, state_since=sess.state_since,
        to_state=ev.to_state, occurred_at=ev.occurred_at, now=now,
    )
    if closed:
        db.add(SessionInterval(session_id=sess.id, user_id=user.id, subject_id=sess.subject_id,
                               kind=closed.kind, source=closed.source, start_at=closed.start, end_at=closed.end))
    db.add(SessionEvent(id=ev.id, session_id=sess.id, user_id=user.id, seq=ev.seq, type=ev.type,
                        to_state=ev.to_state, reason=ev.reason, occurred_at=ev.occurred_at,
                        received_at=now, device_id=device_id))
    sess.state, sess.state_since, sess.last_seq = ev.to_state, ev.occurred_at, ev.seq
    sess.last_event_at = max(sess.last_event_at, ev.occurred_at)
    if ev.to_state == "COMPLETED":
        sess.ended_at = ev.occurred_at
        sess.lease_device_id, sess.lease_expires_at = None, None


@router.post("/{sid}/events")
def ingest_events(sid: uuid.UUID, body: BatchIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Idempotent, ordered ingestion.

    acked    - accepted now or already stored (duplicates are acknowledged, never double-applied)
    deferred - sequence gap: an earlier event is missing, send the earlier ones first
    rejected - permanently invalid (client must drop; the reason is returned)
    """
    sess = _own(db, user, sid)
    now = utcnow()
    existing = {
        e.id: e for e in db.scalars(select(SessionEvent).where(SessionEvent.id.in_([e.id for e in body.events])))
    }
    acked: list[str] = []
    deferred: list[str] = []
    rejected: list[dict] = []
    if sess.ended_at is None:
        _claim_lease(sess, body.device_id, now)  # raises 409 lease_held if another device owns it
    for ev in sorted(body.events, key=lambda e: e.seq):
        sid_s = str(ev.id)
        if ev.id in existing:
            if existing[ev.id].session_id == sess.id and existing[ev.id].seq == ev.seq:
                acked.append(sid_s)
            else:
                rejected.append({"id": sid_s, "code": "id_reuse", "message": "Event id already used with another sequence"})
            continue
        if sess.ended_at is not None:
            rejected.append({"id": sid_s, "code": "session_ended", "message": "Session already ended"})
            continue
        if ev.seq <= sess.last_seq:
            rejected.append({"id": sid_s, "code": "seq_conflict", "message": "Sequence already used by another event"})
            continue
        if ev.seq > sess.last_seq + 1:
            deferred.append(sid_s)
            continue
        try:
            _ingest(db, user, sess, ev, body.device_id, now)
            acked.append(sid_s)
        except reducer.TransitionError as exc:
            rejected.append({"id": sid_s, "code": exc.code, "message": exc.message})
            # A rejected event leaves a permanent hole; later events in this batch stay deferred.
            continue
    db.commit()
    return {"acked": acked, "deferred": deferred, "rejected": rejected, "last_seq": sess.last_seq,
            "snapshot": snapshot(db, sess)}


@router.post("/{sid}/end")
def end_session(sid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Owner-initiated end (for example from another device when a tab was lost).

    Closes the open interval at the last server-known checkpoint, never at 'now': unobserved time is not credited.
    """
    sess = _own(db, user, sid)
    if sess.ended_at is not None:
        return snapshot(db, sess)
    at = max(sess.last_event_at, sess.state_since)
    ev = EventIn(id=uuid.uuid4(), seq=sess.last_seq + 1, to_state="COMPLETED", reason="server_end", occurred_at=at)
    _ingest(db, user, sess, ev, "server", utcnow())
    db.commit()
    return snapshot(db, sess)
