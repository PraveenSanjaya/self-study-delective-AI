import { useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  Bell,
  Brain,
  CalendarClock,
  LogOut,
  Moon,
  Settings,
  Shield,
  Sun,
  Timer,
} from "lucide-react";
import { api } from "./api/client";
import { todayIsoLocal } from "./core/timer/transitions";
import { AnalyticsView } from "./pages/AnalyticsView";
import { AuthView } from "./pages/AuthView";
import { FocusStudio } from "./pages/FocusStudio";
import { ManagerView } from "./pages/ManagerView";
import { PlannerView } from "./pages/PlannerView";
import { SettingsView } from "./pages/SettingsView";
import type {
  Calibration,
  Preferences,
  ScheduleEntry,
  Subject,
  UpcomingReminder,
  User,
} from "./types/api";

type Tab = "studio" | "planner" | "analytics" | "manager" | "settings";

const DEFAULT_PREFS: Preferences = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  daily_target_minutes: 120,
  block_minutes: 50,
  short_break_minutes: 10,
  long_break_minutes: 25,
  long_break_every: 3,
  availability_start: "08:00",
  availability_end: "22:00",
  tracking_mode: "combined",
  presence_confirm_ms: 1500,
  absence_confirm_ms: 5000,
  theme: "system",
  reminders_enabled: true,
  expression_panel_enabled: true,
  onboarding_completed: true,
};

