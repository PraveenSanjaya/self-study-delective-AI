import { FormEvent, useEffect, useState } from "react";
import {
  AlertCircle,
  Calendar,
  Camera,
  CheckCircle2,
  Download,
  Save,
  Sliders,
  Trash2,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { BackgroundJob, Calibration, GoogleStatus, Preferences } from "../types/api";

interface SettingsViewProps {
  preferences: Preferences;
  calibration: Calibration;
  onPreferencesSaved: (p: Preferences) => void;
  onCalibrationSaved: (c: Calibration) => void;
  onAccountDeleted: () => void;
}

export function SettingsView({
  preferences,
  calibration,
  onPreferencesSaved,
  onCalibrationSaved,
  onAccountDeleted,
}: SettingsViewProps) {
  const [prefs, setPrefs] = useState<Preferences>(preferences);
  const [cal, setCal] = useState<Calibration>(calibration);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [deletePassword, setDeletePassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => setPrefs(preferences), [preferences]);
  useEffect(() => setCal(calibration), [calibration]);

  useEffect(() => {
    Promise.all([api.getGoogleStatus(), api.getGoogleJobs()])
      .then(([status, j]) => {
        setGoogle(status);
        setJobs(j);
      })
      .catch(() => undefined);
  }, []);

  async function savePreferences(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.updatePreferences({
        timezone: prefs.timezone,
        daily_target_minutes: Number(prefs.daily_target_minutes),
        block_minutes: Number(prefs.block_minutes),
        short_break_minutes: Number(prefs.short_break_minutes),
        long_break_minutes: prefs.long_break_minutes ? Number(prefs.long_break_minutes) : null,
        long_break_every: prefs.long_break_every ? Number(prefs.long_break_every) : null,
        availability_start: prefs.availability_start,
        availability_end: prefs.availability_end,
        tracking_mode: prefs.tracking_mode,
        presence_confirm_ms: Number(prefs.presence_confirm_ms),
        absence_confirm_ms: Number(prefs.absence_confirm_ms),
        theme: prefs.theme,
        reminders_enabled: prefs.reminders_enabled,
        expression_panel_enabled: prefs.expression_panel_enabled,
      });
      onPreferencesSaved(updated);
      setNotice("Study preferences saved.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveCalibration(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.updateCalibration({
        device_label: cal.device_label,
        mirrored: cal.mirrored,
        face_min_confidence: Number(cal.face_min_confidence),
        body_min_confidence: Number(cal.body_min_confidence),
        pitch_min_deg: Number(cal.pitch_min_deg),
        pitch_max_deg: Number(cal.pitch_max_deg),
        face_area_min: Number(cal.face_area_min),
      });
      onCalibrationSaved(updated);
      setNotice("Camera calibration thresholds saved.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleConnectGoogle() {
    setError(null);
    try {
      const { authorization_url } = await api.connectGoogle();
      window.location.href = authorization_url;
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleDisconnectGoogle() {
    setError(null);
    try {
      await api.disconnectGoogle();
      setGoogle(await api.getGoogleStatus());
      setNotice("Disconnected Google Calendar.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleExportJson() {
    setError(null);
    try {
      const data = await api.exportAccount();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "self-study-account-export.json";
      a.click();
      URL.revokeObjectURL(url);
      setNotice("Account JSON export downloaded.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleDeleteAccount(e: FormEvent) {
    e.preventDefault();
    if (!deletePassword) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteAccount(deletePassword);
      onAccountDeleted();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Settings &amp; Integrations</h1>
          <p className="page-subtitle">
            Configure study targets, camera presence thresholds, Google Calendar sync, and account
            privacy.
          </p>
        </div>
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

      <div className="grid-2">
        {/* Study Preferences */}
        <div className="card">
          <div className="card-title">
            <Sliders size={16} /> Study &amp; Timer Preferences
          </div>
          <form className="stack" onSubmit={savePreferences}>
            <div className="grid-2">
              <div className="field">
                <label>IANA Timezone</label>
                <input
                  className="input"
                  value={prefs.timezone}
                  onChange={(e) => setPrefs({ ...prefs, timezone: e.target.value })}
                />
              </div>
              <div className="field">
                <label>Theme</label>
                <select
                  className="select"
                  value={prefs.theme}
                  onChange={(e) =>
                    setPrefs({ ...prefs, theme: e.target.value as Preferences["theme"] })
                  }
                >
                  <option value="system">System</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </div>
            </div>

            <div className="grid-3">
              <div className="field">
                <label>Daily Target (min)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1440}
                  value={prefs.daily_target_minutes}
                  onChange={(e) =>
                    setPrefs({ ...prefs, daily_target_minutes: Number(e.target.value) })
                  }
                />
              </div>
              <div className="field">
                <label>Study Block (min)</label>
                <input
                  className="input"
                  type="number"
                  min={5}
                  max={480}
                  value={prefs.block_minutes}
                  onChange={(e) => setPrefs({ ...prefs, block_minutes: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Short Break (min)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={120}
                  value={prefs.short_break_minutes}
                  onChange={(e) =>
                    setPrefs({ ...prefs, short_break_minutes: Number(e.target.value) })
                  }
                />
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>Availability Start</label>
                <input
                  className="input"
                  type="time"
                  value={prefs.availability_start}
                  onChange={(e) => setPrefs({ ...prefs, availability_start: e.target.value })}
                />
              </div>
              <div className="field">
                <label>Availability End</label>
                <input
                  className="input"
                  type="time"
                  value={prefs.availability_end}
                  onChange={(e) => setPrefs({ ...prefs, availability_end: e.target.value })}
                />
              </div>
            </div>

            <div className="grid-3">
              <div className="field">
                <label>Tracking Mode</label>
                <select
                  className="select"
                  value={prefs.tracking_mode}
                  onChange={(e) =>
                    setPrefs({
                      ...prefs,
                      tracking_mode: e.target.value as Preferences["tracking_mode"],
                    })
                  }
                >
                  <option value="face">Face</option>
                  <option value="body">Body</option>
                  <option value="combined">Combined</option>
                </select>
              </div>
              <div className="field">
                <label>Presence Confirm (ms)</label>
                <input
                  className="input"
                  type="number"
                  min={200}
                  max={10000}
                  value={prefs.presence_confirm_ms}
                  onChange={(e) =>
                    setPrefs({ ...prefs, presence_confirm_ms: Number(e.target.value) })
                  }
                />
              </div>
              <div className="field">
                <label>Absence Confirm (ms)</label>
                <input
                  className="input"
                  type="number"
                  min={500}
                  max={60000}
                  value={prefs.absence_confirm_ms}
                  onChange={(e) =>
                    setPrefs({ ...prefs, absence_confirm_ms: Number(e.target.value) })
                  }
                />
              </div>
            </div>

            <div>
              <label className="switch-row" style={{ cursor: "pointer" }}>
                <span style={{ fontSize: 13.5 }}>Enable upcoming session reminders</span>
                <input
                  type="checkbox"
                  checked={prefs.reminders_enabled}
                  onChange={(e) => setPrefs({ ...prefs, reminders_enabled: e.target.checked })}
                />
              </label>
              <label className="switch-row" style={{ cursor: "pointer" }}>
                <span style={{ fontSize: 13.5 }}>Show Focus &amp; Engagement Cues panel</span>
                <input
                  type="checkbox"
                  checked={prefs.expression_panel_enabled}
                  onChange={(e) =>
                    setPrefs({ ...prefs, expression_panel_enabled: e.target.checked })
                  }
                />
              </label>
            </div>

            <button className="btn btn-primary" type="submit" disabled={busy}>
              <Save size={15} /> Save Preferences
            </button>
          </form>
        </div>

        {/* Camera Calibration & Integrations */}
        <div className="stack">
          <div className="card">
            <div className="card-title">
              <Camera size={16} /> Camera Calibration (Thresholds Only)
            </div>
            <form className="stack" onSubmit={saveCalibration}>
              <div className="grid-2">
                <div className="field">
                  <label>Face Min Confidence ({Math.round(cal.face_min_confidence * 100)}%)</label>
                  <input
                    type="range"
                    min={0.1}
                    max={0.95}
                    step={0.05}
                    value={cal.face_min_confidence}
                    onChange={(e) =>
                      setCal({ ...cal, face_min_confidence: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="field">
                  <label>Body Min Confidence ({Math.round(cal.body_min_confidence * 100)}%)</label>
                  <input
                    type="range"
                    min={0.1}
                    max={0.95}
                    step={0.05}
                    value={cal.body_min_confidence}
                    onChange={(e) =>
                      setCal({ ...cal, body_min_confidence: Number(e.target.value) })
                    }
                  />
                </div>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label>Pitch Min (°)</label>
                  <input
                    className="input"
                    type="number"
                    min={-90}
                    max={89}
                    value={cal.pitch_min_deg}
                    onChange={(e) => setCal({ ...cal, pitch_min_deg: Number(e.target.value) })}
                  />
                </div>
                <div className="field">
                  <label>Pitch Max (°)</label>
                  <input
                    className="input"
                    type="number"
                    min={-89}
                    max={90}
                    value={cal.pitch_max_deg}
                    onChange={(e) => setCal({ ...cal, pitch_max_deg: Number(e.target.value) })}
                  />
                </div>
              </div>
              <label className="row" style={{ fontSize: 13.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={cal.mirrored}
                  onChange={(e) => setCal({ ...cal, mirrored: e.target.checked })}
                />
                <span>Mirror local camera preview</span>
              </label>
              <button className="btn btn-primary" type="submit" disabled={busy}>
                <Save size={15} /> Save Calibration
              </button>
            </form>
          </div>

          <div className="card">
            <div className="row-between" style={{ marginBottom: 10 }}>
              <div className="card-title" style={{ margin: 0 }}>
                <Calendar size={16} /> Google Calendar Sync
              </div>
              <span className={`badge ${google?.connected ? "study" : "neutral"}`}>
                {google?.connected
                  ? "Connected"
                  : google?.configured
                    ? "Not Connected"
                    : "Server Unconfigured"}
              </span>
            </div>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 12px" }}>
              {google?.configured
                ? "Export scheduled study blocks directly to your Google Calendar."
                : "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and ENCRYPTION_KEY in backend/.env to enable OAuth sync."}
            </p>
            <div className="row">
              {google?.connected ? (
                <button className="btn btn-danger btn-sm" onClick={handleDisconnectGoogle}>
                  Disconnect Calendar
                </button>
              ) : (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={!google?.configured}
                  onClick={handleConnectGoogle}
                >
                  Connect Google Calendar
                </button>
              )}
              {jobs.length > 0 && (
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {jobs.length} recent sync job(s)
                </span>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-title">Account Data &amp; Privacy</div>
            <div className="stack">
              <div className="row-between">
                <span style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  Download all your sessions, subjects, and settings as JSON.
                </span>
                <button className="btn btn-sm" onClick={handleExportJson}>
                  <Download size={14} /> Export JSON
                </button>
              </div>
              <form
                className="row"
                onSubmit={handleDeleteAccount}
                style={{ paddingTop: 10, borderTop: "1px solid var(--border)" }}
              >
                <input
                  className="input"
                  style={{ flex: 1 }}
                  type="password"
                  placeholder="Confirm password to delete account"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                />
                <button
                  className="btn btn-danger btn-sm"
                  type="submit"
                  disabled={busy || !deletePassword}
                >
                  <Trash2 size={14} /> Delete Account
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
