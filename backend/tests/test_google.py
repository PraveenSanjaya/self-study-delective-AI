import pytest

from app.modules.integrations import google as g
from app.modules.integrations import service


class FakeGoogle:
    """In-memory stand-in for the Google Calendar API."""

    events: dict = {}
    ical_text: str = ""
    calls: list = []
    fail_next: list = []
    revoked = False

    @classmethod
    def reset(cls):
        cls.events, cls.ical_text, cls.calls, cls.fail_next, cls.revoked = {}, "", [], [], False

    def auth_url(self, state):
        return f"https://accounts.example/auth?state={state}"

    def exchange_code(self, code):
        if code == "bad":
            raise g.GoogleAuthError("x")
        return {"refresh_token": "refresh-secret", "scope": " ".join(g.SCOPES)}

    def access_token(self, refresh):
        FakeGoogle.calls.append("token")
        if FakeGoogle.revoked:
            raise g.GoogleAuthError("invalid_grant")
        return "access"

    def revoke(self, token):
        FakeGoogle.calls.append("revoke")

    def list_calendars(self, at):
        return [{"id": "primary", "summary": "Me", "primary": True}, {"id": "study@group", "summary": "Study", "primary": False}]

    def fetch_ical(self, url):
        self._maybe_fail()
        FakeGoogle.calls.append("fetch_ical")
        return FakeGoogle.ical_text

    def list_events(self, at, cal, time_min, time_max):
        self._maybe_fail()
        FakeGoogle.calls.append("list_events")
        return [dict(ev) for ev in FakeGoogle.events.values() if ev.get("calendar", "primary") == cal]

    def _maybe_fail(self):
        if FakeGoogle.fail_next:
            raise FakeGoogle.fail_next.pop(0)

    def insert_event(self, at, cal, body):
        self._maybe_fail()
        FakeGoogle.calls.append("insert")
        if body["id"] in FakeGoogle.events:
            raise g.GoogleConflict()
        FakeGoogle.events[body["id"]] = dict(body, calendar=cal)
        return {"id": body["id"]}

    def update_event(self, at, cal, event_id, body):
        self._maybe_fail()
        FakeGoogle.calls.append("update")
        if event_id not in FakeGoogle.events:
            raise g.GoogleNotFound()
        FakeGoogle.events[event_id] = dict(body, calendar=cal)
        return {"id": event_id}

    def delete_event(self, at, cal, event_id):
        FakeGoogle.calls.append("delete")
        FakeGoogle.events.pop(event_id, None)


@pytest.fixture(autouse=True)
def fake_google():
    FakeGoogle.reset()
    g.set_client_factory(FakeGoogle)
    service.set_dispatcher(lambda mapping_id: _run(mapping_id))
    yield FakeGoogle
    g.set_client_factory(g.GoogleClient)
    service.set_dispatcher(None)


def _run(mapping_id):
    import uuid

    from app.db import session_factory

    with session_factory()() as db:
        try:
            service.sync_mapping_now(db, uuid.UUID(mapping_id))
        except g.GoogleTransientError:
            pass  # in production Celery retries with backoff


def connect(user):
    r = user.get("/api/integrations/google/connect")
    assert r.status_code == 200
    state = r.json()["authorization_url"].split("state=")[1]
    cb = user.c.get(f"/api/integrations/google/callback?code=ok&state={state}", follow_redirects=False)
    assert cb.status_code == 303 and "google=connected" in cb.headers["location"], cb.headers
    return state


def entry(user, start="2026-03-02T03:00:00Z", end="2026-03-02T04:00:00Z", title="Block"):
    return user.post("/api/schedule", {"title": title, "start_at": start, "end_at": end}).json()[0]


def test_builtin_calendar_works_without_google(user):
    st = user.get("/api/integrations/google/status").json()
    assert st["connected"] is False and st["status"] == "disconnected"
    assert entry(user)["id"]


