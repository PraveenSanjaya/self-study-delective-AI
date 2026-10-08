"""Pure study/break block generation. No database, no clock: deterministic and unit-testable.

Example: target 660 min, block 40, break 10 ->
16 x 40-minute blocks + 1 x 20-minute block, 16 breaks of 10 min, none after the last block.
Study target 660; timetable duration 820.
"""
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class Block:
    kind: str  # study | break
    start: datetime
    end: datetime

    @property
    def minutes(self) -> int:
        return int((self.end - self.start).total_seconds() // 60)


@dataclass
class Plan:
    blocks: list[Block]
    study_minutes: int
    break_minutes: int
    total_minutes: int
    finish_at: datetime | None
    window_end: datetime
    fits: bool
    shortfall_minutes: int  # study minutes that do not fit before window_end
    options: list[dict] = field(default_factory=list)


def parse_hhmm(v: str) -> time:
    h, m = v.split(":")
    return time(int(h), int(m))


def local_to_utc(day: date, hhmm: str, tz: ZoneInfo) -> datetime:
    from datetime import UTC

    return datetime.combine(day, parse_hhmm(hhmm), tzinfo=tz).astimezone(UTC)


def _build(
    target: int, block: int, short_b: int, long_b: int | None, long_every: int | None, start: datetime
) -> list[Block]:
    out: list[Block] = []
    t, remaining, n = start, target, 0
    while remaining > 0:
        length = min(block, remaining)
        out.append(Block("study", t, t + timedelta(minutes=length)))
        t += timedelta(minutes=length)
        remaining -= length
        n += 1
        if remaining > 0:  # never a compulsory break after the final block
            is_long = bool(long_every and long_b and n % long_every == 0)
            bl = long_b if is_long and long_b else short_b
            if bl > 0:
                out.append(Block("break", t, t + timedelta(minutes=bl)))
                t += timedelta(minutes=bl)
    return out


def _total(target: int, block: int, short_b: int, long_b: int | None, long_every: int | None) -> int:
    base = datetime(2000, 1, 1)
    blocks = _build(target, block, short_b, long_b, long_every, base)
    return int((blocks[-1].end - base).total_seconds() // 60) if blocks else 0


def generate(
    *,
    target_minutes: int,
    block_minutes: int,
    short_break_minutes: int,
    long_break_minutes: int | None,
    long_break_every: int | None,
    start: datetime,
    window_end: datetime,
) -> Plan:
    if block_minutes <= 0:
        raise ValueError("block_minutes must be positive")
    blocks = _build(target_minutes, block_minutes, short_break_minutes, long_break_minutes, long_break_every, start)
    study = sum(b.minutes for b in blocks if b.kind == "study")
    brk = sum(b.minutes for b in blocks if b.kind == "break")
    finish = blocks[-1].end if blocks else None
    fits = finish is None or finish <= window_end
    available = max(0, int((window_end - start).total_seconds() // 60))

    shortfall, options = 0, []
    if not fits:
        # Study minutes achievable inside the window with the same block/break layout.
        lo = 0
        for cand in range(target_minutes, -1, -1):
            if _total(cand, block_minutes, short_break_minutes, long_break_minutes, long_break_every) <= available:
                lo = cand
                break
        shortfall = target_minutes - lo
        options.append({"type": "reduce_target", "target_minutes": lo, "note": f"Reduce the target by {shortfall} min"})
        need = _total(target_minutes, block_minutes, short_break_minutes, long_break_minutes, long_break_every)
        options.append(
            {
                "type": "extend_window",
                "window_end": (start + timedelta(minutes=need)).isoformat(),
                "extra_minutes": need - available,
                "note": f"Extend the study window by {need - available} min",
            }
        )
        n_blocks = len([b for b in blocks if b.kind == "study"])
        if n_blocks > 1 and target_minutes <= available:
            max_break = (available - target_minutes) // (n_blocks - 1)
            options.append({"type": "shorten_breaks", "break_minutes": int(max_break), "note": f"Use breaks of at most {int(max_break)} min"})
        for cand_block in range(block_minutes + 5, 241, 5):
            if _total(target_minutes, cand_block, short_break_minutes, long_break_minutes, long_break_every) <= available:
                options.append({"type": "longer_blocks", "block_minutes": cand_block, "note": f"Use {cand_block}-minute blocks"})
                break
    return Plan(
        blocks=blocks,
        study_minutes=study,
        break_minutes=brk,
        total_minutes=study + brk,
        finish_at=finish,
        window_end=window_end,
        fits=fits,
        shortfall_minutes=shortfall,
        options=options,
    )