const DEFAULT_CAL: Calibration = {
  device_label: "",
  mirrored: true,
  face_min_confidence: 0.45,
  body_min_confidence: 0.5,
  pitch_min_deg: -45,
  pitch_max_deg: 30,
  face_area_min: 0.01,
};

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [tab, setTab] = useState<Tab>(() =>
    window.location.pathname.includes("settings") ||
    new URLSearchParams(window.location.search).has("google")
      ? "settings"
      : "studio"
  );
  const [preferences, setPreferences] = useState<Preferences>(DEFAULT_PREFS);
  const [calibration, setCalibration] = useState<Calibration>(DEFAULT_CAL);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [upcomingEntries, setUpcomingEntries] = useState<ScheduleEntry[]>([]);
  const [preselectedEntry, setPreselectedEntry] = useState<ScheduleEntry | null>(null);
  const [reminders, setReminders] = useState<UpcomingReminder[]>([]);
  const [googleConnected, setGoogleConnected] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // Sync theme to document root
  useEffect(() => {
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const resolved =
      preferences.theme === "system" ? (prefersDark ? "dark" : "light") : preferences.theme;
    document.documentElement.setAttribute("data-theme", resolved);
  }, [preferences.theme]);

  const loadWorkspaceData = useCallback(async () => {
    const today = todayIsoLocal();
    const from = new Date(`${today}T00:00:00`).toISOString();
    const future = new Date();
    future.setDate(future.getDate() + 14);
    future.setHours(23, 59, 59, 999);
    const to = future.toISOString();
    const [p, c, s, sched, rem, gStatus] = await Promise.all([
      api.getPreferences(),
      api.getCalibration(),
      api.listSubjects(),
      api.listSchedule(from, to),
      api.getUpcomingReminders(30),
      api.getGoogleStatus().catch(() => null),
    ]);
    setPreferences(p);
    setCalibration(c);
    setSubjects(s);
    setUpcomingEntries(sched);
    setReminders(rem);
    setGoogleConnected(Boolean(gStatus?.connected));
  }, []);

  // Automatically pull new/updated Google Calendar events every 60s when connected
  useEffect(() => {
    if (!user || !googleConnected) return;
    let cancelled = false;
    const pull = async () => {
      try {
        const res = await api.importGoogleEvents(14);
        if (!cancelled && (res.imported > 0 || res.updated > 0 || res.deleted > 0)) {
          await loadWorkspaceData();
          setRefreshKey((k) => k + 1);
        }
      } catch {
        // Non-blocking background poll
      }
    };
    void pull();
    const id = window.setInterval(pull, 60000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [user, googleConnected, loadWorkspaceData]);

  useEffect(() => {
    api
      .me()
      .then((u) => {
        setUser(u);
        return loadWorkspaceData();
      })
      .catch(() => setUser(null))
      .finally(() => setCheckingAuth(false));
  }, [loadWorkspaceData]);

  async function handleAuthenticated(u: User) {
    setUser(u);
    if (u.role !== "manager" && tab === "manager") {
      setTab("studio");
    }
    await loadWorkspaceData();
  }

  async function handleLogout() {
    await api.logout().catch(() => undefined);
    setUser(null);
    setGoogleConnected(false);
    setSubjects([]);
    setUpcomingEntries([]);
  }

  async function toggleQuickTheme() {
    const next: Preferences["theme"] = preferences.theme === "dark" ? "light" : "dark";
    const updated = await api.updatePreferences({ theme: next }).catch(() => ({
      ...preferences,
      theme: next,
    }));
    setPreferences(updated);
  }

  if (checkingAuth) {
    return (
      <div className="auth-page">
        <div style={{ color: "var(--text-muted)", fontSize: 14 }}>
          Connecting to Self-Study Detective AI...
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthView onAuthenticated={handleAuthenticated} />;
  }

  const initials = (user.display_name || user.email).slice(0, 2).toUpperCase();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Brain size={20} />
          </div>
          <div>
            <div className="brand-title">Self-Study AI</div>
            <div className="brand-sub">Focus &amp; Planning Studio</div>
          </div>
        </div>

        <nav className="nav-list">
          <button
            className={`nav-btn ${tab === "studio" ? "active" : ""}`}
            onClick={() => setTab("studio")}
          >
            <Timer size={17} /> Focus Studio
          </button>
          <button
            className={`nav-btn ${tab === "planner" ? "active" : ""}`}
            onClick={() => setTab("planner")}
          >
            <CalendarClock size={17} /> Study Planner
          </button>
          <button
            className={`nav-btn ${tab === "analytics" ? "active" : ""}`}
            onClick={() => setTab("analytics")}
          >
            <BarChart3 size={17} /> Analytics
          </button>
          {user.role === "manager" && (
            <button
              className={`nav-btn ${tab === "manager" ? "active" : ""}`}
              onClick={() => setTab("manager")}
            >
              <Shield size={17} /> Manager Console
            </button>
          )}
          <button
            className={`nav-btn ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab("settings")}
          >
            <Settings size={17} /> Settings
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="user-chip">
            <div className="avatar">{initials}</div>
            <div className="user-meta">
              <div className="row" style={{ gap: 6 }}>
                <div className="user-name">{user.display_name || "User"}</div>
                <span
                  className={`badge ${user.role === "manager" ? "pause" : "study"}`}
                  style={{ padding: "1px 7px", fontSize: 10.5, textTransform: "capitalize" }}
                >
                  {user.role}
                </span>
              </div>
              <div className="user-email">{user.email}</div>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              className="btn btn-sm"
              style={{ flex: 1 }}
              onClick={toggleQuickTheme}
              title="Toggle theme"
            >
              {preferences.theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              {preferences.theme === "dark" ? "Light" : "Dark"}
            </button>
            <button className="btn btn-sm" style={{ flex: 1 }} onClick={handleLogout}>
              <LogOut size={14} /> Sign Out
            </button>
          </div>
        </div>
      </aside>

      <main className="main-area">
        {reminders.length > 0 && (
          <div className="alert info" style={{ marginBottom: 18 }}>
            <Bell size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              Upcoming block: <strong>{reminders[0].title || "Study session"}</strong> starts at{" "}
              {new Date(reminders[0].start_at).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
          </div>
        )}

        {tab === "studio" && (
          <FocusStudio
            subjects={subjects}
            preferences={preferences}
            calibration={calibration}
            upcomingEntries={upcomingEntries}
            preselectedEntry={preselectedEntry}
            onClearPreselected={() => setPreselectedEntry(null)}
            onDataChanged={() => {
              setRefreshKey((k) => k + 1);
              void loadWorkspaceData();
            }}
          />
        )}
        {tab === "planner" && (
          <PlannerView
            subjects={subjects}
            preferences={preferences}
            googleConnected={googleConnected}
            onSubjectsChanged={() => void loadWorkspaceData()}
            onScheduleChanged={() => {
              setRefreshKey((k) => k + 1);
              void loadWorkspaceData();
            }}
            onExecuteInStudio={(entry) => {
              setPreselectedEntry(entry);
              setTab("studio");
            }}
          />
        )}
        {tab === "analytics" && <AnalyticsView refreshKey={refreshKey} />}
        {tab === "manager" && user.role === "manager" && <ManagerView currentUser={user} />}
        {tab === "settings" && (
          <SettingsView
            preferences={preferences}
            calibration={calibration}
            onPreferencesSaved={(p) => setPreferences(p)}
            onCalibrationSaved={(c) => setCalibration(c)}
            onGoogleSynced={() => {
              setRefreshKey((k) => k + 1);
              void loadWorkspaceData();
            }}
            onAccountDeleted={() => setUser(null)}
          />
        )}
      </main>
    </div>
  );
}
