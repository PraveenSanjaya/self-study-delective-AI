import uuid
from datetime import UTC, datetime, timedelta

DEV_A = "device-aaaa1111"
DEV_B = "device-bbbb2222"
T0 = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=1)


def at(seconds: int) -> str:
    return (T0 + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


def ev(seq, state, sec, eid=None):
    return {"id": str(eid or uuid.uuid4()), "seq": seq, "to_state": state, "occurred_at": at(sec)}


def start(user, **kw):
    r = user.post("/api/sessions", {"device_id": DEV_A, "started_at": at(0), **kw})
    assert r.status_code == 201, r.text
    return r.json()


def send(user, sid, events, device=DEV_A):
    return user.post(f"/api/sessions/{sid}/events", {"device_id": device, "events": events})


def test_study_away_break_totals_are_separated(user):
    s = start(user)
    r = send(user, s["id"], [
        ev(1, "STUDYING", 10), ev(2, "AWAY", 610), ev(3, "STUDYING", 700),
        ev(4, "BREAK", 1000), ev(5, "STUDYING", 1300), ev(6, "COMPLETED", 1900),
    ]).json()
    assert len(r["acked"]) == 6 and not r["rejected"] and not r["deferred"]
    t = r["snapshot"]["totals_seconds"]
    assert t["study"] == 600 + 300 + 600  # 10..610, 700..1000, 1300..1900
    assert t["away"] == 90 and t["break"] == 300
    assert t["manual_pause"] == 0 and t["camera_unavailable"] == 0
    assert r["snapshot"]["state"] == "COMPLETED" and r["snapshot"]["ended_at"]


def test_duplicate_events_are_idempotent(user):
    s = start(user)
    batch = [ev(1, "STUDYING", 10), ev(2, "AWAY", 70)]
    first = send(user, s["id"], batch).json()
    again = send(user, s["id"], batch).json()
    assert first["acked"] == again["acked"] and again["last_seq"] == 2
    assert again["snapshot"]["totals_seconds"]["study"] == 60  # not double counted


def test_out_of_order_within_batch_is_sorted(user):
    s = start(user)
    r = send(user, s["id"], [ev(2, "AWAY", 70), ev(1, "STUDYING", 10)]).json()
    assert len(r["acked"]) == 2 and r["snapshot"]["state"] == "AWAY"


def test_sequence_gap_is_deferred_until_missing_event_arrives(user):
    s = start(user)
    e1, e2, e3 = ev(1, "STUDYING", 10), ev(2, "AWAY", 70), ev(3, "STUDYING", 100)
    r = send(user, s["id"], [e1, e3]).json()
    assert r["acked"] == [e1["id"]] and r["deferred"] == [e3["id"]]
    r = send(user, s["id"], [e2, e3]).json()
    assert set(r["acked"]) == {e2["id"], e3["id"]} and r["snapshot"]["state"] == "STUDYING"


def test_invalid_transition_and_chronology_rejected(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 100)])
    r = send(user, s["id"], [ev(2, "STUDYING", 120)]).json()  # STUDYING -> STUDYING
    assert r["rejected"][0]["code"] == "invalid_transition"
    r = send(user, s["id"], [ev(2, "AWAY", 50)]).json()  # before current state began
    assert r["rejected"][0]["code"] == "chronology"
    future = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
    bad = {"id": str(uuid.uuid4()), "seq": 2, "to_state": "AWAY", "occurred_at": future}
    assert send(user, s["id"], [bad]).json()["rejected"][0]["code"] == "future_event"


def test_single_active_session_per_account(user):
    start(user)
    r = user.post("/api/sessions", {"device_id": DEV_A})
    assert r.status_code == 409 and r.json()["error"]["code"] == "active_session_exists"


def test_new_session_allowed_after_end(user):
    s = start(user)
    send(user, s["id"], [ev(1, "COMPLETED", 5)])
    assert user.post("/api/sessions", {"device_id": DEV_A}).status_code == 201


def test_second_device_cannot_write_while_lease_valid_until_takeover(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 10)])
    r = send(user, s["id"], [ev(2, "AWAY", 70)], device=DEV_B)
    assert r.status_code == 409 and r.json()["error"]["code"] == "lease_held"
    assert user.post(f"/api/sessions/{s['id']}/lease", {"device_id": DEV_B}).status_code == 409
    assert user.post(f"/api/sessions/{s['id']}/lease", {"device_id": DEV_B, "takeover": True}).status_code == 200
    # the original device is now locked out of checkpoints and events
    cp = user.post(f"/api/sessions/{s['id']}/checkpoint", {"device_id": DEV_A, "at": at(80)})
    assert cp.status_code == 409 and cp.json()["error"]["code"] == "lease_lost"
    assert send(user, s["id"], [ev(2, "AWAY", 70)]).status_code == 409
    assert send(user, s["id"], [ev(2, "AWAY", 70)], device=DEV_B).status_code == 200


