"""Server-side session state validation. Pure functions, mirrors frontend/src/core/timer/transitions.ts.

The server never trusts the client's totals. It stores ordered transition events and derives
intervals itself, and only accepts transitions the state machine allows.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta

STATES = ("READY", "STUDYING", "AWAY", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED")

_ACTIVE = {"STUDYING", "AWAY", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"}
ALLOWED: dict[str, set[str]] = {
    "READY": set(_ACTIVE),
    "STUDYING": {"AWAY", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"},
    "AWAY": {"STUDYING", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"},
    # Break end: resume only if healthy + present, else AWAY / CAMERA_UNAVAILABLE.
    "BREAK": {"STUDYING", "AWAY", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"},
    "MANUAL_PAUSE": {"STUDYING", "AWAY", "BREAK", "CAMERA_UNAVAILABLE", "COMPLETED"},
    "CAMERA_UNAVAILABLE": {"STUDYING", "AWAY", "BREAK", "MANUAL_PAUSE", "COMPLETED"},
    "COMPLETED": set(),
}
CAMERA_ONLY = {"AWAY", "CAMERA_UNAVAILABLE"}
KIND = {
    "STUDYING": "study",
    "AWAY": "away",
    "BREAK": "break",
    "MANUAL_PAUSE": "manual_pause",
    "CAMERA_UNAVAILABLE": "camera_unavailable",
}
MAX_CLOCK_SKEW = timedelta(minutes=5)


class TransitionError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


@dataclass
class Closed:
    kind: str
    source: str
    start: datetime
    end: datetime


def apply_transition(
    *, mode: str, state: str, state_since: datetime, to_state: str, occurred_at: datetime, now: datetime
) -> Closed | None:
    """Validates a transition and returns the interval it closes (None for READY or zero length)."""
    if to_state not in STATES or to_state == "READY":
        raise TransitionError("invalid_state", f"Unknown target state {to_state}")
    if to_state not in ALLOWED.get(state, set()):
        raise TransitionError("invalid_transition", f"{state} -> {to_state} is not allowed")
    if mode == "manual" and to_state in CAMERA_ONLY:
        raise TransitionError("invalid_transition", f"{to_state} is not available in manual mode")
    if occurred_at < state_since:
        raise TransitionError("chronology", "Event occurred before the current state began")
    if occurred_at > now + MAX_CLOCK_SKEW:
        raise TransitionError("future_event", "Event timestamp is in the future")
    kind = KIND.get(state)
    if kind is None or occurred_at == state_since:
        return None
    source = "manual" if mode == "manual" and kind == "study" else "camera"
    if mode == "manual":
        source = "manual"
    return Closed(kind, source, state_since, occurred_at)
