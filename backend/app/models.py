"""SQLAlchemy models. Portable across PostgreSQL (production) and SQLite (unit tests).

Privacy: only calibration thresholds are stored. No face images, landmarks,
embeddings or expression history are ever persisted.
"""
import uuid
from datetime import date, datetime

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    Date,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base, UTCDateTime, utcnow


def _id() -> uuid.UUID:
    return uuid.uuid4()


class User(Base):
    __tablename__ = "users"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(120), default="")
    role: Mapped[str] = mapped_column(String(20), default="staff", server_default="staff")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    preferences: Mapped["UserPreferences"] = relationship(
        back_populates="user", uselist=False, cascade="all, delete-orphan"
    )
    __table_args__ = (CheckConstraint("role IN ('staff','manager')", name="ck_user_role"),)


class AuthSession(Base):
    """Server-managed login session; the cookie carries an opaque token, only its hash is stored."""

    __tablename__ = "auth_sessions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    csrf_token: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class UserPreferences(Base):
    __tablename__ = "user_preferences"
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    timezone: Mapped[str] = mapped_column(String(64), default="Asia/Colombo")
    daily_target_minutes: Mapped[int] = mapped_column(Integer, default=240)
    block_minutes: Mapped[int] = mapped_column(Integer, default=40)
    short_break_minutes: Mapped[int] = mapped_column(Integer, default=10)
    long_break_minutes: Mapped[int | None] = mapped_column(Integer, nullable=True)
    long_break_every: Mapped[int | None] = mapped_column(Integer, nullable=True)
    availability_start: Mapped[str] = mapped_column(String(5), default="08:00")
    availability_end: Mapped[str] = mapped_column(String(5), default="22:00")
    tracking_mode: Mapped[str] = mapped_column(String(16), default="combined")  # face | body | combined
    presence_confirm_ms: Mapped[int] = mapped_column(Integer, default=1000)
    absence_confirm_ms: Mapped[int] = mapped_column(Integer, default=3000)
    theme: Mapped[str] = mapped_column(String(8), default="system")
    reminders_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    expression_panel_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    onboarding_completed: Mapped[bool] = mapped_column(Boolean, default=False)
    user: Mapped[User] = relationship(back_populates="preferences")
    __table_args__ = (
        CheckConstraint("daily_target_minutes >= 0 AND daily_target_minutes <= 1440", name="ck_pref_target"),
        CheckConstraint("block_minutes >= 5 AND block_minutes <= 480", name="ck_pref_block"),
    )


class Subject(Base):
    __tablename__ = "subjects"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(80))
    color: Mapped[str] = mapped_column(String(7), default="#4f7cac")
    archived: Mapped[bool] = mapped_column(Boolean, default=False)
    __table_args__ = (UniqueConstraint("user_id", "name", name="uq_subject_user_name"),)


class DailyTarget(Base):
    __tablename__ = "daily_targets"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    local_date: Mapped[date] = mapped_column(Date)
    target_minutes: Mapped[int] = mapped_column(Integer)
    __table_args__ = (
        UniqueConstraint("user_id", "local_date", name="uq_target_user_date"),
        CheckConstraint("target_minutes >= 0 AND target_minutes <= 1440", name="ck_target_range"),
    )


class ScheduleEntry(Base):
    __tablename__ = "schedule_entries"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    subject_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True
    )
    kind: Mapped[str] = mapped_column(String(8), default="study")  # study | break
    title: Mapped[str] = mapped_column(String(160), default="")
    notes: Mapped[str] = mapped_column(Text, default="")
    start_at: Mapped[datetime] = mapped_column(UTCDateTime)
    end_at: Mapped[datetime] = mapped_column(UTCDateTime)
    series_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow, onupdate=utcnow)
    __table_args__ = (
        CheckConstraint("end_at > start_at", name="ck_schedule_chrono"),
        CheckConstraint("kind IN ('study','break')", name="ck_schedule_kind"),
        Index("ix_schedule_user_start", "user_id", "start_at"),
    )


