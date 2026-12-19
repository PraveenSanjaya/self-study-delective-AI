"""Manager console endpoints (team study overview, role management, account status)."""
import uuid
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.deps import require_manager
from app.errors import ApiError
from app.models import SessionInterval, StudySession, User

router = APIRouter(prefix="/api/manager", tags=["manager"])


class RolePatch(BaseModel):
    role: Literal["staff", "manager"]


class StatusPatch(BaseModel):
    is_active: bool


@router.get("/overview")
def manager_overview(_: User = Depends(require_manager), db: Session = Depends(get_db)):
    users = list(db.scalars(select(User).order_by(User.created_at.asc())))
    sessions = list(db.scalars(select(StudySession)))
    intervals = list(db.scalars(select(SessionInterval).where(SessionInterval.kind == "study")))

    session_counts: dict[uuid.UUID, int] = {}
    active_states: dict[uuid.UUID, str] = {}
    for s in sessions:
        session_counts[s.user_id] = session_counts.get(s.user_id, 0) + 1
        if s.ended_at is None:
            active_states[s.user_id] = s.state

    study_seconds: dict[uuid.UUID, int] = {}
    for iv in intervals:
        secs = max(0, int((iv.end_at - iv.start_at).total_seconds()))
        study_seconds[iv.user_id] = study_seconds.get(iv.user_id, 0) + secs

    members = [
        {
            "id": str(u.id),
            "email": u.email,
            "display_name": u.display_name,
            "role": u.role,
            "is_active": u.is_active,
            "total_sessions": session_counts.get(u.id, 0),
            "total_study_seconds": study_seconds.get(u.id, 0),
            "active_state": active_states.get(u.id),
            "created_at": u.created_at.isoformat(),
        }
        for u in users
    ]

    return {
        "summary": {
            "total_members": len(users),
            "managers_count": sum(1 for u in users if u.role == "manager"),
            "staff_count": sum(1 for u in users if u.role == "staff"),
            "active_sessions_now": len(active_states),
            "total_study_seconds": sum(study_seconds.values()),
        },
        "members": members,
    }


@router.patch("/users/{user_id}/role")
def update_user_role(
    user_id: uuid.UUID,
    body: RolePatch,
    manager: User = Depends(require_manager),
    db: Session = Depends(get_db),
):
    target = db.get(User, user_id)
    if target is None:
        raise ApiError(404, "not_found", "User not found")
    if target.id == manager.id and body.role != "manager":
        other_managers = list(
            db.scalars(select(User).where(User.role == "manager", User.is_active.is_(True), User.id != manager.id))
        )
        if not other_managers:
            raise ApiError(409, "last_manager", "Cannot demote the only active manager")
    target.role = body.role
    db.commit()
    return {"id": str(target.id), "email": target.email, "role": target.role, "is_active": target.is_active}


@router.patch("/users/{user_id}/status")
def update_user_status(
    user_id: uuid.UUID,
    body: StatusPatch,
    manager: User = Depends(require_manager),
    db: Session = Depends(get_db),
):
    target = db.get(User, user_id)
    if target is None:
        raise ApiError(404, "not_found", "User not found")
    if target.id == manager.id and not body.is_active:
        raise ApiError(409, "cannot_disable_self", "Managers cannot disable their own account")
    target.is_active = body.is_active
    db.commit()
    return {"id": str(target.id), "email": target.email, "role": target.role, "is_active": target.is_active}