def test_oauth_state_must_match_signature_nonce_and_user(user, other):
    r = user.get("/api/integrations/google/connect")
    state = r.json()["authorization_url"].split("state=")[1]
    # tampered
    bad = user.c.get(f"/api/integrations/google/callback?code=ok&state={state}x", follow_redirects=False)
    assert "reason=invalid_state" in bad.headers["location"]
    # a different signed-in user cannot complete someone else's flow
    other.c.cookies.set("g_oauth_nonce", user.c.cookies.get("g_oauth_nonce"))
    stolen = other.c.get(f"/api/integrations/google/callback?code=ok&state={state}", follow_redirects=False)
    assert "reason=invalid_state" in stolen.headers["location"]
    assert other.get("/api/integrations/google/status").json()["connected"] is False
    # missing nonce cookie
    user.c.cookies.delete("g_oauth_nonce")
    nonce = user.c.get(f"/api/integrations/google/callback?code=ok&state={state}", follow_redirects=False)
    assert "reason=invalid_state" in nonce.headers["location"]


def test_refresh_token_is_stored_encrypted_and_never_returned(user, engine):
    from app.db import session_factory
    from app.models import CalendarConnection

    connect(user)
    with session_factory()() as db:
        c = db.query(CalendarConnection).one()
        assert "refresh-secret" not in c.encrypted_refresh_token
    body = user.get("/api/integrations/google/status").text
    assert "refresh-secret" not in body and "encrypted" not in body


def test_export_is_explicit_and_idempotent(user, fake_google):
    e1, e2 = entry(user), entry(user, "2026-03-02T05:00:00Z", "2026-03-02T06:00:00Z")
    connect(user)
    assert fake_google.events == {}  # connecting alone exports nothing
    r = user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    assert r.status_code == 202 and r.json()["queued"] == 1
    assert len(fake_google.events) == 1
    again = user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]}).json()
    assert again["queued"] == 0 and again["already_synced"] == 1
    assert len(fake_google.events) == 1 and fake_google.calls.count("insert") == 1
    assert user.get("/api/integrations/google/status").json()["exported_entry_ids"] == [e1["id"]]
    assert e2["id"] not in str(fake_google.events)


def test_update_and_delete_propagate_only_for_exported_entries(user, fake_google):
    e1, e2 = entry(user), entry(user, "2026-03-02T05:00:00Z", "2026-03-02T06:00:00Z")
    connect(user)
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    user.patch(f"/api/schedule/{e1['id']}", {"title": "Renamed"})
    ev = next(iter(fake_google.events.values()))
    assert ev["summary"] == "Renamed" and fake_google.calls.count("update") == 1
    user.patch(f"/api/schedule/{e2['id']}", {"title": "Local only"})  # never exported -> no Google traffic
    assert fake_google.calls.count("insert") == 1 and fake_google.calls.count("update") == 1
    user.delete(f"/api/schedule/{e1['id']}")
    assert fake_google.events == {}


def test_sync_is_skipped_when_content_unchanged(user, fake_google):
    e1 = entry(user)
    connect(user)
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    user.patch(f"/api/schedule/{e1['id']}", {"notes": ""})  # no content change
    assert fake_google.calls.count("update") == 0


def test_remote_deleted_event_is_recreated_and_conflicting_insert_updates(user, fake_google):
    e1 = entry(user)
    connect(user)
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    fake_google.events.clear()  # user deleted the event in Google
    user.patch(f"/api/schedule/{e1['id']}", {"title": "Again"})
    assert len(fake_google.events) == 1


def test_transient_failure_is_retried_and_then_succeeds(user, fake_google, engine):
    from app.db import session_factory
    from app.models import ExternalEventMapping

    e1 = entry(user)
    connect(user)
    fake_google.fail_next.append(g.GoogleTransientError("429"))
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    assert fake_google.events == {}
    with session_factory()() as db:
        m = db.query(ExternalEventMapping).one()
        assert m.sync_status == "pending" and "Temporary" in m.last_error
    assert user.post("/api/integrations/google/retry").status_code == 202
    assert len(fake_google.events) == 1
    assert user.get("/api/integrations/google/status").json()["mappings"] == {"synced": 1}


