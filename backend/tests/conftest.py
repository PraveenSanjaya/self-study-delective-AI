import os

from cryptography.fernet import Fernet

os.environ.update(
    ENV="test",
    DATABASE_URL="sqlite://",
    SECRET_KEY="test-secret",
    ENCRYPTION_KEY=Fernet.generate_key().decode(),
    GOOGLE_CLIENT_ID="cid",
    GOOGLE_CLIENT_SECRET="csecret",
    CORS_ORIGINS="http://localhost:5173",
)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import db as dbmod  # noqa: E402
from app import models  # noqa: E402,F401
from app.db import Base  # noqa: E402
from app.security import limiter  # noqa: E402


@pytest.fixture()
def engine():
    eng = dbmod.init_engine("sqlite://")
    Base.metadata.create_all(eng)
    limiter.clear()
    yield eng
    Base.metadata.drop_all(eng)


@pytest.fixture()
def client(engine):
    from app.main import app

    with TestClient(app, base_url="http://localhost") as c:
        yield c


class Api:
    """Cookie-authenticated test user that sends the CSRF header automatically."""

    def __init__(self, app, email="a@example.com"):
        self.c = TestClient(app, base_url="http://localhost")
        r = self.c.post("/api/auth/register", json={"email": email, "password": "correct-horse-battery"})
        assert r.status_code == 201, r.text
        self.csrf = r.json()["csrf_token"]
        self.user_id = r.json()["id"]

    def _h(self):
        return {"X-CSRF-Token": self.csrf}

    def get(self, url, **kw):
        return self.c.get(url, **kw)

    def post(self, url, json=None, **kw):
        return self.c.post(url, json=json, headers=self._h(), **kw)

    def put(self, url, json=None):
        return self.c.put(url, json=json, headers=self._h())

    def patch(self, url, json=None):
        return self.c.patch(url, json=json, headers=self._h())

    def delete(self, url):
        return self.c.delete(url, headers=self._h())


@pytest.fixture()
def user(client):
    from app.main import app

    return Api(app, "a@example.com")


@pytest.fixture()
def other(client):
    from app.main import app

    return Api(app, "b@example.com")