def test_expired_lease_can_be_claimed_by_another_device(user, engine):
    from app.db import session_factory
    from app.models import StudySession

    s = start(user)
    with session_factory()() as db:
        row = db.get(StudySession, uuid.UUID(s["id"]))
        row.lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    assert send(user, s["id"], [ev(1, "STUDYING", 10)], device=DEV_B).status_code == 200


def test_stale_device_events_after_takeover_conflict(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 10)])
    user.post(f"/api/sessions/{s['id']}/lease", {"device_id": DEV_B, "takeover": True})
    send(user, s["id"], [ev(2, "AWAY", 70)], device=DEV_B)
    user.post(f"/api/sessions/{s['id']}/lease", {"device_id": DEV_A, "takeover": True})
    r = send(user, s["id"], [ev(2, "BREAK", 80)]).json()  # same seq, different id
    assert r["rejected"][0]["code"] == "seq_conflict"


def test_checkpoint_extends_open_interval_but_never_past_checkpoint(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 10)])
    assert user.post(f"/api/sessions/{s['id']}/checkpoint", {"device_id": DEV_A, "at": at(250)}).status_code == 200
    snap = user.get(f"/api/sessions/{s['id']}/snapshot").json()
    assert snap["totals_seconds"]["study"] == 240 and snap["open_interval"]["kind"] == "study"


def test_server_end_closes_at_last_checkpoint_not_now(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 10)])
    user.post(f"/api/sessions/{s['id']}/checkpoint", {"device_id": DEV_A, "at": at(100)})
    snap = user.post(f"/api/sessions/{s['id']}/end").json()
    assert snap["ended_at"] == at(100).replace("Z", "+00:00") or snap["ended_at"].startswith(at(100)[:19])
    assert snap["totals_seconds"]["study"] == 90  # an hour of unobserved time is not credited


def test_recovery_snapshot_reports_state_and_seq(user):
    s = start(user)
    send(user, s["id"], [ev(1, "STUDYING", 10), ev(2, "CAMERA_UNAVAILABLE", 40)])
    snap = user.get("/api/sessions/active").json()
    assert snap["state"] == "CAMERA_UNAVAILABLE" and snap["last_seq"] == 2
    assert snap["totals_seconds"]["study"] == 30


def test_manual_mode_is_labelled_and_cannot_use_camera_states(user):
    s = start(user, mode="manual")
    r = send(user, s["id"], [ev(1, "STUDYING", 10), ev(2, "AWAY", 20)]).json()
    assert r["rejected"][0]["code"] == "invalid_transition"
    r = send(user, s["id"], [ev(2, "BREAK", 310)]).json()
    t = r["snapshot"]["totals_seconds"]
    assert t["manual_study"] == 300 and t["study"] == 0


def test_manual_pause_is_its_own_bucket(user):
    s = start(user)
    r = send(user, s["id"], [ev(1, "STUDYING", 0), ev(2, "MANUAL_PAUSE", 60), ev(3, "STUDYING", 100)]).json()
    assert r["snapshot"]["totals_seconds"]["manual_pause"] == 40


def test_completed_session_rejects_more_events(user):
    s = start(user)
    send(user, s["id"], [ev(1, "COMPLETED", 5)])
    assert send(user, s["id"], [ev(2, "STUDYING", 9)]).json()["rejected"][0]["code"] == "session_ended"


def test_event_id_cannot_be_replayed_across_sessions_or_users(user, other):
    s = start(user)
    e = ev(1, "STUDYING", 10)
    send(user, s["id"], [e])
    o = other.post("/api/sessions", {"device_id": DEV_B, "started_at": at(0)}).json()
    # same event id on another account's session: primary key collision must not leak or apply
    r = other.post(f"/api/sessions/{o['id']}/events", {"device_id": DEV_B, "events": [e]})
    assert r.status_code == 200 and r.json()["rejected"][0]["code"] == "id_reuse"
    snap = other.get(f"/api/sessions/{o['id']}").json()
    assert snap["totals_seconds"]["study"] == 0
