from fastapi.testclient import TestClient


def _register(app, email: str, password: str, role: str = "staff", display_name: str = ""):
    c = TestClient(app, base_url="http://localhost")
    r = c.post(
        "/api/auth/register",
        json={"email": email, "password": password, "display_name": display_name, "role": role},
    )
    assert r.status_code == 201, r.text
    return c, r.json()


def test_staff_and_manager_roles_and_rbac(client):
    from app.main import app

    staff_c, staff_user = _register(app, "staff1@example.com", "staff-secret-123", role="staff", display_name="Staff One")
    mgr_c, mgr_user = _register(app, "mgr1@example.com", "manager-secret-123", role="manager", display_name="Manager One")

    assert staff_user["role"] == "staff"
    assert mgr_user["role"] == "manager"
    assert staff_c.get("/api/auth/me").json()["role"] == "staff"
    assert mgr_c.get("/api/auth/me").json()["role"] == "manager"

    # Staff cannot access manager overview or mutate roles
    assert staff_c.get("/api/manager/overview").status_code == 403
    assert (
        staff_c.patch(
            f"/api/manager/users/{mgr_user['id']}/role",
            json={"role": "staff"},
            headers={"X-CSRF-Token": staff_user["csrf_token"]},
        ).status_code
        == 403
    )

    # Manager accesses team overview cleanly
    ov = mgr_c.get("/api/manager/overview")
    assert ov.status_code == 200
    data = ov.json()
    assert data["summary"]["total_members"] == 2
    assert data["summary"]["managers_count"] == 1
    assert data["summary"]["staff_count"] == 1

    # Manager cannot demote self when sole manager, nor disable self
    assert (
        mgr_c.patch(
            f"/api/manager/users/{mgr_user['id']}/role",
            json={"role": "staff"},
            headers={"X-CSRF-Token": mgr_user["csrf_token"]},
        ).status_code
        == 409
    )
    assert (
        mgr_c.patch(
            f"/api/manager/users/{mgr_user['id']}/status",
            json={"is_active": False},
            headers={"X-CSRF-Token": mgr_user["csrf_token"]},
        ).status_code
        == 409
    )

    # Manager promotes staff -> manager and disables/re-enables staff
    promoted = mgr_c.patch(
        f"/api/manager/users/{staff_user['id']}/role",
        json={"role": "manager"},
        headers={"X-CSRF-Token": mgr_user["csrf_token"]},
    )
    assert promoted.status_code == 200 and promoted.json()["role"] == "manager"
    assert staff_c.get("/api/manager/overview").status_code == 200

    disabled = mgr_c.patch(
        f"/api/manager/users/{staff_user['id']}/status",
        json={"is_active": False},
        headers={"X-CSRF-Token": mgr_user["csrf_token"]},
    )
    assert disabled.status_code == 200 and disabled.json()["is_active"] is False
    assert staff_c.get("/api/auth/me").status_code == 401
