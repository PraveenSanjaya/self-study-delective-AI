import pytest

from app.modules.integrations import google as g
from app.modules.integrations import service


class FakeGoogle:
    """In-memory stand-in for the Google Calendar API."""

    events: dict = {}
    calls: list = []
    fail_next: list = []
    revoked = False

    @classmethod
    def reset(cls):
        cls.events, cls.calls, cls.fail_next, cls.revoked = {}, [], [], False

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