class StudySession(Base):
    __tablename__ = "study_sessions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    subject_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True
    )
    schedule_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("schedule_entries.id", ondelete="SET NULL"), nullable=True
    )
    mode: Mapped[str] = mapped_column(String(8), default="camera")  # camera | manual
    notes: Mapped[str] = mapped_column(Text, default="")
    started_at: Mapped[datetime] = mapped_column(UTCDateTime)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    state: Mapped[str] = mapped_column(String(24), default="READY")
    state_since: Mapped[datetime] = mapped_column(UTCDateTime)
    last_event_at: Mapped[datetime] = mapped_column(UTCDateTime)
    last_seq: Mapped[int] = mapped_column(Integer, default=0)
    lease_device_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    __table_args__ = (
        # A single active session per account (partial unique index).
        Index(
            "uq_one_active_session",
            "user_id",
            unique=True,
            postgresql_where=text("ended_at IS NULL"),
            sqlite_where=text("ended_at IS NULL"),
        ),
    )


class SessionEvent(Base):
    __tablename__ = "session_events"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)  # client-generated, idempotency key
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("study_sessions.id", ondelete="CASCADE"))
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    seq: Mapped[int] = mapped_column(Integer)
    type: Mapped[str] = mapped_column(String(24))  # transition | checkpoint
    to_state: Mapped[str | None] = mapped_column(String(24), nullable=True)
    reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    occurred_at: Mapped[datetime] = mapped_column(UTCDateTime)
    received_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    device_id: Mapped[str] = mapped_column(String(64))
    __table_args__ = (UniqueConstraint("session_id", "seq", name="uq_event_session_seq"),)


class SessionInterval(Base):
    __tablename__ = "session_intervals"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("study_sessions.id", ondelete="CASCADE"), index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    subject_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True
    )
    kind: Mapped[str] = mapped_column(String(20))  # study | away | break | manual_pause | camera_unavailable
    source: Mapped[str] = mapped_column(String(8), default="camera")  # camera | manual
    start_at: Mapped[datetime] = mapped_column(UTCDateTime)
    end_at: Mapped[datetime] = mapped_column(UTCDateTime)
    __table_args__ = (
        CheckConstraint("end_at >= start_at", name="ck_interval_chrono"),
        CheckConstraint(
            "kind IN ('study','away','break','manual_pause','camera_unavailable')", name="ck_interval_kind"
        ),
        Index("ix_interval_user_start", "user_id", "start_at"),
    )


class CameraCalibrationSettings(Base):
    __tablename__ = "camera_calibration"
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    device_label: Mapped[str] = mapped_column(String(200), default="")
    mirrored: Mapped[bool] = mapped_column(Boolean, default=True)
    face_min_confidence: Mapped[float] = mapped_column(Float, default=0.5)
    body_min_confidence: Mapped[float] = mapped_column(Float, default=0.5)
    # Face pitch range (degrees) observed while looking at screen / reading / writing.
    pitch_min_deg: Mapped[float] = mapped_column(Float, default=-45.0)
    pitch_max_deg: Mapped[float] = mapped_column(Float, default=30.0)
    face_area_min: Mapped[float] = mapped_column(Float, default=0.01)
    calibrated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class CalendarConnection(Base):
    __tablename__ = "calendar_connections"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    provider: Mapped[str] = mapped_column(String(16), default="google")
    encrypted_refresh_token: Mapped[str] = mapped_column(Text)
    calendar_id: Mapped[str] = mapped_column(String(255), default="primary")
    scopes: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(16), default="connected")  # connected | revoked | error
    connected_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    last_sync_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)


class ExternalEventMapping(Base):
    __tablename__ = "external_event_mappings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    connection_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("calendar_connections.id", ondelete="CASCADE")
    )
    # No FK cascade on the entry: deleting an entry must leave a mapping so the remote event can be removed.
    schedule_entry_id: Mapped[uuid.UUID] = mapped_column(Uuid)
    external_event_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    calendar_id: Mapped[str] = mapped_column(String(255))
    content_hash: Mapped[str] = mapped_column(String(64), default="")
    sync_status: Mapped[str] = mapped_column(String(16), default="pending")  # pending|synced|failed|deleting
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    synced_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    __table_args__ = (UniqueConstraint("connection_id", "schedule_entry_id", name="uq_mapping_entry"),)


class BackgroundJobStatus(Base):
    __tablename__ = "background_job_status"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(16), default="queued")  # queued|running|succeeded|failed
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    detail: Mapped[dict] = mapped_column(JSON, default=dict)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow, onupdate=utcnow)
