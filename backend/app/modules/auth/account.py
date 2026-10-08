"""Account data export and deletion."""
from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import models as m
from app.db import get_db
from app.deps import SESSION_COOKIE, Auth, current_auth
from app.errors import ApiError
from app.security import verify_password

router = APIRouter(prefix="/api/account", tags=["account"])


def _row(obj) -> dict:
    out = {}
    for c in obj.__table__.columns:
        v = getattr(obj, c.name)
        out[c.name] = v.isoformat() if hasattr(v, "isoformat") else (str(v) if v is not None and not isinstance(v, (int, float, bool, str, dict, list)) else v)
    return out


@router.get("/export")
def export_account(auth: Auth = Depends(current_auth), db: Session = Depends(get_db)):
    uid = auth.user.id
    data: dict = {"user": {"id": str(uid), "email": auth.user.email, "display_name": auth.user.display_name}}
    for key, model in {
        "preferences": m.UserPreferences,
        "subjects": m.Subject,
        "daily_targets": m.DailyTarget,
        "schedule_entries": m.ScheduleEntry,
        "sessions": m.StudySession,
        "session_events": m.SessionEvent,
        "session_intervals": m.SessionInterval,
        "camera_calibration": m.CameraCalibrationSettings,
    }.items():
        col = model.user_id  # type: ignore[attr-defined]
        data[key] = [_row(r) for r in db.scalars(select(model).where(col == uid))]
    return data


class DeleteIn(BaseModel):
    password: str


@router.post("/delete", status_code=204)
def delete_account(body: DeleteIn, response: Response, auth: Auth = Depends(current_auth), db: Session = Depends(get_db)):
    if not verify_password(auth.user.password_hash, body.password):
        raise ApiError(403, "invalid_credentials", "Password is incorrect")
    # Best effort removal of remote Google events happens in the integrations module before this point.
    from app.modules.integrations import service as gsvc

    gsvc.on_account_delete(db, auth.user)
    db.delete(auth.user)
    db.commit()
    response.delete_cookie(SESSION_COOKIE, path="/")
