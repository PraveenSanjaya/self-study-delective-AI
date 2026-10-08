import uuid
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db, utcnow
from app.deps import current_user
from app.errors import ApiError
from app.models import (
    CameraCalibrationSettings,
    DailyTarget,
    ScheduleEntry,
    Subject,
    User,
    UserPreferences,
)
from app.modules.integrations import service as gsvc
from app.modules.planning import generator
from app.modules.planning import schemas as s

router = APIRouter(prefix="/api", tags=["planning"])


def get_prefs(db: Session, user: User) -> UserPreferences:
    p = db.get(UserPreferences, user.id)
    if p is None:
        p = UserPreferences(user_id=user.id)
        db.add(p)
        db.flush()
    return p


# ---------- preferences ----------
@router.get("/preferences", response_model=s.PreferencesOut)
def get_preferences(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return get_prefs(db, user)


@router.put("/preferences", response_model=s.PreferencesOut)
def put_preferences(body: s.PreferencesIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    p = get_prefs(db, user)
    for k, v in body.model_dump(exclude_unset=True).items():
        setattr(p, k, v)
    if (p.long_break_every is None) != (p.long_break_minutes is None):
        raise ApiError(422, "validation_error", "long_break_every and long_break_minutes must be set together")
    if p.availability_start >= p.availability_end:
        raise ApiError(422, "validation_error", "availability_start must be before availability_end")
    db.commit()
    return p


# ---------- subjects ----------
def _own_subject(db: Session, user: User, sid: uuid.UUID | None) -> Subject | None:
    if sid is None:
        return None
    sub = db.get(Subject, sid)
    if sub is None or sub.user_id != user.id:
        raise ApiError(404, "not_found", "Subject not found")
    return sub


@router.get("/subjects", response_model=list[s.SubjectOut])
def list_subjects(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return list(db.scalars(select(Subject).where(Subject.user_id == user.id).order_by(Subject.name)))


@router.post("/subjects", response_model=s.SubjectOut, status_code=201)
def create_subject(body: s.SubjectIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if db.scalar(select(Subject).where(Subject.user_id == user.id, Subject.name == body.name)):
        raise ApiError(409, "duplicate", "A subject with this name already exists")
    sub = Subject(user_id=user.id, **body.model_dump())
    db.add(sub)
    db.commit()
    return sub


@router.put("/subjects/{sid}", response_model=s.SubjectOut)
def update_subject(
    sid: uuid.UUID, body: s.SubjectIn, user: User = Depends(current_user), db: Session = Depends(get_db)
):
    sub = _own_subject(db, user, sid)
    for k, v in body.model_dump().items():
        setattr(sub, k, v)
    db.commit()
    return sub


@router.delete("/subjects/{sid}", status_code=204)
def delete_subject(sid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.delete(_own_subject(db, user, sid))
    db.commit()


# ---------- daily targets ----------
def effective_target(db: Session, user: User, day: date) -> int:
    row = db.scalar(select(DailyTarget).where(DailyTarget.user_id == user.id, DailyTarget.local_date == day))
    return row.target_minutes if row else get_prefs(db, user).daily_target_minutes


@router.get("/targets/{day}", response_model=s.TargetOut)
def get_target(day: date, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return s.TargetOut(local_date=day, target_minutes=effective_target(db, user, day))


@router.put("/targets/{day}", response_model=s.TargetOut)
def put_target(day: date, body: s.TargetIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    row = db.scalar(select(DailyTarget).where(DailyTarget.user_id == user.id, DailyTarget.local_date == day))
    if row:
        row.target_minutes = body.target_minutes
    else:
        db.add(DailyTarget(user_id=user.id, local_date=day, target_minutes=body.target_minutes))
    db.commit()
    return s.TargetOut(local_date=day, target_minutes=body.target_minutes)


# ---------- camera calibration (thresholds only, no images) ----------
@router.get("/calibration", response_model=s.CalibrationOut)
def get_calibration(user: User = Depends(current_user), db: Session = Depends(get_db)):
    row = db.get(CameraCalibrationSettings, user.id)
    return row or s.CalibrationOut()


@router.put("/calibration", response_model=s.CalibrationOut)
def put_calibration(body: s.CalibrationIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    row = db.get(CameraCalibrationSettings, user.id)
    if row is None:
        row = CameraCalibrationSettings(user_id=user.id)
        db.add(row)
    for k, v in body.model_dump().items():
        setattr(row, k, v)
    row.calibrated_at = utcnow()
    db.commit()
    return row


# ---------- schedule ----------
def find_overlaps(
    db: Session, user: User, start: datetime, end: datetime, exclude: set[uuid.UUID]
) -> list[ScheduleEntry]:
    q = select(ScheduleEntry).where(
        ScheduleEntry.user_id == user.id, ScheduleEntry.start_at < end, ScheduleEntry.end_at > start
    )
    return [e for e in db.scalars(q) if e.id not in exclude]


def _overlap_error(conflicts: list[ScheduleEntry]) -> ApiError:
    return ApiError(
        409,
        "schedule_overlap",
        "The entry overlaps an existing entry. Nothing was moved automatically.",
        [
            {
                "id": str(c.id),
                "title": c.title,
                "start_at": c.start_at.isoformat(),
                "end_at": c.end_at.isoformat(),
            }
            for c in conflicts
        ],
    )


def _pairwise_overlap(items: list[tuple[datetime, datetime]]) -> bool:
    items = sorted(items)
    return any(items[i][1] > items[i + 1][0] for i in range(len(items) - 1))


@router.get("/schedule", response_model=list[s.ScheduleOut])
def list_schedule(
    start: datetime = Query(alias="from"),
    end: datetime = Query(alias="to"),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    q = (
        select(ScheduleEntry)
        .where(ScheduleEntry.user_id == user.id, ScheduleEntry.start_at < end, ScheduleEntry.end_at > start)
        .order_by(ScheduleEntry.start_at)
        .limit(2000)
    )
    return list(db.scalars(q))


def expand_recurrence(body: s.ScheduleIn, tz: ZoneInfo) -> list[tuple[datetime, datetime]]:
    """Weekly recurrence keeps the local wall-clock time (DST-aware) and the absolute duration."""
    if body.recurrence is None:
        return [(body.start_at, body.end_at)]
    local_start = body.start_at.astimezone(tz)
    duration = body.end_at - body.start_at
    monday = (local_start - timedelta(days=local_start.weekday())).date()
    out = []
    for w in range(body.recurrence.weeks):
        for wd in body.recurrence.weekdays:
            day = monday + timedelta(weeks=w, days=wd)
            occ = datetime.combine(day, local_start.timetz().replace(tzinfo=None), tzinfo=tz).astimezone(UTC)
            if occ >= body.start_at - timedelta(seconds=1):
                out.append((occ, occ + duration))
    return out


@router.post("/schedule", response_model=list[s.ScheduleOut], status_code=201)
def create_schedule(body: s.ScheduleIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_subject(db, user, body.subject_id)
    tz = ZoneInfo(get_prefs(db, user).timezone)
    spans = expand_recurrence(body, tz)
    if _pairwise_overlap(spans):
        raise ApiError(422, "validation_error", "Recurrence produces overlapping entries")
    for st, en in spans:
        c = find_overlaps(db, user, st, en, set())
        if c:
            raise _overlap_error(c)
    series = uuid.uuid4() if body.recurrence else None
    rows = [
        ScheduleEntry(
            user_id=user.id, kind=body.kind, title=body.title, notes=body.notes,
            subject_id=body.subject_id, start_at=st, end_at=en, series_id=series,
        )
        for st, en in spans
    ]
    db.add_all(rows)
    db.commit()
    for r in rows:
        gsvc.on_entry_changed(db, user, r)
    return rows


def _own_entry(db: Session, user: User, eid: uuid.UUID) -> ScheduleEntry:
    e = db.get(ScheduleEntry, eid)
    if e is None or e.user_id != user.id:
        raise ApiError(404, "not_found", "Schedule entry not found")
    return e


@router.patch("/schedule/{eid}", response_model=s.ScheduleOut)
def patch_schedule(
    eid: uuid.UUID, body: s.SchedulePatch, user: User = Depends(current_user), db: Session = Depends(get_db)
):
    e = _own_entry(db, user, eid)
    fields = body.model_dump(exclude_unset=True, exclude={"scope"})
    if "subject_id" in fields:
        _own_subject(db, user, fields["subject_id"])
    new_start = fields.get("start_at", e.start_at)
    new_end = fields.get("end_at", e.end_at)
    if new_end <= new_start:
        raise ApiError(422, "validation_error", "end_at must be after start_at")
    moved = "start_at" in fields or "end_at" in fields
    targets = [e]
    if body.scope == "series" and e.series_id and moved:
        targets = list(
            db.scalars(
                select(ScheduleEntry).where(ScheduleEntry.series_id == e.series_id, ScheduleEntry.user_id == user.id)
            )
        )
    shift = new_start - e.start_at
    duration = new_end - new_start
    ids = {t.id for t in targets}
    if moved:
        for t in targets:
            st = new_start if t is e else t.start_at + shift
            c = find_overlaps(db, user, st, st + duration, ids)
            if c:
                raise _overlap_error(c)
    for t in targets:
        for k, v in fields.items():
            if k not in ("start_at", "end_at"):
                setattr(t, k, v)
        if moved:
            t.start_at = new_start if t is e else t.start_at + shift
            t.end_at = t.start_at + duration
    db.commit()
    for t in targets:
        gsvc.on_entry_changed(db, user, t)
    return e


@router.delete("/schedule/{eid}", status_code=204)
def delete_schedule(eid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e = _own_entry(db, user, eid)
    gsvc.on_entry_deleted(db, user, e)
    db.delete(e)
    db.commit()


# ---------- generation ----------
def build_plan(db: Session, user: User, body: s.PlanIn):
    p = get_prefs(db, user)
    tz = ZoneInfo(p.timezone)
    target = body.target_minutes if body.target_minutes is not None else effective_target(db, user, body.date)
    if target <= 0:
        raise ApiError(422, "validation_error", "Daily target is zero; nothing to schedule")
    start = generator.local_to_utc(body.date, body.start_time or p.availability_start, tz)
    wend = generator.local_to_utc(body.date, body.window_end or p.availability_end, tz)
    if wend <= start:
        raise ApiError(422, "validation_error", "window_end must be after start_time")
    long_b = body.long_break_minutes if body.long_break_minutes is not None else p.long_break_minutes
    long_e = body.long_break_every if body.long_break_every is not None else p.long_break_every
    plan = generator.generate(
        target_minutes=target,
        block_minutes=body.block_minutes or p.block_minutes,
        short_break_minutes=p.short_break_minutes if body.short_break_minutes is None else body.short_break_minutes,
        long_break_minutes=long_b,
        long_break_every=long_e if long_b else None,
        start=start,
        window_end=wend,
    )
    return plan, tz


def _plan_json(plan: generator.Plan, tz: ZoneInfo) -> dict:
    return {
        "blocks": [
            {
                "kind": b.kind,
                "start_at": b.start.isoformat(),
                "end_at": b.end.isoformat(),
                "minutes": b.minutes,
                "local_start": b.start.astimezone(tz).strftime("%H:%M"),
                "local_end": b.end.astimezone(tz).strftime("%H:%M"),
            }
            for b in plan.blocks
        ],
        "study_minutes": plan.study_minutes,
        "break_minutes": plan.break_minutes,
        "total_minutes": plan.total_minutes,
        "finish_at": plan.finish_at.isoformat() if plan.finish_at else None,
        "finish_local": plan.finish_at.astimezone(tz).strftime("%H:%M") if plan.finish_at else None,
        "window_end": plan.window_end.isoformat(),
        "fits": plan.fits,
        "shortfall_minutes": plan.shortfall_minutes,
        "options": plan.options,
    }


@router.post("/schedule/plan")
def preview_plan(body: s.PlanIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    plan, tz = build_plan(db, user, body)
    return _plan_json(plan, tz)


@router.post("/schedule/plan/commit", response_model=list[s.ScheduleOut], status_code=201)
def commit_plan(body: s.PlanIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_subject(db, user, body.subject_id)
    plan, tz = build_plan(db, user, body)
    if not plan.fits:
        raise ApiError(
            422, "target_does_not_fit", "The target does not fit the availability window", _plan_json(plan, tz)
        )
    for b in plan.blocks:
        c = find_overlaps(db, user, b.start, b.end, set())
        if c:
            raise _overlap_error(c)
    series = uuid.uuid4()
    rows = [
        ScheduleEntry(
            user_id=user.id,
            kind=b.kind,
            title="Study block" if b.kind == "study" else "Break",
            subject_id=body.subject_id if b.kind == "study" else None,
            start_at=b.start,
            end_at=b.end,
            series_id=series,
        )
        for b in plan.blocks
    ]
    db.add_all(rows)
    db.commit()
    return rows
