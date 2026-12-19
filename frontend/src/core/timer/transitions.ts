import type { SessionState } from "../../types/api";

const ACTIVE_STATES: SessionState[] = [
  "STUDYING",
  "AWAY",
  "BREAK",
  "MANUAL_PAUSE",
  "CAMERA_UNAVAILABLE",
  "COMPLETED",
];

export const ALLOWED_TRANSITIONS: Record<SessionState, Set<SessionState>> = {
  READY: new Set(ACTIVE_STATES),
  STUDYING: new Set(["AWAY", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"]),
  AWAY: new Set(["STUDYING", "BREAK", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"]),
  BREAK: new Set(["STUDYING", "AWAY", "MANUAL_PAUSE", "CAMERA_UNAVAILABLE", "COMPLETED"]),
  MANUAL_PAUSE: new Set(["STUDYING", "AWAY", "BREAK", "CAMERA_UNAVAILABLE", "COMPLETED"]),
  CAMERA_UNAVAILABLE: new Set(["STUDYING", "AWAY", "BREAK", "MANUAL_PAUSE", "COMPLETED"]),
  COMPLETED: new Set(),
};

export const CAMERA_ONLY_STATES = new Set<SessionState>(["AWAY", "CAMERA_UNAVAILABLE"]);

export function canTransition(
  mode: "camera" | "manual",
  from: SessionState,
  to: SessionState
): boolean {
  if (!ALLOWED_TRANSITIONS[from]?.has(to)) return false;
  if (mode === "manual" && CAMERA_ONLY_STATES.has(to)) return false;
  return true;
}

export function getOrCreateDeviceId(): string {
  const key = "ssda_device_id";
  let id = localStorage.getItem(key);
  if (!id || id.length < 8) {
    id = `web-${crypto.randomUUID().slice(0, 16)}`;
    localStorage.setItem(key, id);
  }
  return id;
}

export function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

export function formatMinutesShort(totalSeconds: number): string {
  const mins = Math.round(totalSeconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function todayIsoLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function dateToIsoLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseHHMMToMinutes(hhmm: string): number {
  const parts = hhmm.split(":");
  if (parts.length !== 2) return 0;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isNaN(h) || Number.isNaN(m)) return 0;
  return h * 60 + m;
}

/**
 * Computes the maximum study target minutes that fit inside [startHHMM, endHHMM]
 * using the exact same alternating study/break layout as backend generator.py.
 */
export function computeAutoTargetMinutes(
  startHHMM: string,
  endHHMM: string,
  blockMinutes: number,
  shortBreakMinutes: number,
  longBreakMinutes?: number | null,
  longBreakEvery?: number | null
): { windowMinutes: number; targetMinutes: number; breakMinutes: number } {
  const startM = parseHHMMToMinutes(startHHMM);
  const endM = parseHHMMToMinutes(endHHMM);
  const windowMinutes = Math.max(0, endM - startM);
  const blk = Math.max(5, Math.floor(blockMinutes || 40));
  const brk = Math.max(0, Math.floor(shortBreakMinutes || 0));

  if (windowMinutes <= 0) {
    return { windowMinutes: 0, targetMinutes: 0, breakMinutes: 0 };
  }

  let elapsed = 0;
  let study = 0;
  let breaks = 0;
  let count = 0;

  while (elapsed < windowMinutes) {
    const remainingWindow = windowMinutes - elapsed;
    const studyLen = Math.min(blk, remainingWindow);
    if (studyLen <= 0) break;
    study += studyLen;
    elapsed += studyLen;
    count += 1;

    if (elapsed >= windowMinutes) break;

    const isLong = Boolean(longBreakEvery && longBreakMinutes && count % longBreakEvery === 0);
    const nextBreak = isLong && longBreakMinutes ? longBreakMinutes : brk;
    // Only add a break if there is still time left for at least 1 minute of study afterwards
    if (nextBreak > 0 && elapsed + nextBreak < windowMinutes) {
      breaks += nextBreak;
      elapsed += nextBreak;
    } else if (nextBreak > 0) {
      break;
    }
  }

  return { windowMinutes, targetMinutes: study, breakMinutes: breaks };
}

export function stateMeta(state: SessionState): { label: string; tone: string } {
  switch (state) {
    case "READY":
      return { label: "Ready", tone: "neutral" };
    case "STUDYING":
      return { label: "Studying", tone: "study" };
    case "AWAY":
      return { label: "Away from Desk", tone: "away" };
    case "BREAK":
      return { label: "On Break", tone: "break" };
    case "MANUAL_PAUSE":
      return { label: "Paused", tone: "pause" };
    case "CAMERA_UNAVAILABLE":
      return { label: "Camera Unavailable", tone: "danger" };
    case "COMPLETED":
      return { label: "Completed", tone: "neutral" };
  }
}
