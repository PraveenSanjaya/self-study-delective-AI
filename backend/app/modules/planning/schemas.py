import re
import uuid
from datetime import date, datetime
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def valid_tz(v: str) -> str:
    try:
        ZoneInfo(v)
    except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
        raise ValueError("unknown IANA timezone") from exc
    return v


def _hhmm(v: str) -> str:
    if not HHMM.match(v):
        raise ValueError("expected HH:MM")
    return v


class Orm(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class PreferencesIn(BaseModel):
    timezone: str | None = None
    daily_target_minutes: int | None = Field(default=None, ge=0, le=1440)
    block_minutes: int | None = Field(default=None, ge=5, le=480)
    short_break_minutes: int | None = Field(default=None, ge=0, le=120)
    long_break_minutes: int | None = Field(default=None, ge=1, le=240)
    long_break_every: int | None = Field(default=None, ge=2, le=20)
    availability_start: str | None = None
    availability_end: str | None = None
    tracking_mode: Literal["face", "body", "combined"] | None = None
    presence_confirm_ms: int | None = Field(default=None, ge=200, le=10000)
    absence_confirm_ms: int | None = Field(default=None, ge=500, le=60000)
    theme: Literal["system", "light", "dark"] | None = None
    reminders_enabled: bool | None = None
    expression_panel_enabled: bool | None = None
    onboarding_completed: bool | None = None

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v):
        return valid_tz(v) if v is not None else v

    @field_validator("availability_start", "availability_end")
    @classmethod
    def _t(cls, v):
        return _hhmm(v) if v is not None else v


class PreferencesOut(Orm):
    timezone: str
    daily_target_minutes: int
    block_minutes: int
    short_break_minutes: int
    long_break_minutes: int | None
    long_break_every: int | None
    availability_start: str
    availability_end: str
    tracking_mode: str
    presence_confirm_ms: int
    absence_confirm_ms: int
    theme: str
    reminders_enabled: bool
    expression_panel_enabled: bool
    onboarding_completed: bool


class SubjectIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    color: str = Field(default="#4f7cac", pattern=r"^#[0-9a-fA-F]{6}$")
    archived: bool = False


class SubjectOut(Orm):
    id: uuid.UUID
    name: str
    color: str
    archived: bool


class TargetIn(BaseModel):
    target_minutes: int = Field(ge=0, le=1440)


class TargetOut(Orm):
    local_date: date
    target_minutes: int


class CalibrationIn(BaseModel):
    device_label: str = Field(default="", max_length=200)
    mirrored: bool = True
    face_min_confidence: float = Field(default=0.5, ge=0.1, le=0.99)
    body_min_confidence: float = Field(default=0.5, ge=0.1, le=0.99)
    pitch_min_deg: float = Field(default=-45, ge=-90, le=90)
    pitch_max_deg: float = Field(default=30, ge=-90, le=90)
    face_area_min: float = Field(default=0.01, ge=0, le=1)

    @model_validator(mode="after")
    def _order(self):
        if self.pitch_min_deg >= self.pitch_max_deg:
            raise ValueError("pitch_min_deg must be below pitch_max_deg")
        return self


class CalibrationOut(CalibrationIn):
    model_config = ConfigDict(from_attributes=True)
    calibrated_at: datetime | None = None


class Recurrence(BaseModel):
    weekdays: list[int] = Field(min_length=1, max_length=7)  # 0 = Monday
    weeks: int = Field(ge=1, le=52)

    @field_validator("weekdays")
    @classmethod
    def _wd(cls, v):
        if any(d < 0 or d > 6 for d in v):
            raise ValueError("weekday must be 0-6")
        return sorted(set(v))


class ScheduleIn(BaseModel):
    kind: Literal["study", "break"] = "study"
    title: str = Field(default="", max_length=160)
    notes: str = Field(default="", max_length=4000)
    subject_id: uuid.UUID | None = None
    start_at: datetime
    end_at: datetime
    recurrence: Recurrence | None = None

    @model_validator(mode="after")
    def _chrono(self):
        if self.start_at.tzinfo is None or self.end_at.tzinfo is None:
            raise ValueError("timestamps must include a UTC offset")
        if self.end_at <= self.start_at:
            raise ValueError("end_at must be after start_at")
        return self


class SchedulePatch(BaseModel):
    title: str | None = Field(default=None, max_length=160)
    notes: str | None = Field(default=None, max_length=4000)
    subject_id: uuid.UUID | None = None
    start_at: datetime | None = None
    end_at: datetime | None = None
    scope: Literal["one", "series"] = "one"


class ScheduleOut(Orm):
    id: uuid.UUID
    kind: str
    title: str
    notes: str
    subject_id: uuid.UUID | None
    start_at: datetime
    end_at: datetime
    series_id: uuid.UUID | None


class PlanIn(BaseModel):
    date: date
    target_minutes: int | None = Field(default=None, ge=1, le=1440)
    block_minutes: int | None = Field(default=None, ge=5, le=480)
    short_break_minutes: int | None = Field(default=None, ge=0, le=120)
    long_break_minutes: int | None = Field(default=None, ge=1, le=240)
    long_break_every: int | None = Field(default=None, ge=2, le=20)
    start_time: str | None = None
    window_end: str | None = None
    subject_id: uuid.UUID | None = None

    @field_validator("start_time", "window_end")
    @classmethod
    def _t(cls, v):
        return _hhmm(v) if v is not None else v
