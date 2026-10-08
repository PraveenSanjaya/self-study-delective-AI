import csv
import io
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.deps import current_user
from app.errors import ApiError
from app.models import DailyTarget, ScheduleEntry, SessionInterval, StudySession, Subject, User
from app.modules.analytics import calc
from app.modules.planning.router import get_prefs
from app.modules.tracking.reducer import KIND

router = APIRouter(prefix="/api", tags=["analytics"])


def load_intervals(db: Session, user: User, start: datetime, end: datetime) -> list[calc.Iv]:
    rows = db.scalars(
        select(SessionInterval).where(
            SessionInterval.user_id == user.id, SessionInterval.start_at < end, SessionInterval.end_at > start
        )
    )
    out = [calc.Iv(r.kind, r.source, str(r.subject_id) if r.subject_id else None, r.start_at, r.end_at) for r in rows]
    # An in-progress session counts up to its last checkpoint, never to the present moment.
    for s in db.scalars(select(StudySession).where(StudySession.user_id == user.id, StudySession.ended_at.is_(None))):
        kind = KIND.get(s.state)
        known = max(s.last_event_at, s.state_since)
        if kind and known > s.state_since and s.state_since < end and known > start:
            out.append(
                calc.Iv(kind, "manual" if s.mode == "manual" else "camera",
                        str(s.subject_id) if s.subject_id else None, s.state_since, known)
            )
    return out


def _targets(db: Session, user: User, days: list[date], default: int) -> dict[date, int]:
    rows = db.scalars(
        select(DailyTarget).where(DailyTarget.user_id == user.id, DailyTarget.local_date.in_(days))
    )
    m = {r.local_date: r.target_minutes for r in rows}
    return {d: m.get(d, default) for d in days}


def _daily(db: Session, user: User, tz: ZoneInfo, day: date, target: int, all_ivs: list[calc.Iv], detail: bool) -> dict:
    start, end = calc.local_day_bounds(day, tz)
    ivs = calc.clipped(all_ivs, start, end)
    t = calc.totals(ivs)
    study = t["study_camera"] + t["study_manual"]
    entries = list(
        db.scalars(
            select(ScheduleEntry).where(
                ScheduleEntry.user_id == user.id, ScheduleEntry.start_at < end, ScheduleEntry.end_at > start
            )
        )
    )
    planned_study = sum(int((min(e.end_at, end) - max(e.start_at, start)).total_seconds()) for e in entries if e.kind == "study")
    planned_break = sum(int((min(e.end_at, end) - max(e.start_at, start)).total_seconds()) for e in entries if e.kind == "break")
    study_ivs = [i for i in ivs if i.kind == "study"]
    blocks = [e for e in entries if e.kind == "study"]
    done = sum(1 for e in blocks if calc.block_completed(study_ivs, e.start_at, e.end_at))
    out = {
        "date": day.isoformat(),
        "timezone": tz.key,
        "day_length_hours": round((end - start).total_seconds() / 3600, 2),
        "target_minutes": target,
        "camera_study_seconds": t["study_camera"],
        "manual_study_seconds": t["study_manual"],
        "study_seconds": study,
        "away_seconds": t["away"],
        "break_seconds": t["break"],
        "planned_break_seconds": planned_break,
        "manual_pause_seconds": t["manual_pause"],
        "camera_unavailable_seconds": t["camera_unavailable"],
        "planned_study_seconds": planned_study,
        "planned_blocks": len(blocks),
        "completed_blocks": done,
        **{f"completion_{k}": v for k, v in calc.completion(study, target).items()},
    }
    if detail:
        subs = {str(s.id): s for s in db.scalars(select(Subject).where(Subject.user_id == user.id))}
        out["subjects"] = [
            {"subject_id": sid, "name": subs[sid].name if sid in subs else "No subject",
             "color": subs[sid].color if sid in subs else "#8a8f98", "seconds": secs}
            for sid, secs in sorted(calc.subject_breakdown(ivs).items(), key=lambda kv: -kv[1])
        ]
        out["timeline"] = [
            {"kind": i.kind, "source": i.source, "subject_id": i.subject_id,
             "start_at": i.start.isoformat(), "end_at": i.end.isoformat()}
            for i in sorted(ivs, key=lambda i: i.start)
        ]
        out["planned"] = [
            {"id": str(e.id), "kind": e.kind, "title": e.title, "start_at": e.start_at.isoformat(),
             "end_at": e.end_at.isoformat(),
             "completed": e.kind == "study" and calc.block_completed(study_ivs, e.start_at, e.end_at),
             "actual_study_seconds": sum(calc.seconds(c) for c in calc.clipped(study_ivs, e.start_at, e.end_at))
             if e.kind == "study" else None}
            for e in sorted(entries, key=lambda e: e.start_at)
        ]
    return out


def _streak(db: Session, user: User, tz: ZoneInfo, today: date, default_target: int) -> int:
    days = [today - timedelta(days=i) for i in range(60)]
    lo, _ = calc.local_day_bounds(days[-1], tz)
    _, hi = calc.local_day_bounds(today, tz)
    ivs = load_intervals(db, user, lo, hi)
    targets = _targets(db, user, days, default_target)
    q = {}
    for d in days:
        s, e = calc.local_day_bounds(d, tz)
        t = calc.totals(calc.clipped(ivs, s, e))
        q[d] = targets[d] > 0 and (t["study_camera"] + t["study_manual"]) >= targets[d] * 60
    return calc.streak(q, today)