def test_revoked_access_marks_connection_and_is_visible(user, fake_google):
    e1 = entry(user)
    connect(user)
    fake_google.revoked = True
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    st = user.get("/api/integrations/google/status").json()
    assert st["status"] == "revoked" and st["connected"] is False and "Reconnect" in st["last_error"]
    assert st["mappings"] == {"failed": 1}
    assert user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]}).status_code == 409
    assert user.get("/api/integrations/google/calendars").status_code == 409


def test_calendar_selection_and_disconnect(user, fake_google):
    connect(user)
    cals = user.get("/api/integrations/google/calendars").json()
    assert {c["id"] for c in cals} == {"primary", "study@group"}
    user.put("/api/integrations/google/calendar", {"calendar_id": "study@group"})
    e1 = entry(user)
    user.post("/api/integrations/google/export", {"entry_ids": [e1["id"]]})
    assert next(iter(fake_google.events.values()))["calendar"] == "study@group"
    assert user.post("/api/integrations/google/disconnect").status_code == 204
    assert "revoke" in fake_google.calls
    assert user.get("/api/integrations/google/status").json()["status"] == "disconnected"
    assert len(fake_google.events) == 1  # exported events are left alone, not deleted


def test_cannot_export_another_users_entry(user, other, fake_google):
    foreign = entry(other)
    connect(user)
    assert user.post("/api/integrations/google/export", {"entry_ids": [foreign["id"]]}).status_code == 404


def test_unconfigured_server_reports_503(user, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "google_client_secret", "")
    assert user.get("/api/integrations/google/connect").status_code == 503
    assert user.get("/api/integrations/google/status").json()["configured"] is False


def test_reminders_only_when_enabled(user):
    from datetime import UTC, datetime, timedelta

    soon = datetime.now(UTC) + timedelta(minutes=5)
    iso = lambda d: d.isoformat().replace("+00:00", "Z")  # noqa: E731
    user.post("/api/schedule", {"title": "soon", "start_at": iso(soon), "end_at": iso(soon + timedelta(minutes=30))})
    assert user.get("/api/reminders/upcoming").json() == []
    user.put("/api/preferences", {"reminders_enabled": True})
    assert [r["title"] for r in user.get("/api/reminders/upcoming").json()] == ["soon"]


def test_inbound_import_update_delete_and_idempotency(user, fake_google):
    connect(user)
    fake_google.events["gcal-1"] = {
        "id": "gcal-1",
        "calendar": "primary",
        "status": "confirmed",
        "summary": "Physics Revision",
        "description": "Chapters 3 & 4",
        "start": {"dateTime": "2026-12-16T12:00:00Z"},
        "end": {"dateTime": "2026-12-16T13:00:00Z"},
    }
    fake_google.events["gcal-allday"] = {
        "id": "gcal-allday",
        "calendar": "primary",
        "status": "confirmed",
        "summary": "Holiday",
        "start": {"date": "2026-12-16"},
        "end": {"date": "2026-12-17"},
    }
    res1 = user.post("/api/integrations/google/import").json()
    assert res1["imported"] == 1 and res1["updated"] == 0 and res1["deleted"] == 0

    sched = user.get("/api/schedule?from=2026-12-16T00:00:00Z&to=2026-12-16T23:59:59Z").json()
    assert len(sched) == 1
    assert sched[0]["title"] == "Physics Revision"
    assert sched[0]["notes"] == "Chapters 3 & 4"
    assert sched[0]["start_at"].startswith("2026-12-16T12:00:00")

    # Idempotent re-sync creates no duplicates
    res2 = user.post("/api/integrations/google/import").json()
    assert res2["imported"] == 0 and res2["updated"] == 0

    # Updating Google event updates local schedule entry
    fake_google.events["gcal-1"]["summary"] = "Physics Practice Exam"
    fake_google.events["gcal-1"]["end"] = {"dateTime": "2026-12-16T13:30:00Z"}
    res3 = user.post("/api/integrations/google/import").json()
    assert res3["updated"] == 1
    sched = user.get("/api/schedule?from=2026-12-16T00:00:00Z&to=2026-12-16T23:59:59Z").json()
    assert sched[0]["title"] == "Physics Practice Exam"
    assert sched[0]["end_at"].startswith("2026-12-16T13:30:00")

    # Cancelling Google event removes local schedule entry
    fake_google.events["gcal-1"]["status"] = "cancelled"
    res4 = user.post("/api/integrations/google/import").json()
    assert res4["deleted"] == 1
    assert user.get("/api/schedule?from=2026-12-16T00:00:00Z&to=2026-12-16T23:59:59Z").json() == []


