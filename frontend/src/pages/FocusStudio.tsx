import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Camera,
  CameraOff,
  CheckCircle2,
  Coffee,
  Eye,
  Pause,
  Play,
  RefreshCw,
  Save,
  Smile,
  Square,
  UserCheck,
  UserX,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import {
  canTransition,
  formatDuration,
  formatMinutesShort,
  getOrCreateDeviceId,
  stateMeta,
} from "../core/timer/transitions";
import type {
  Calibration,
  Preferences,
  ScheduleEntry,
  SessionSnapshot,
  SessionState,
  Subject,
} from "../types/api";

interface FocusStudioProps {
  subjects: Subject[];
  preferences: Preferences;
  calibration: Calibration;
  todayEntries: ScheduleEntry[];
  onDataChanged: () => void;
}

export function FocusStudio({
  subjects,
  preferences,
  calibration,
  todayEntries,
  onDataChanged,
}: FocusStudioProps) {
  const [deviceId] = useState(getOrCreateDeviceId);
  const [active, setActive] = useState<SessionSnapshot | null>(null);
  const [history, setHistory] = useState<SessionSnapshot[]>([]);
  const [mode, setMode] = useState<"camera" | "manual">("camera");
  const [subjectId, setSubjectId] = useState<string>("");
  const [scheduleEntryId, setScheduleEntryId] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Camera & client-side presence detector state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const prevLumaRef = useRef<Uint8ClampedArray | null>(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [autoDetect, setAutoDetect] = useState(false);
  const [presenceScore, setPresenceScore] = useState(0);
  const [detectedPresent, setDetectedPresent] = useState<boolean | null>(null);
  const [focusCue, setFocusCue] = useState("Camera off — ready to start");

  const activeRef = useRef<SessionSnapshot | null>(null);
  activeRef.current = active;

  const loadSessions = useCallback(async () => {
    try {
      const [act, list] = await Promise.all([api.getActiveSession(), api.listSessions(8, 0)]);
      setActive(act);
      if (act) {
        setNotes(act.notes || "");
        setMode(act.mode);
      }
      setHistory(list.items);
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  // 1-second UI tick
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Periodic checkpoint every 10s so server credits elapsed time accurately
  useEffect(() => {
    if (!active || active.ended_at) return;
    const id = window.setInterval(async () => {
      const curr = activeRef.current;
      if (!curr || curr.ended_at) return;
      try {
        await api.checkpoint(curr.id, deviceId, new Date().toISOString());
      } catch {
        // Silent retry on next interval
      }
    }, 10000);
    return () => window.clearInterval(id);
  }, [active?.id, active?.ended_at, deviceId]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    prevLumaRef.current = null;
    setCameraOn(false);
    setAutoDetect(false);
    setDetectedPresent(null);
    setPresenceScore(0);
    setFocusCue("Camera stopped");
  }, []);

  useEffect(() => stopCamera, [stopCamera]);

  async function startCamera() {
    setCameraError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError("Browser camera API is unavailable in this environment.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 400 }, facingMode: "user" },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setCameraOn(true);
      setFocusCue("Live local camera active — no frames uploaded");
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Camera permission denied or no webcam found.";
      setCameraError(msg);
      if (active && active.mode === "camera" && active.state !== "CAMERA_UNAVAILABLE") {
        await sendTransition("CAMERA_UNAVAILABLE", "camera_permission_denied");
      }
    }
  }

  const sendTransition = useCallback(
    async (toState: Exclude<SessionState, "READY">, reason?: string) => {
      const curr = activeRef.current;
      if (!curr || curr.ended_at) return;
      if (!canTransition(curr.mode, curr.state, toState)) return;
      setError(null);
      try {
        const occurredAt = new Date().toISOString();
        const res = await api.sendEvents(curr.id, deviceId, [
          {
            id: crypto.randomUUID(),
            seq: curr.last_seq + 1,
            type: "transition",
            to_state: toState,
            reason: reason ?? null,
            occurred_at: occurredAt,
          },
        ]);
        if (res.rejected.length > 0) {
          setError(res.rejected[0].message);
          return;
        }
        setActive(res.snapshot.ended_at ? null : res.snapshot);
        if (res.snapshot.ended_at) {
          setNotice("Study session completed and saved.");
          await loadSessions();
          onDataChanged();
        }
      } catch (err) {
        if (err instanceof ApiClientError) {
          if (err.code === "lease_held") {
            setError("Another tab holds this session lease. Click 'Take Over Session' to resume here.");
          } else {
            setError(err.message);
          }
        }
      }
    },
    [deviceId, loadSessions, onDataChanged]
  );

  // Local canvas presence analyzer (privacy-preserving, runs strictly on-device)
  useEffect(() => {
    if (!cameraOn) return;
    let streakMs = 0;
    let lastSignal: boolean | null = null;

    const timer = window.setInterval(() => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState < 2) return;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;

      canvas.width = 64;
      canvas.height = 40;
      ctx.drawImage(video, 0, 0, 64, 40);
      const { data } = ctx.getImageData(0, 0, 64, 40);
      const luma = new Uint8ClampedArray(64 * 40);
      let centerEnergy = 0;
      let skinPixels = 0;
      let motionDiff = 0;

      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const y = 0.299 * r + 0.587 * g + 0.114 * b;
        luma[p] = y;
        if (prevLumaRef.current) {
          motionDiff += Math.abs(y - prevLumaRef.current[p]);
        }
        const x = p % 64;
        const row = Math.floor(p / 64);
        if (x >= 16 && x <= 48 && row >= 6 && row <= 34) {
          centerEnergy += y > 22 && y < 240 ? 1 : 0;
          if (r > 75 && g > 40 && b > 25 && r > g && r > b && r - g > 10) {
            skinPixels++;
          }
        }
      }
      prevLumaRef.current = luma;

      const avgMotion = motionDiff / (64 * 40);
      const skinRatio = skinPixels / (33 * 29);
      const centerRatio = centerEnergy / (33 * 29);
      const score = Math.min(
        1,
        Math.max(0, skinRatio * 2.4 + Math.min(avgMotion / 18, 0.35) + centerRatio * 0.25)
      );
      setPresenceScore(score);

      const threshold = calibration.face_min_confidence;
      const presentNow = score >= threshold;
      setDetectedPresent(presentNow);
      setFocusCue(
        presentNow
          ? avgMotion > 10
            ? "Active engagement detected at desk"
            : "Steady posture & focused presence"
          : "Subject not detected in frame"
      );

      const curr = activeRef.current;
      if (autoDetect && curr && curr.mode === "camera" && !curr.ended_at) {
        if (lastSignal === presentNow) {
          streakMs += 700;
        } else {
          lastSignal = presentNow;
          streakMs = 700;
        }
        if (
          presentNow &&
          (curr.state === "AWAY" || curr.state === "READY") &&
          streakMs >= preferences.presence_confirm_ms
        ) {
          streakMs = 0;
          void sendTransition("STUDYING", "camera_presence_confirmed");
        } else if (
          !presentNow &&
          curr.state === "STUDYING" &&
          streakMs >= preferences.absence_confirm_ms
        ) {
          streakMs = 0;
          void sendTransition("AWAY", "camera_absence_confirmed");
        }
      }
    }, 700);

    return () => window.clearInterval(timer);
  }, [
    cameraOn,
    autoDetect,
    calibration.face_min_confidence,
    preferences.presence_confirm_ms,
    preferences.absence_confirm_ms,
    sendTransition,
  ]);

  async function handleStartSession() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api.startSession({
        device_id: deviceId,
        mode,
        subject_id: subjectId || null,
        schedule_entry_id: scheduleEntryId || null,
        notes,
      });
      // Immediately transition READY -> STUDYING so timer begins counting right away
      const res = await api.sendEvents(created.id, deviceId, [
        {
          id: crypto.randomUUID(),
          seq: created.last_seq + 1,
          type: "transition",
          to_state: "STUDYING",
          reason: "session_started",
          occurred_at: new Date().toISOString(),
        },
      ]);
      setActive(res.snapshot);
      await loadSessions();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleTakeover() {
    if (!active) return;
    setBusy(true);
    setError(null);
    try {
      const snap = await api.claimLease(active.id, deviceId, true);
      setActive(snap);
      setNotice("Session lease transferred to this tab.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveNotes() {
    if (!active) return;
    try {
      const snap = await api.updateSessionNotes(active.id, notes);
      setActive(snap);
      setNotice("Session notes saved.");
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleForceEnd() {
    if (!active) return;
    setBusy(true);
    setError(null);
    try {
      await api.checkpoint(active.id, deviceId, new Date().toISOString()).catch(() => undefined);
      await sendTransition("COMPLETED", "user_completed");
    } catch {
      await api.endSession(active.id);
      setActive(null);
      await loadSessions();
      onDataChanged();
    } finally {
      setBusy(false);
    }
  }

  // Compute live elapsed seconds including the currently open interval
  const openExtraSec = active
    ? Math.max(0, Math.floor((nowMs - new Date(active.state_since).getTime()) / 1000))
    : 0;

  const baseTotals = active?.totals_seconds ?? {
    study: 0,
    manual_study: 0,
    away: 0,
    break: 0,
    manual_pause: 0,
    camera_unavailable: 0,
  };
  const openServerCredited = active?.open_interval
    ? Math.max(
        0,
        Math.floor(
          (new Date(active.open_interval.known_until).getTime() -
            new Date(active.open_interval.start_at).getTime()) /
            1000
        )
      )
    : 0;
  const deltaOpen = Math.max(0, openExtraSec - openServerCredited);

  const liveStudySec =
    baseTotals.study +
    baseTotals.manual_study +
    (active?.state === "STUDYING" ? deltaOpen : 0);
  const liveBreakSec = baseTotals.break + (active?.state === "BREAK" ? deltaOpen : 0);
  const liveAwaySec = baseTotals.away + (active?.state === "AWAY" ? deltaOpen : 0);
  const livePauseSec =
    baseTotals.manual_pause + (active?.state === "MANUAL_PAUSE" ? deltaOpen : 0);

  const meta = stateMeta(active?.state ?? "READY");
  const subjectMap = new Map(subjects.map((s) => [s.id, s]));

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Focus Studio</h1>
          <p className="page-subtitle">
            Track study sessions with event-sourced accuracy, optional on-device camera presence,
            and instant break handling.
          </p>
        </div>
        {active && (
          <div className="row">
            <span className={`badge ${meta.tone}`}>
              <span className="dot" />
              {meta.label}
            </span>
            <button className="btn btn-sm" onClick={handleTakeover} disabled={busy}>
              <RefreshCw size={14} /> Take Over Lease
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="alert error">
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="alert success">
          <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{notice}</span>
        </div>
      )}

      <div className="studio-grid">
        {/* Left: Timer & Controls */}
        <div className="card">
          <div className="row-between" style={{ marginBottom: 14 }}>
            <div className="card-title" style={{ margin: 0 }}>
              Live Study Timer
            </div>
            <span className="badge neutral">
              {active ? `${active.mode === "camera" ? "Camera" : "Manual"} mode` : "Not started"}
            </span>
          </div>

          <div className="timer-display">
            <span className={`badge ${meta.tone}`}>
              <span className="dot" />
              {meta.label}
            </span>
            <div className="timer-clock mono">{formatDuration(liveStudySec)}</div>
            <div className="timer-sub">
              {active
                ? `In ${meta.label.toLowerCase()} for ${formatDuration(openExtraSec)} · Event #${active.last_seq}`
                : "Choose a subject and mode below, then press Start Studying."}
            </div>
          </div>

          {!active ? (
            <div className="stack">
              <div className="grid-2">
                <div className="field">
                  <label>Tracking Mode</label>
                  <select
                    className="select"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as "camera" | "manual")}
                  >
                    <option value="camera">Camera-Assisted (Presence + Manual)</option>
                    <option value="manual">Manual Timer Only</option>
                  </select>
                </div>
                <div className="field">
                  <label>Subject</label>
                  <select
                    className="select"
                    value={subjectId}
                    onChange={(e) => setSubjectId(e.target.value)}
                  >
                    <option value="">No subject</option>
                    {subjects
                      .filter((s) => !s.archived)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              {todayEntries.length > 0 && (
                <div className="field">
                  <label>Link to Today&apos;s Scheduled Block (Optional)</label>
                  <select
                    className="select"
                    value={scheduleEntryId}
                    onChange={(e) => setScheduleEntryId(e.target.value)}
                  >
                    <option value="">Unlinked free session</option>
                    {todayEntries
                      .filter((e) => e.kind === "study")
                      .map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.title || "Study block"} (
                          {new Date(e.start_at).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          –
                          {new Date(e.end_at).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          )
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <button
                className="btn btn-study"
                style={{ padding: "12px 18px", fontSize: 15 }}
                onClick={handleStartSession}
                disabled={busy}
              >
                <Play size={17} /> Start Studying
              </button>
            </div>
          ) : (
            <div className="stack">
              <div className="row">
                {active.state !== "STUDYING" && (
                  <button
                    className="btn btn-study"
                    onClick={() => sendTransition("STUDYING", "manual_resume")}
                    disabled={busy}
                  >
                    <Play size={15} /> Resume Studying
                  </button>
                )}
                {active.state !== "BREAK" && (
                  <button
                    className="btn"
                    onClick={() => sendTransition("BREAK", "user_break")}
                    disabled={busy}
                  >
                    <Coffee size={15} /> Take Break
                  </button>
                )}
                {active.state !== "MANUAL_PAUSE" && (
                  <button
                    className="btn"
                    onClick={() => sendTransition("MANUAL_PAUSE", "user_pause")}
                    disabled={busy}
                  >
                    <Pause size={15} /> Pause
                  </button>
                )}
                {active.mode === "camera" && active.state !== "AWAY" && (
                  <button
                    className="btn"
                    onClick={() => sendTransition("AWAY", "simulated_away")}
                    disabled={busy}
                  >
                    <UserX size={15} /> Mark Away
                  </button>
                )}
                <button className="btn btn-danger" onClick={handleForceEnd} disabled={busy}>
                  <Square size={15} /> End Session
                </button>
              </div>

              <div className="stat-strip">
                <div className="mini-stat">
                  <div className="mini-stat-label">Study</div>
                  <div className="mini-stat-val mono" style={{ color: "var(--study)" }}>
                    {formatDuration(liveStudySec)}
                  </div>
                </div>
                <div className="mini-stat">
                  <div className="mini-stat-label">Break</div>
                  <div className="mini-stat-val mono" style={{ color: "var(--break)" }}>
                    {formatDuration(liveBreakSec)}
                  </div>
                </div>
                <div className="mini-stat">
                  <div className="mini-stat-label">Away</div>
                  <div className="mini-stat-val mono" style={{ color: "var(--away)" }}>
                    {formatDuration(liveAwaySec)}
                  </div>
                </div>
                <div className="mini-stat">
                  <div className="mini-stat-label">Paused</div>
                  <div className="mini-stat-val mono" style={{ color: "var(--pause)" }}>
                    {formatDuration(livePauseSec)}
                  </div>
                </div>
              </div>

              <div className="field">
                <label>Session Notes</label>
                <textarea
                  className="textarea"
                  placeholder="Jot down topics covered, blockers, or key takeaways..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button className="btn btn-sm" onClick={handleSaveNotes}>
                    <Save size={14} /> Save Notes
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right: On-Device Camera Presence & Focus Cues */}
        <div className="stack">
          <div className="card">
            <div className="row-between" style={{ marginBottom: 12 }}>
              <div className="card-title" style={{ margin: 0 }}>
                <Camera size={16} /> On-Device Presence Monitor
              </div>
              {cameraOn ? (
                <button className="btn btn-sm" onClick={stopCamera}>
                  <CameraOff size={14} /> Stop Camera
                </button>
              ) : (
                <button className="btn btn-sm btn-primary" onClick={startCamera}>
                  <Camera size={14} /> Enable Camera
                </button>
              )}
            </div>

            <div className="camera-frame">
              <video
                ref={videoRef}
                playsInline
                muted
                className={`camera-video ${calibration.mirrored ? "mirrored" : ""}`}
                style={{ display: cameraOn ? "block" : "none" }}
              />
              <canvas ref={canvasRef} style={{ display: "none" }} />
              {!cameraOn && (
                <div style={{ textAlign: "center", padding: 20 }}>
                  <Camera size={30} style={{ opacity: 0.65, marginBottom: 8 }} />
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>Camera Preview Off</div>
                  <div style={{ fontSize: 12, opacity: 0.72, marginTop: 4 }}>
                    Enable your webcam for automatic desk presence detection (100% local).
                  </div>
                </div>
              )}
              {cameraOn && (
                <div className="camera-overlay">
                  <span className="camera-pill">
                    {detectedPresent ? "Present at Desk" : "Away / Low Signal"} ·{" "}
                    {Math.round(presenceScore * 100)}%
                  </span>
                  <span className="camera-pill" style={{ alignSelf: "flex-end" }}>
                    Mode: {preferences.tracking_mode}
                  </span>
                </div>
              )}
            </div>

            {cameraError && (
              <div className="alert warn" style={{ marginTop: 10 }}>
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{cameraError}</span>
              </div>
            )}

            <div className="stack" style={{ marginTop: 12, gap: 10 }}>
              <div>
                <div className="row-between" style={{ fontSize: 12, marginBottom: 5 }}>
                  <span style={{ color: "var(--text-muted)" }}>
                    Presence Confidence (Threshold {Math.round(calibration.face_min_confidence * 100)}
                    %)
                  </span>
                  <span className="mono">{Math.round(presenceScore * 100)}%</span>
                </div>
                <div className="meter-track">
                  <div
                    className="meter-fill"
                    style={{
                      width: `${Math.round(presenceScore * 100)}%`,
                      background:
                        presenceScore >= calibration.face_min_confidence
                          ? "var(--study)"
                          : "var(--away)",
                    }}
                  />
                </div>
              </div>

              <label
                className="row"
                style={{ fontSize: 13, cursor: "pointer", userSelect: "none" }}
              >
                <input
                  type="checkbox"
                  checked={autoDetect}
                  disabled={!cameraOn}
                  onChange={(e) => setAutoDetect(e.target.checked)}
                />
                <span>
                  Auto-switch Study / Away (confirm {preferences.presence_confirm_ms}ms /{" "}
                  {preferences.absence_confirm_ms}ms)
                </span>
              </label>
            </div>
          </div>

          {preferences.expression_panel_enabled && (
            <div className="card">
              <div className="card-title">
                <Smile size={16} /> Focus &amp; Engagement Cues
              </div>
              <div className="list-item">
                <div className="row">
                  {detectedPresent ? (
                    <UserCheck size={18} style={{ color: "var(--study)" }} />
                  ) : (
                    <Eye size={18} style={{ color: "var(--text-muted)" }} />
                  )}
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{focusCue}</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      Pitch window {calibration.pitch_min_deg}° to {calibration.pitch_max_deg}° ·
                      Local processing only
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Recent Sessions */}
      <div className="card">
        <div className="row-between" style={{ marginBottom: 12 }}>
          <div className="card-title" style={{ margin: 0 }}>
            Recent Study Sessions
          </div>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Showing latest {history.length}
          </span>
        </div>

        {history.length === 0 ? (
          <div className="empty-state">
            No sessions recorded yet. Start your first session above to build your study log.
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            {history.map((s) => {
              const totalStudy = s.totals_seconds.study + s.totals_seconds.manual_study;
              const sub = s.subject_id ? subjectMap.get(s.subject_id) : null;
              const sm = stateMeta(s.state);
              return (
                <div className="list-item" key={s.id}>
                  <div className="row" style={{ gap: 12 }}>
                    <span
                      className="color-swatch"
                      style={{ background: sub?.color ?? "#8a8f98" }}
                    />
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>
                        {sub ? sub.name : "General Study"}{" "}
                        <span style={{ fontWeight: 400, color: "var(--text-muted)", fontSize: 12 }}>
                          ({s.mode})
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {new Date(s.started_at).toLocaleString()}
                        {s.notes ? ` · ${s.notes.slice(0, 60)}` : ""}
                      </div>
                    </div>
                  </div>
                  <div className="row">
                    <span className="mono" style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {formatMinutesShort(totalStudy)}
                    </span>
                    <span className={`badge ${sm.tone}`}>{sm.label}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
