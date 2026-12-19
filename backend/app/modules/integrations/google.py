"""Thin Google Calendar REST client (httpx). Tokens are never logged; errors carry no token content."""
from urllib.parse import quote, urlencode

import httpx

from app.config import get_settings

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
API = "https://www.googleapis.com/calendar/v3"
# Minimal scopes: write events, and read the calendar list so the user can pick a target calendar.
SCOPES = [
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
]


class GoogleAuthError(Exception):
    """Refresh token revoked/expired (invalid_grant) or rejected: the user must reconnect."""


class GoogleTransientError(Exception):
    """Rate limit or server error: safe to retry with backoff."""


class GoogleNotFound(Exception):
    pass


class GoogleConflict(Exception):
    pass


class GoogleError(Exception):
    pass


def _raise(resp: httpx.Response) -> None:
    if resp.status_code < 400:
        return
    if resp.status_code in (401,):
        raise GoogleAuthError("access token rejected")
    if resp.status_code == 404 or resp.status_code == 410:
        raise GoogleNotFound()
    if resp.status_code == 409:
        raise GoogleConflict()
    if resp.status_code == 429 or resp.status_code >= 500 or (
        resp.status_code == 403 and "rateLimitExceeded" in resp.text
    ):
        raise GoogleTransientError(f"google {resp.status_code}")
    raise GoogleError(f"google {resp.status_code}")


class GoogleClient:
    def __init__(self, http: httpx.Client | None = None) -> None:
        self.http = http or httpx.Client(timeout=15)
        self.s = get_settings()

    def auth_url(self, state: str) -> str:
        q = {
            "client_id": self.s.google_client_id,
            "redirect_uri": self.s.google_redirect_uri,
            "response_type": "code",
            "scope": " ".join(SCOPES),
            "access_type": "offline",
            "prompt": "consent",
            "include_granted_scopes": "true",
            "state": state,
        }
        return f"{AUTH_URL}?{urlencode(q)}"

    def exchange_code(self, code: str) -> dict:
        r = self.http.post(
            TOKEN_URL,
            data={
                "code": code,
                "client_id": self.s.google_client_id,
                "client_secret": self.s.google_client_secret,
                "redirect_uri": self.s.google_redirect_uri,
                "grant_type": "authorization_code",
            },
        )
        if r.status_code >= 400:
            raise GoogleAuthError("code exchange failed")
        return r.json()

    def access_token(self, refresh_token: str) -> str:
        r = self.http.post(
            TOKEN_URL,
            data={
                "refresh_token": refresh_token,
                "client_id": self.s.google_client_id,
                "client_secret": self.s.google_client_secret,
                "grant_type": "refresh_token",
            },
        )
        if r.status_code == 400 and "invalid_grant" in r.text:
            raise GoogleAuthError("invalid_grant")
        if r.status_code >= 500 or r.status_code == 429:
            raise GoogleTransientError("token endpoint unavailable")
        if r.status_code >= 400:
            raise GoogleAuthError("token refresh rejected")
        return r.json()["access_token"]

    def revoke(self, token: str) -> None:
        try:
            self.http.post("https://oauth2.googleapis.com/revoke", data={"token": token})
        except httpx.HTTPError:
            pass

    def _h(self, at: str) -> dict:
        return {"Authorization": f"Bearer {at}"}

    def list_calendars(self, at: str) -> list[dict]:
        r = self.http.get(f"{API}/users/me/calendarList", headers=self._h(at), params={"minAccessRole": "writer"})
        _raise(r)
        return [{"id": c["id"], "summary": c.get("summary", c["id"]), "primary": bool(c.get("primary"))}
                for c in r.json().get("items", [])]

    def fetch_ical(self, url: str) -> str:
        try:
            r = self.http.get(url, follow_redirects=True)
        except httpx.HTTPError as exc:
            raise GoogleTransientError(f"ical fetch failed: {type(exc).__name__}") from exc
        if r.status_code in (401, 403):
            raise GoogleAuthError("ical url rejected")
        if r.status_code == 404:
            raise GoogleNotFound()
        if r.status_code >= 500 or r.status_code == 429:
            raise GoogleTransientError(f"ical {r.status_code}")
        if r.status_code >= 400:
            raise GoogleError(f"ical {r.status_code}")
        return r.text

    def list_events(self, at: str, calendar_id: str, time_min: str, time_max: str) -> list[dict]:
        cid = quote(calendar_id, safe="")
        r = self.http.get(
            f"{API}/calendars/{cid}/events",
            headers=self._h(at),
            params={
                "singleEvents": "true",
                "orderBy": "startTime",
                "timeMin": time_min,
                "timeMax": time_max,
                "showDeleted": "true",
                "maxResults": 250,
            },
        )
        _raise(r)
        return list(r.json().get("items", []))

    def insert_event(self, at: str, calendar_id: str, body: dict) -> dict:
        r = self.http.post(f"{API}/calendars/{calendar_id}/events", headers=self._h(at), json=body)
        _raise(r)
        return r.json()

    def update_event(self, at: str, calendar_id: str, event_id: str, body: dict) -> dict:
        r = self.http.put(f"{API}/calendars/{calendar_id}/events/{event_id}", headers=self._h(at), json=body)
        _raise(r)
        return r.json()

    def delete_event(self, at: str, calendar_id: str, event_id: str) -> None:
        r = self.http.delete(f"{API}/calendars/{calendar_id}/events/{event_id}", headers=self._h(at))
        if r.status_code in (404, 410):
            return  # already gone: deletion is idempotent
        _raise(r)


_factory = GoogleClient


def get_client() -> GoogleClient:
    return _factory()


def set_client_factory(factory) -> None:  # used by tests
    global _factory
    _factory = factory