def test_inbound_import_skips_overlaps(user, fake_google):
    connect(user)
    entry(user, start="2026-12-16T14:00:00Z", end="2026-12-16T15:00:00Z", title="Local Block")
    fake_google.events["gcal-overlap"] = {
        "id": "gcal-overlap",
        "calendar": "primary",
        "status": "confirmed",
        "summary": "Conflicting Event",
        "start": {"dateTime": "2026-12-16T14:30:00Z"},
        "end": {"dateTime": "2026-12-16T15:30:00Z"},
    }
    res = user.post("/api/integrations/google/import").json()
    assert res["imported"] == 0 and res["skipped_overlaps"] == 1


def test_google_ical_quick_sync_imports_events_without_oauth(user, fake_google, monkeypatch):
    from datetime import UTC, datetime, timedelta

    from app.config import get_settings

    # Works even when OAuth client_id / client_secret are NOT configured!
    monkeypatch.setattr(get_settings(), "google_client_id", "")
    monkeypatch.setattr(get_settings(), "google_client_secret", "")

    start = (datetime.now(UTC) + timedelta(hours=2)).replace(minute=0, second=0, microsecond=0)
    end = start + timedelta(hours=1)
    fmt = lambda d: d.strftime("%Y%m%dT%H%M%SZ")  # noqa: E731
    fake_google.ical_text = (
        "BEGIN:VCALENDAR\r\n"
        "BEGIN:VEVENT\r\n"
        "UID:java-session-1@google.com\r\n"
        f"DTSTART:{fmt(start)}\r\n"
        f"DTEND:{fmt(end)}\r\n"
        "SUMMARY:Java 2nd Session\r\n"
        "DESCRIPTION:OOP practice\r\n"
        "STATUS:CONFIRMED\r\n"
        "END:VEVENT\r\n"
        "BEGIN:VEVENT\r\n"
        "UID:holiday@google.com\r\n"
        "DTSTART;VALUE=DATE:20261225\r\n"
        "DTEND;VALUE=DATE:20261226\r\n"
        "SUMMARY:Christmas Day\r\n"
        "END:VEVENT\r\n"
        "END:VCALENDAR\r\n"
    )

    r = user.post(
        "/api/integrations/google/ical",
        {"ical_url": "https://calendar.google.com/calendar/ical/test%40gmail.com/private-abc123/basic.ics"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["imported"] == 1
    st = user.get("/api/integrations/google/status").json()
    assert st["connected"] is True and st["provider"] == "google_ical"

    # Second pull is idempotent
    r2 = user.post("/api/integrations/google/import")
    assert r2.status_code == 200 and r2.json()["imported"] == 0

    # Local schedule entry matches Google Calendar event time & title
    from_iso = (start - timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    to_iso = (end + timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    sched = user.get(f"/api/schedule?from={from_iso}&to={to_iso}").json()
    assert len(sched) == 1 and sched[0]["title"] == "Java 2nd Session" and sched[0]["notes"] == "OOP practice"

    # Rejects invalid / non-https URLs
    bad = user.post("/api/integrations/google/ical", {"ical_url": "http://localhost:8000/bad.ics"})
    assert bad.status_code == 422
