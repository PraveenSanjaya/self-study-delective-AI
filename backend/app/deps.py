from dataclasses import dataclass
from datetime import UTC, datetime

from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.errors import ApiError
from app.models import AuthSession, User
from app.security import sha256

SESSION_COOKIE = "session"
CSRF_COOKIE = "csrf_token"
SAFE = {"GET", "HEAD", "OPTIONS"}


@dataclass
class Auth:
    user: User
    session: AuthSession


def current_auth(request: Request, db: Session = Depends(get_db)) -> Auth:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise ApiError(401, "not_authenticated", "Sign in required")
    row = db.scalar(select(AuthSession).where(AuthSession.token_hash == sha256(token)))
    now = datetime.now(UTC)
    if row is None or row.revoked_at is not None or row.expires_at <= now:
        raise ApiError(401, "session_expired", "Session expired or revoked")
    user = db.get(User, row.user_id)
    if user is None or not user.is_active:
        raise ApiError(401, "not_authenticated", "Account unavailable")
    if request.method not in SAFE:
        sent = request.headers.get("x-csrf-token", "")
        if not sent or sent != row.csrf_token:
            raise ApiError(403, "csrf_failed", "Missing or invalid CSRF token")
    return Auth(user=user, session=row)


def current_user(auth: Auth = Depends(current_auth)) -> User:
    return auth.user


def require_manager(user: User = Depends(current_user)) -> User:
    if user.role != "manager":
        raise ApiError(403, "manager_required", "Manager role is required to access this resource")
    return user
