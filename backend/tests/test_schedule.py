def entry(start, end, **kw):
    return {"title": "x", "start_at": start, "end_at": end, **kw}


RANGE = "from=2026-03-01T00:00:00Z&to=2026-04-01T00:00:00Z"


def test_overlap_is_rejected_and_nothing_moves(user):
    a = user.post("/api/schedule", entry("2026-03-02T03:00:00Z", "2026-03-02T04:00:00Z")).json()[0]
    r = user.post("/api/schedule", entry("2026-03-02T03:30:00Z", "2026-03-02T04:30:00Z"))
    assert r.status_code == 409 and r.json()["error"]["code"] == "schedule_overlap"
    assert r.json()["error"]["details"][0]["id"] == a["id"]
    assert user.post("/api/schedule", entry("2026-03-02T04:00:00Z", "2026-03-02T05:00:00Z")).status_code == 201
    got = user.get(f"/api/schedule?{RANGE}").json()
    assert [e["start_at"][11:16] for e in got] == ["03:00", "04:00"]


def test_drag_drop_move_validates_overlap(user):
    a = user.post("/api/schedule", entry("2026-03-02T03:00:00Z", "2026-03-02T04:00:00Z")).json()[0]
    user.post("/api/schedule", entry("2026-03-02T05:00:00Z", "2026-03-02T06:00:00Z"))
    bad = user.patch(f"/api/schedule/{a['id']}", {"start_at": "2026-03-02T04:30:00Z", "end_at": "2026-03-02T05:30:00Z"})
    assert bad.status_code == 409
    ok = user.patch(f"/api/schedule/{a['id']}", {"start_at": "2026-03-02T04:00:00Z", "end_at": "2026-03-02T05:00:00Z"})
    assert ok.status_code == 200 and ok.json()["start_at"].startswith("2026-03-02T04:00")


def test_self_overlap_on_move_is_allowed(user):
    a = user.post("/api/schedule", entry("2026-03-02T03:00:00Z", "2026-03-02T04:00:00Z")).json()[0]
    r = user.patch(f"/api/schedule/{a['id']}", {"start_at": "2026-03-02T03:10:00Z", "end_at": "2026-03-02T04:10:00Z"})
    assert r.status_code == 200


def test_end_before_start_rejected(user):
    assert user.post("/api/schedule", entry("2026-03-02T04:00:00Z", "2026-03-02T03:00:00Z")).status_code == 422
    assert user.post("/api/schedule", entry("2026-03-02T04:00:00", "2026-03-02T05:00:00")).status_code == 422


def test_weekly_recurrence_keeps_local_wall_clock_across_dst(user):
    user.put("/api/preferences", {"timezone": "America/New_York"})
    # Sat 2026-03-07 09:00 EST (14:00Z). DST starts Sun 03-08, so Mon 03-09 09:00 is EDT (13:00Z).
    r = user.post("/api/schedule", {"title": "r", "start_at": "2026-03-07T14:00:00Z", "end_at": "2026-03-07T15:00:00Z",
                                    "recurrence": {"weekdays": [5, 0], "weeks": 2}})
    starts = sorted(e["start_at"][:16] for e in r.json())
    assert starts == ["2026-03-07T14:00", "2026-03-09T13:00", "2026-03-14T13:00"]  # Mon 03-02 precedes the start


def test_recurrence_conflict_creates_nothing(user):
    user.post("/api/schedule", entry("2026-03-09T03:00:00Z", "2026-03-09T04:00:00Z"))
    r = user.post("/api/schedule", {"title": "r", "start_at": "2026-03-02T03:00:00Z", "end_at": "2026-03-02T04:00:00Z",
                                    "recurrence": {"weekdays": [0], "weeks": 3}})
    assert r.status_code == 409
    assert len(user.get(f"/api/schedule?{RANGE}").json()) == 1


def test_generated_plan_660_minutes_via_api(user):
    user.put("/api/preferences", {"timezone": "Asia/Colombo", "availability_start": "06:00",
                                  "availability_end": "23:00", "block_minutes": 40, "short_break_minutes": 10})
    body = {"date": "2026-03-02", "target_minutes": 660, "start_time": "06:00"}
    p = user.post("/api/schedule/plan", body).json()
    assert p["study_minutes"] == 660 and p["break_minutes"] == 160 and p["fits"] is True
    assert p["finish_local"] == "19:40"  # 06:00 + 820 min
    assert sum(1 for b in p["blocks"] if b["kind"] == "study") == 17
    created = user.post("/api/schedule/plan/commit", body)
    assert created.status_code == 201 and len(created.json()) == 33
    assert user.post("/api/schedule/plan/commit", body).status_code == 409  # no silent duplicate or rearrange


def test_plan_that_does_not_fit_returns_shortfall_and_options(user):
    user.put("/api/preferences", {"timezone": "Asia/Colombo", "availability_start": "08:00", "availability_end": "18:00"})
    body = {"date": "2026-03-02", "target_minutes": 660}
    p = user.post("/api/schedule/plan", body).json()
    assert p["fits"] is False and p["shortfall_minutes"] > 0 and p["options"]
    r = user.post("/api/schedule/plan/commit", body)
    assert r.status_code == 422 and r.json()["error"]["code"] == "target_does_not_fit"
    assert user.get(f"/api/schedule?{RANGE}").json() == []


def test_daily_target_override_and_zero_target(user):
    assert user.get("/api/targets/2026-03-02").json()["target_minutes"] == 240
    user.put("/api/targets/2026-03-02", {"target_minutes": 90})
    assert user.get("/api/targets/2026-03-02").json()["target_minutes"] == 90
    assert user.post("/api/schedule/plan", {"date": "2026-03-03", "target_minutes": 0}).status_code == 422


def test_preferences_validation(user):
    assert user.put("/api/preferences", {"availability_start": "23:00", "availability_end": "08:00"}).status_code == 422
    assert user.put("/api/preferences", {"long_break_every": 3}).status_code == 422
    assert user.put("/api/preferences", {"timezone": "Pacific/Auckland"}).status_code == 200
    assert user.get("/api/preferences").json()["timezone"] == "Pacific/Auckland"


def test_default_timezone_is_asia_colombo(user):
    assert user.get("/api/preferences").json()["timezone"] == "Asia/Colombo"
