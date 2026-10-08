"""Pure reporting math: local-day bounds, interval clipping, totals, streaks.

A local day is [00:00, next 00:00) in the user's timezone. On daylight-saving days it is 23 or 25 hours
long, so bounds are computed from wall-clock midnights and converted to UTC, never by adding 24 hours.
"""
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class Iv:
    kind: str
    source: str
    subject_id: str | None
    start: datetime
    end: datetime


def local_day_bounds(day: date, tz: ZoneInfo) -> tuple[datetime, datetime]:
    start = datetime.combine(day, datetime.min.time(), tzinfo=tz).astimezone(UTC)
    end = datetime.combine(day + timedelta(days=1), datetime.min.time(), tzinfo=tz).astimezone(UTC)
    return start, end


def clip(iv: Iv, start: datetime, end: datetime) -> Iv | None:
    s, e = max(iv.start, start), min(iv.end, end)
    if e <= s:
        return None
    return Iv(iv.kind, iv.source, iv.subject_id, s, e)


def clipped(ivs: list[Iv], start: datetime, end: datetime) -> list[Iv]:
    return [c for c in (clip(i, start, end) for i in ivs) if c]


def seconds(iv: Iv) -> int:
    return int((iv.end - iv.start).total_seconds())


def totals(ivs: list[Iv]) -> dict[str, int]:
    out = {"study_camera": 0, "study_manual": 0, "away": 0, "break": 0, "manual_pause": 0, "camera_unavailable": 0}
    for i in ivs:
        if i.kind == "study":
            out["study_manual" if i.source == "manual" else "study_camera"] += seconds(i)
        else:
            out[i.kind] += seconds(i)
    return out


def subject_breakdown(ivs: list[Iv]) -> dict[str | None, int]:
    acc: dict[str | None, int] = defaultdict(int)
    for i in ivs:
        if i.kind == "study":
            acc[i.subject_id] += seconds(i)
    return dict(acc)


def completion(study_seconds: int, target_minutes: int) -> dict:
    """Zero targets never divide; they report ratio None and over_target False."""
    target_s = target_minutes * 60
    if target_s <= 0:
        return {"ratio": None, "remaining_seconds": 0, "over_target": False, "over_seconds": 0}
    return {
        "ratio": study_seconds / target_s,
        "remaining_seconds": max(0, target_s - study_seconds),
        "over_target": study_seconds > target_s,
        "over_seconds": max(0, study_seconds - target_s),
    }


def block_completed(study_ivs: list[Iv], block_start: datetime, block_end: datetime, threshold: float = 0.8) -> bool:
    """A planned study block is completed when >= 80% of its window contains credited study time."""
    dur = (block_end - block_start).total_seconds()
    if dur <= 0:
        return False
    got = sum(seconds(c) for c in clipped(study_ivs, block_start, block_end))
    return got / dur >= threshold


def streak(qualifying: dict[date, bool], today: date) -> int:
    """Consecutive qualifying local days ending today, or yesterday while today is still in progress.

    A day qualifies when its target is > 0 and credited study time (camera + manual) >= target.
    """
    d = today if qualifying.get(today) else today - timedelta(days=1)
    n = 0
    while qualifying.get(d):
        n += 1
        d -= timedelta(days=1)
    return n
