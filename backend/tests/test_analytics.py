import uuid
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from app.modules.analytics import calc

DEV = "device-aaaa1111"


def iso(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


def utc(*a) -> datetime:
    return datetime(*a, tzinfo=UTC)


def record(user, segments, started=None, mode="camera", subject_id=None):
    """segments: list of (state, start_datetime); the last one should be COMPLETED."""
    body = {"device_id": DEV, "started_at": iso(started or segments[0][1]), "mode": mode}
    if subject_id:
        body["subject_id"] = subject_id
    s = user.post("/api/sessions", body).json()
    events = [{"id": str(uuid.uuid4()), "seq": i + 1, "to_state": st, "occurred_at": iso(t)}
              for i, (st, t) in enumerate(segments)]
    r = user.post(f"/api/sessions/{s['id']}/events", {"device_id": DEV, "events": events}).json()
    assert not r["rejected"], r
    return r["snapshot"]


# ---------- pure math ----------
def test_local_day_bounds_dst_lengths():
    ny = ZoneInfo("America/New_York")
    s, e = calc.local_day_bounds(date(2026, 3, 8), ny)  # spring forward
    assert (e - s) == timedelta(hours=23)
    s, e = calc.local_day_bounds(date(2026, 11, 1), ny)  # fall back
    assert (e - s) == timedelta(hours=25)
    s, e = calc.local_day_bounds(date(2026, 6, 1), ZoneInfo("Asia/Colombo"))
    assert (e - s) == timedelta(hours=24) and s == utc(2026, 5, 31, 18, 30)


def test_clip_splits_interval_at_local_midnight():
    tz = ZoneInfo("Asia/Colombo")
    iv = calc.Iv("study", "camera", None, utc(2026, 3, 2, 17, 30), utc(2026, 3, 2, 19, 30))  # 23:00 -> 01:00 local
    d1 = calc.clipped([iv], *calc.local_day_bounds(date(2026, 3, 2), tz))
    d2 = calc.clipped([iv], *calc.local_day_bounds(date(2026, 3, 3), tz))
    assert sum(map(calc.seconds, d1)) == 3600 and sum(map(calc.seconds, d2)) == 3600


def test_completion_handles_zero_target_and_over_target():
    z = calc.completion(5000, 0)
    assert z["ratio"] is None and z["over_target"] is False and z["remaining_seconds"] == 0
    o = calc.completion(7200, 60)
    assert o["ratio"] == 2.0 and o["over_target"] and o["over_seconds"] == 3600 and o["remaining_seconds"] == 0
    assert calc.completion(1800, 60)["remaining_seconds"] == 1800


def test_streak_rules():
    today = date(2026, 3, 10)
    q = {date(2026, 3, 9): True, date(2026, 3, 8): True, date(2026, 3, 6): True}
    assert calc.streak(q, today) == 2  # today not yet complete: streak counts back from yesterday
    q[today] = True
    assert calc.streak(q, today) == 3
    assert calc.streak({}, today) == 0


def test_block_completion_threshold():
    a = utc(2026, 3, 2, 3)
    block = (a, a + timedelta(minutes=40))
    ok = [calc.Iv("study", "camera", None, a, a + timedelta(minutes=33))]
    short = [calc.Iv("study", "camera", None, a, a + timedelta(minutes=30))]
    assert calc.block_completed(ok, *block) and not calc.block_completed(short, *block)


# ---------- API ----------
def test_daily_report_splits_across_local_midnight(user):
    user.put("/api/preferences", {"timezone": "Asia/Colombo"})
    user.put("/api/targets/2026-03-02", {"target_minutes": 60})
    user.put("/api/targets/2026-03-03", {"target_minutes": 60})
    record(user, [("STUDYING", utc(2026, 3, 2, 17, 30)), ("COMPLETED", utc(2026, 3, 2, 19, 30))])
    d2 = user.get("/api/analytics/daily?date=2026-03-02").json()
    d3 = user.get("/api/analytics/daily?date=2026-03-03").json()
    assert d2["camera_study_seconds"] == 3600 and d3["camera_study_seconds"] == 3600
    assert d2["completion_ratio"] == 1.0 and d2["completion_over_target"] is False


def test_daily_report_on_dst_day(user):
    user.put("/api/preferences", {"timezone": "America/New_York"})
    # 2026-03-08 is 23h long in New York; study across the 02:00->03:00 jump.
    record(user, [("STUDYING", utc(2026, 3, 8, 6, 0)), ("COMPLETED", utc(2026, 3, 8, 8, 0))])  # 01:00 EST -> 04:00 EDT
    d = user.get("/api/analytics/daily?date=2026-03-08").json()
    assert d["day_length_hours"] == 23.0
    assert d["camera_study_seconds"] == 7200  # elapsed time, not wall-clock difference


def test_separate_totals_and_subject_breakdown(user):
    maths = user.post("/api/subjects", {"name": "Maths", "color": "#336699"}).json()
    t = utc(2026, 3, 2, 3, 0)
    record(user, [("STUDYING", t), ("AWAY", t + timedelta(minutes=30)), ("STUDYING", t + timedelta(minutes=35)),
                  ("BREAK", t + timedelta(minutes=55)), ("MANUAL_PAUSE", t + timedelta(minutes=60)),
                  ("CAMERA_UNAVAILABLE", t + timedelta(minutes=62)), ("COMPLETED", t + timedelta(minutes=70))],
           subject_id=maths["id"])
    d = user.get("/api/analytics/daily?date=2026-03-02").json()
    assert d["camera_study_seconds"] == (30 + 20) * 60
    assert d["away_seconds"] == 300 and d["break_seconds"] == 300
    assert d["manual_pause_seconds"] == 120 and d["camera_unavailable_seconds"] == 480
    assert d["subjects"][0]["name"] == "Maths" and d["subjects"][0]["seconds"] == 3000
    assert [i["kind"] for i in d["timeline"]] == ["study", "away", "study", "break", "manual_pause", "camera_unavailable"]


def test_manual_time_reported_separately_but_counts_toward_target(user):
    user.put("/api/targets/2026-03-02", {"target_minutes": 60})
    t = utc(2026, 3, 2, 3, 0)
    record(user, [("STUDYING", t), ("BREAK", t + timedelta(minutes=30))], mode="manual")
    user.post("/api/sessions/%s/end" % user.get("/api/sessions/active").json()["id"])
    record(user, [("STUDYING", t + timedelta(hours=2)), ("COMPLETED", t + timedelta(hours=2, minutes=30))])
    d = user.get("/api/analytics/daily?date=2026-03-02").json()
    assert d["manual_study_seconds"] == 1800 and d["camera_study_seconds"] == 1800
    assert d["study_seconds"] == 3600 and d["completion_ratio"] == 1.0


def test_over_target_and_zero_target(user):
    user.put("/api/targets/2026-03-02", {"target_minutes": 30})
    user.put("/api/targets/2026-03-03", {"target_minutes": 0})
    t = utc(2026, 3, 2, 3, 0)
    record(user, [("STUDYING", t), ("COMPLETED", t + timedelta(hours=1))])
    over = user.get("/api/analytics/daily?date=2026-03-02").json()
    assert over["completion_over_target"] and over["completion_over_seconds"] == 1800
    zero = user.get("/api/analytics/daily?date=2026-03-03").json()
    assert zero["completion_ratio"] is None


def test_planned_vs_actual_and_completed_blocks(user):
    t = utc(2026, 3, 2, 3, 0)
    for i in range(2):
        s = t + timedelta(minutes=50 * i)
        user.post("/api/schedule", {"title": "blk", "start_at": iso(s), "end_at": iso(s + timedelta(minutes=40))})
    user.post("/api/schedule", {"kind": "break", "title": "b", "start_at": iso(t + timedelta(minutes=40)),
                                "end_at": iso(t + timedelta(minutes=50))})
    record(user, [("STUDYING", t), ("AWAY", t + timedelta(minutes=40)), ("STUDYING", t + timedelta(minutes=50)),
                  ("COMPLETED", t + timedelta(minutes=70))])
    d = user.get("/api/analytics/daily?date=2026-03-02").json()
    assert d["planned_blocks"] == 2 and d["completed_blocks"] == 1  # second block only 20/40 min
    assert d["planned_study_seconds"] == 4800 and d["planned_break_seconds"] == 600
    assert [p["completed"] for p in d["planned"] if p["kind"] == "study"] == [True, False]


def test_weekly_and_streak(user):
    user.put("/api/preferences", {"timezone": "Asia/Colombo"})
    now = datetime.now(UTC)
    tz = ZoneInfo("Asia/Colombo")
    local_today = now.astimezone(tz).date()
    user.put(f"/api/targets/{local_today}", {"target_minutes": 30})
    yesterday = local_today - timedelta(days=1)
    user.put(f"/api/targets/{yesterday}", {"target_minutes": 30})
    for d in (yesterday,):
        start = datetime.combine(d, datetime.min.time(), tzinfo=tz).astimezone(UTC) + timedelta(hours=10)
        record(user, [("STUDYING", start), ("COMPLETED", start + timedelta(minutes=45))])
    w = user.get("/api/analytics/weekly").json()
    assert len(w["days"]) == 7 and w["total_study_seconds"] in (0, 2700)
    assert user.get("/api/analytics/daily").json()["streak_days"] == 1  # yesterday only; today in progress


def test_csv_exports(user):
    user.post("/api/subjects", {"name": "=cmd()"})
    sub = user.get("/api/subjects").json()[0]
    t = utc(2026, 3, 2, 3, 0)
    record(user, [("STUDYING", t), ("COMPLETED", t + timedelta(minutes=30))], subject_id=sub["id"])
    s = user.get("/api/export/summary.csv?from=2026-03-02&to=2026-03-03")
    assert s.headers["content-type"].startswith("text/csv")
    lines = s.text.strip().splitlines()
    assert lines[0].startswith("date,timezone") and "camera_detected_study_seconds" in lines[0]
    assert lines[1].split(",")[3] == "1800"
    iv = user.get("/api/export/intervals.csv?from=2026-03-02&to=2026-03-02").text
    assert "'=cmd()" in iv and "=cmd()" not in iv.replace("'=cmd()", "")  # formula injection neutralised
    assert user.get("/api/export/summary.csv?from=2026-03-05&to=2026-03-01").status_code == 422


def test_analytics_never_include_other_users(user, other):
    t = utc(2026, 3, 2, 3, 0)
    record(user, [("STUDYING", t), ("COMPLETED", t + timedelta(minutes=30))])
    d = other.get("/api/analytics/daily?date=2026-03-02").json()
    assert d["study_seconds"] == 0 and d["timeline"] == []
