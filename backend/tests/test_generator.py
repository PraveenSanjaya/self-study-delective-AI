from datetime import UTC, datetime, timedelta

from app.modules.planning import generator as gen

START = datetime(2026, 3, 2, 2, 30, tzinfo=UTC)  # 08:00 in Asia/Colombo (UTC+5:30)


def plan(target=660, block=40, brk=10, window_minutes=24 * 60, long_b=None, long_every=None):
    return gen.generate(
        target_minutes=target, block_minutes=block, short_break_minutes=brk,
        long_break_minutes=long_b, long_break_every=long_every,
        start=START, window_end=START + timedelta(minutes=window_minutes),
    )


def test_660_minute_target_example():
    p = plan()
    study = [b for b in p.blocks if b.kind == "study"]
    breaks = [b for b in p.blocks if b.kind == "break"]
    assert [b.minutes for b in study] == [40] * 16 + [20]
    assert len(breaks) == 16 and all(b.minutes == 10 for b in breaks)
    assert p.study_minutes == 660  # breaks are excluded from the target
    assert p.break_minutes == 160
    assert p.total_minutes == 820  # timetable duration includes planned breaks
    assert p.blocks[-1].kind == "study"  # no compulsory break after the final block
    assert p.finish_at == START + timedelta(minutes=820)
    assert p.fits and p.shortfall_minutes == 0


def test_blocks_are_contiguous_and_never_overlap():
    p = plan()
    for a, b in zip(p.blocks, p.blocks[1:], strict=False):
        assert a.end == b.start


def test_exact_multiple_has_no_trailing_break():
    p = plan(target=80)
    assert [(b.kind, b.minutes) for b in p.blocks] == [("study", 40), ("break", 10), ("study", 40)]


def test_long_break_replaces_short_break_every_n_blocks():
    p = plan(target=40 * 6, long_b=30, long_every=3)
    assert [b.minutes for b in p.blocks if b.kind == "break"] == [10, 10, 30, 10, 10]


def test_shortfall_and_options_are_reported_not_applied():
    p = plan(window_minutes=600)  # 10 h window cannot hold 820 min
    assert not p.fits
    assert p.shortfall_minutes > 0
    kinds = {o["type"] for o in p.options}
    assert {"reduce_target", "extend_window"} <= kinds
    reduce = next(o for o in p.options if o["type"] == "reduce_target")
    assert plan(target=reduce["target_minutes"], window_minutes=600).fits
    assert not plan(target=reduce["target_minutes"] + 1, window_minutes=600).fits
    ext = next(o for o in p.options if o["type"] == "extend_window")
    assert ext["extra_minutes"] == 820 - 600


def test_shorten_breaks_option_fits():
    p = plan(window_minutes=700)
    opt = next(o for o in p.options if o["type"] == "shorten_breaks")
    assert plan(brk=opt["break_minutes"], window_minutes=700).fits


def test_zero_break_length():
    p = plan(target=120, brk=0)
    assert all(b.kind == "study" for b in p.blocks)