def today_for(tz: ZoneInfo) -> date:
    return datetime.now(UTC).astimezone(tz).date()


@router.get("/analytics/daily")
def daily(day: date | None = Query(default=None, alias="date"), user: User = Depends(current_user), db: Session = Depends(get_db)):
    prefs = get_prefs(db, user)
    tz = ZoneInfo(prefs.timezone)
    day = day or today_for(tz)
    start, end = calc.local_day_bounds(day, tz)
    ivs = load_intervals(db, user, start, end)
    target = _targets(db, user, [day], prefs.daily_target_minutes)[day]
    out = _daily(db, user, tz, day, target, ivs, detail=True)
    out["streak_days"] = _streak(db, user, tz, today_for(tz), prefs.daily_target_minutes)
    return out


@router.get("/analytics/weekly")
def weekly(week_start: date | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    prefs = get_prefs(db, user)
    tz = ZoneInfo(prefs.timezone)
    today = today_for(tz)
    monday = week_start or (today - timedelta(days=today.weekday()))
    days = [monday + timedelta(days=i) for i in range(7)]
    lo, _ = calc.local_day_bounds(days[0], tz)
    _, hi = calc.local_day_bounds(days[-1], tz)
    ivs = load_intervals(db, user, lo, hi)
    targets = _targets(db, user, days, prefs.daily_target_minutes)
    items = [_daily(db, user, tz, d, targets[d], ivs, detail=False) for d in days]
    study = sum(i["study_seconds"] for i in items)
    target_total = sum(i["target_minutes"] for i in items) * 60
    subs = {str(s.id): s for s in db.scalars(select(Subject).where(Subject.user_id == user.id))}
    breakdown = calc.subject_breakdown(calc.clipped(ivs, lo, hi))
    return {
        "week_start": monday.isoformat(),
        "timezone": tz.key,
        "days": items,
        "total_study_seconds": study,
        "total_target_seconds": target_total,
        "total_break_seconds": sum(i["break_seconds"] for i in items),
        "total_away_seconds": sum(i["away_seconds"] for i in items),
        "days_met_target": sum(1 for i in items if i["target_minutes"] > 0 and i["study_seconds"] >= i["target_minutes"] * 60),
        "average_study_seconds": study // 7,
        **{f"completion_{k}": v for k, v in calc.completion(study, target_total // 60).items()},
        "subjects": [
            {"subject_id": sid, "name": subs[sid].name if sid in subs else "No subject",
             "color": subs[sid].color if sid in subs else "#8a8f98", "seconds": secs}
            for sid, secs in sorted(breakdown.items(), key=lambda kv: -kv[1])
        ],
        "streak_days": _streak(db, user, tz, today, prefs.daily_target_minutes),
    }


# ---------- CSV export ----------
def _csv_safe(v: str) -> str:
    return "'" + v if v[:1] in ("=", "+", "-", "@") else v


def _range(prefs, start: date, end: date) -> tuple[ZoneInfo, datetime, datetime]:
    if end < start or (end - start).days > 366:
        raise ApiError(422, "validation_error", "Range must be 1-367 days")
    tz = ZoneInfo(prefs.timezone)
    return tz, calc.local_day_bounds(start, tz)[0], calc.local_day_bounds(end, tz)[1]


@router.get("/export/summary.csv")
def export_summary(start: date = Query(alias="from"), end: date = Query(alias="to"), user: User = Depends(current_user), db: Session = Depends(get_db)):
    prefs = get_prefs(db, user)
    tz, lo, hi = _range(prefs, start, end)
    ivs = load_intervals(db, user, lo, hi)
    days = [start + timedelta(days=i) for i in range((end - start).days + 1)]
    targets = _targets(db, user, days, prefs.daily_target_minutes)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["date", "timezone", "target_minutes", "camera_detected_study_seconds", "manually_tracked_study_seconds",
                "away_seconds", "break_seconds", "manual_pause_seconds", "camera_unavailable_seconds", "completion_ratio"])
    for d in days:
        r = _daily(db, user, tz, d, targets[d], ivs, detail=False)
        ratio = r["completion_ratio"]
        w.writerow([r["date"], tz.key, r["target_minutes"], r["camera_study_seconds"], r["manual_study_seconds"],
                    r["away_seconds"], r["break_seconds"], r["manual_pause_seconds"], r["camera_unavailable_seconds"],
                    "" if ratio is None else f"{ratio:.4f}"])
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="summary_{start}_{end}.csv"'})


@router.get("/export/intervals.csv")
def export_intervals(start: date = Query(alias="from"), end: date = Query(alias="to"), user: User = Depends(current_user), db: Session = Depends(get_db)):
    prefs = get_prefs(db, user)
    tz, lo, hi = _range(prefs, start, end)
    subs = {str(s.id): s.name for s in db.scalars(select(Subject).where(Subject.user_id == user.id))}
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["kind", "source", "subject", "start_utc", "end_utc", "start_local", "end_local", "seconds"])
    for i in sorted(load_intervals(db, user, lo, hi), key=lambda i: i.start):
        c = calc.clip(i, lo, hi)
        if c:
            w.writerow([c.kind, c.source, _csv_safe(subs.get(c.subject_id or "", "")), c.start.isoformat(),
                        c.end.isoformat(), c.start.astimezone(tz).isoformat(), c.end.astimezone(tz).isoformat(), calc.seconds(c)])
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="intervals_{start}_{end}.csv"'})
