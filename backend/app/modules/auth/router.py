from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.deps import CSRF_COOKIE, SESSION_COOKIE, Auth, current_auth
from app.errors import ApiError
from app.models import AuthSession, User, UserPreferences
from app.security import DUMMY_HASH, hash_password, limiter, new_token, sha256, verify_password

router = APIRouter(prefix="/api/auth", tags=["auth"])


class Credentials(BaseModel):
    email: EmailStr
    password: str = Field(min_length=10, max_length=256)
    display_name: str = Field(default="", max_length=120)
    role: Literal["staff", "manager"] = "staff"


class LoginIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=256)


class UserOut(BaseModel):
    id: str
    email: str
    display_name: str
    role: str
    csrf_token: str


def _start_session(db: Session, user: User, response: Response) -> AuthSession:
    s = get_settings()
    token, csrf = new_token(), new_token()
    row = AuthSession(
        user_id=user.id,
        token_hash=sha256(token),
        csrf_token=csrf,
        expires_at=datetime.now(UTC) + timedelta(hours=s.session_ttl_hours),
    )
    db.add(row)
    db.commit()
    age = s.session_ttl_hours * 3600
    response.set_cookie(
        SESSION_COOKIE, token, max_age=age, httponly=True, secure=s.cookie_secure, samesite=s.cookie_samesite, path="/"
    )
    # Readable by the SPA so it can echo the value in X-CSRF-Token (double submit).
    response.set_cookie(
        CSRF_COOKIE, csrf, max_age=age, httponly=False, secure=s.cookie_secure, samesite=s.cookie_samesite, path="/"
    )
    return row


def _out(user: User, session: AuthSession) -> UserOut:
    return UserOut(
        id=str(user.id),
        email=user.email,
        display_name=user.display_name,
        role=user.role,
        csrf_token=session.csrf_token,
    )


def _throttle(request: Request, email: str) -> None:
    s = get_settings()
    ip = request.client.host if request.client else "unknown"
    ok_ip = limiter.check(f"auth-ip:{ip}", s.auth_rate_limit_attempts * 4, s.auth_rate_limit_window_seconds)
    ok_email = limiter.check(f"auth-email:{email.lower()}", s.auth_rate_limit_attempts, s.auth_rate_limit_window_seconds)
    if not (ok_ip and ok_email):
        raise ApiError(429, "rate_limited", "Too many attempts. Try again later.")


@router.post("/register", response_model=UserOut, status_code=201)
def register(body: Credentials, request: Request, response: Response, db: Session = Depends(get_db)):
    _throttle(request, body.email)
    email = body.email.lower()
    if db.scalar(select(User).where(User.email == email)):
        raise ApiError(409, "email_taken", "An account with this email already exists")
    user = User(
        email=email,
        password_hash=hash_password(body.password),
        display_name=body.display_name,
        role=body.role,
    )
    user.preferences = UserPreferences()
    db.add(user)
    db.commit()
    return _out(user, _start_session(db, user, response))


@router.post("/login", response_model=UserOut)
def login(body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)):
    _throttle(request, body.email)
    user = db.scalar(select(User).where(User.email == body.email.lower()))
    ok = verify_password(user.password_hash if user else DUMMY_HASH, body.password)
    if not user or not ok or not user.is_active:
        raise ApiError(401, "invalid_credentials", "Email or password is incorrect")
    return _out(user, _start_session(db, user, response))


@router.post("/logout", status_code=204)
def logout(response: Response, auth: Auth = Depends(current_auth), db: Session = Depends(get_db)):
    auth.session.revoked_at = datetime.now(UTC)
    db.commit()
    response.delete_cookie(SESSION_COOKIE, path="/")
    response.delete_cookie(CSRF_COOKIE, path="/")


@router.get("/me", response_model=UserOut)
def me(auth: Auth = Depends(current_auth)):
    return _out(auth.user, auth.session)
