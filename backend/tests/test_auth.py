PW = "correct-horse-battery"
BAD = "wrong-password-1"


def test_register_sets_httponly_session_cookie_and_csrf(client):
    r = client.post("/api/auth/register", json={"email": "x@example.com", "password": PW})
    assert r.status_code == 201
    cookies = r.headers.get_list("set-cookie")
    session = next(c for c in cookies if c.startswith("session="))
    assert "HttpOnly" in session and "samesite=lax" in session.lower()
    csrf = next(c for c in cookies if c.startswith("csrf_token="))
    assert "HttpOnly" not in csrf


def test_password_is_argon2_hashed(client, engine):
    from sqlalchemy import select

    from app.db import session_factory
    from app.models import User

    client.post("/api/auth/register", json={"email": "h@example.com", "password": PW})
    with session_factory()() as db:
        assert db.scalar(select(User)).password_hash.startswith("$argon2")


def test_duplicate_email_and_weak_password(client):
    assert client.post("/api/auth/register", json={"email": "d@example.com", "password": "short"}).status_code == 422
    ok = {"email": "d@example.com", "password": PW}
    assert client.post("/api/auth/register", json=ok).status_code == 201
    r = client.post("/api/auth/register", json=ok)
    assert r.status_code == 409 and r.json()["error"]["code"] == "email_taken"


def test_login_errors_are_generic(client):
    client.post("/api/auth/register", json={"email": "g@example.com", "password": PW})
    bad_pw = client.post("/api/auth/login", json={"email": "g@example.com", "password": BAD})
    no_user = client.post("/api/auth/login", json={"email": "nobody@example.com", "password": BAD})
    assert bad_pw.status_code == no_user.status_code == 401
    assert bad_pw.json() == no_user.json()


def test_mutation_without_csrf_header_is_rejected(user):
    r = user.c.put("/api/preferences", json={"theme": "dark"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "csrf_failed"
    assert user.put("/api/preferences", {"theme": "dark"}).status_code == 200


def test_cross_origin_mutation_is_rejected(user):
    r = user.c.put("/api/preferences", json={"theme": "dark"},
                   headers={"X-CSRF-Token": user.csrf, "Origin": "https://evil.example"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "origin_not_allowed"


def test_logout_invalidates_the_server_session(user):
    stolen = user.c.cookies.get("session")
    assert user.post("/api/auth/logout").status_code == 204
    from fastapi.testclient import TestClient

    from app.main import app

    c = TestClient(app, base_url="http://localhost")
    c.cookies.set("session", stolen)
    assert c.get("/api/auth/me").status_code == 401


def test_unauthenticated_requests_get_401(client):
    for path in ["/api/preferences", "/api/subjects", "/api/sessions/active", "/api/analytics/daily"]:
        assert client.get(path).status_code == 401


def test_login_rate_limit(client):
    client.post("/api/auth/register", json={"email": "r@example.com", "password": PW})
    codes = [client.post("/api/auth/login", json={"email": "r@example.com", "password": BAD}).status_code
             for _ in range(12)]
    assert 429 in codes


def test_expired_session_is_rejected(user, engine):
    from datetime import UTC, datetime, timedelta

    from app.db import session_factory
    from app.models import AuthSession

    with session_factory()() as db:
        for s in db.query(AuthSession).all():
            s.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    assert user.get("/api/auth/me").status_code == 401


def test_user_isolation_for_all_resources(user, other):
    sub = user.post("/api/subjects", {"name": "Maths", "color": "#112233"}).json()
    assert other.put(f"/api/subjects/{sub['id']}", {"name": "x"}).status_code == 404
    assert other.delete(f"/api/subjects/{sub['id']}").status_code == 404
    assert other.get("/api/subjects").json() == []

    ent = user.post("/api/schedule", {"title": "t", "start_at": "2026-03-02T03:00:00Z",
                                      "end_at": "2026-03-02T04:00:00Z"}).json()[0]
    assert other.patch(f"/api/schedule/{ent['id']}", {"title": "hack"}).status_code == 404
    assert other.delete(f"/api/schedule/{ent['id']}").status_code == 404
    assert other.get("/api/schedule?from=2026-03-01T00:00:00Z&to=2026-03-05T00:00:00Z").json() == []
    r = other.post("/api/schedule", {"subject_id": sub["id"], "start_at": "2026-03-02T03:00:00Z",
                                     "end_at": "2026-03-02T04:00:00Z"})
    assert r.status_code == 404

    s = user.post("/api/sessions", {"device_id": "device-aaaa1111"}).json()
    assert other.get(f"/api/sessions/{s['id']}").status_code == 404
    ev = {"id": "00000000-0000-4000-8000-000000000001", "seq": 1, "to_state": "STUDYING",
          "occurred_at": "2026-03-02T03:00:00Z"}
    assert other.post(f"/api/sessions/{s['id']}/events", {"device_id": "device-bbbb2222", "events": [ev]}).status_code == 404
    assert other.post(f"/api/sessions/{s['id']}/end").status_code == 404
    assert other.get("/api/sessions/active").json() is None


def test_account_export_and_delete(user):
    user.post("/api/subjects", {"name": "Bio"})
    data = user.get("/api/account/export").json()
    assert data["user"]["email"] == "a@example.com" and data["subjects"][0]["name"] == "Bio"
    assert "password_hash" not in str(data)
    assert user.post("/api/account/delete", {"password": BAD}).status_code == 403
    assert user.post("/api/account/delete", {"password": PW}).status_code == 204
    assert user.get("/api/auth/me").status_code == 401


def test_health_and_ready(client):
    assert client.get("/api/health").json() == {"status": "ok"}
    assert client.get("/api/ready").json() == {"status": "ready"}


def test_validation_error_shape(user):
    r = user.put("/api/preferences", {"timezone": "Mars/Base"})
    assert r.status_code == 422
    body = r.json()["error"]
    assert body["code"] == "validation_error" and body["details"]
