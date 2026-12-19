import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  RefreshCw,
  Shield,
  UserCheck,
  UserX,
  Users,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import { formatMinutesShort } from "../core/timer/transitions";
import type { ManagerMember, ManagerOverview, User } from "../types/api";

interface ManagerViewProps {
  currentUser: User;
}

export function ManagerView({ currentUser }: ManagerViewProps) {
  const [overview, setOverview] = useState<ManagerOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setOverview(await api.getManagerOverview());
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleToggleRole(member: ManagerMember) {
    const nextRole = member.role === "manager" ? "staff" : "manager";
    setBusyId(member.id);
    setError(null);
    setNotice(null);
    try {
      await api.updateMemberRole(member.id, nextRole);
      setNotice(`Updated ${member.email} to ${nextRole}.`);
      await load();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleStatus(member: ManagerMember) {
    setBusyId(member.id);
    setError(null);
    setNotice(null);
    try {
      await api.updateMemberStatus(member.id, !member.is_active);
      setNotice(`${member.is_active ? "Disabled" : "Activated"} ${member.email}.`);
      await load();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Manager Console</h1>
          <p className="page-subtitle">
            Monitor team study sessions, manage Staff and Manager roles, and control member account
            access.
          </p>
        </div>
        <button className="btn btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {error && (
        <div className="alert error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="alert success">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}

      {loading && !overview ? (
        <div className="card empty-state">Loading team overview...</div>
      ) : (
        <>
          <div className="grid-4">
            <div className="kpi-card">
              <div className="kpi-label">
                <span>Total Team Members</span>
                <Users size={15} style={{ color: "var(--primary)" }} />
              </div>
              <div className="kpi-value mono">{overview?.summary.total_members ?? 0}</div>
              <div className="kpi-foot">
                {overview?.summary.managers_count ?? 0} manager(s) ·{" "}
                {overview?.summary.staff_count ?? 0} staff
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Active Sessions Now</span>
                <Activity size={15} style={{ color: "var(--study)" }} />
              </div>
              <div className="kpi-value mono">{overview?.summary.active_sessions_now ?? 0}</div>
              <div className="kpi-foot">Live Focus Studio activity</div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Team Tracked Study</span>
                <Clock size={15} style={{ color: "var(--break)" }} />
              </div>
              <div className="kpi-value mono">
                {formatMinutesShort(overview?.summary.total_study_seconds ?? 0)}
              </div>
              <div className="kpi-foot">Completed study intervals across team</div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Your Role</span>
                <Shield size={15} style={{ color: "var(--pause)" }} />
              </div>
              <div className="kpi-value" style={{ textTransform: "capitalize" }}>
                {currentUser.role}
              </div>
              <div className="kpi-foot">Full team management access</div>
            </div>
          </div>

          <div className="card">
            <div className="row-between" style={{ marginBottom: 14 }}>
              <div className="card-title" style={{ margin: 0 }}>
                <Users size={16} /> Staff &amp; Manager Directory
              </div>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {overview?.members.length ?? 0} account(s)
              </span>
            </div>

            <div className="stack" style={{ gap: 10 }}>
              {(overview?.members ?? []).map((member) => {
                const isSelf = member.id === currentUser.id;
                return (
                  <div className="list-item" key={member.id}>
                    <div className="row" style={{ gap: 12 }}>
                      <div className="avatar">
                        {(member.display_name || member.email).slice(0, 2).toUpperCase()}
                      </div>
                      <div>
                        <div className="row" style={{ gap: 8 }}>
                          <span style={{ fontWeight: 600, fontSize: 14 }}>
                            {member.display_name || "Unnamed User"}
                            {isSelf ? " (You)" : ""}
                          </span>
                          <span
                            className={`badge ${member.role === "manager" ? "pause" : "study"}`}
                            style={{ textTransform: "capitalize" }}
                          >
                            {member.role}
                          </span>
                          {!member.is_active && <span className="badge danger">Disabled</span>}
                          {member.active_state && (
                            <span className="badge break">Live: {member.active_state}</span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                          {member.email} · {member.total_sessions} session(s) ·{" "}
                          <span className="mono">
                            {formatMinutesShort(member.total_study_seconds)}
                          </span>{" "}
                          studied
                        </div>
                      </div>
                    </div>

                    <div className="row" style={{ gap: 8 }}>
                      <button
                        className="btn btn-sm"
                        disabled={busyId === member.id}
                        onClick={() => handleToggleRole(member)}
                      >
                        <Shield size={13} /> Make {member.role === "manager" ? "Staff" : "Manager"}
                      </button>
                      {!isSelf && (
                        <button
                          className={`btn btn-sm ${member.is_active ? "btn-danger" : "btn-study"}`}
                          disabled={busyId === member.id}
                          onClick={() => handleToggleStatus(member)}
                        >
                          {member.is_active ? (
                            <>
                              <UserX size={13} /> Disable
                            </>
                          ) : (
                            <>
                              <UserCheck size={13} /> Activate
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
