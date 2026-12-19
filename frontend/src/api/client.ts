import type {
  BackgroundJob,
  Calibration,
  DailyAnalytics,
  DailyTarget,
  GoogleStatus,
  ManagerOverview,
  PlanPreview,
  Preferences,
  ScheduleEntry,
  SessionListResponse,
  SessionSnapshot,
  SessionState,
  Subject,
  UpcomingReminder,
  User,
  UserRole,
  WeeklyAnalytics,
} from "../types/api";

export class ApiClientError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let csrfTokenMemory = "";

export function setCsrfToken(token: string) {
  csrfTokenMemory = token;
}

function readCookie(name: string): string {
  const match = document.cookie
    .split("; ")
    .find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.split("=").slice(1).join("=")) : "";
}

function getCsrfToken(): string {
  return readCookie("csrf_token") || csrfTokenMemory;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const token = getCsrfToken();
    if (token) {
      headers.set("X-CSRF-Token", token);
    }
  }

  const res = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: "include",
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const errObj = (data as { error?: { code?: string; message?: string; details?: unknown } })?.error;
    let message = errObj?.message || `Request failed (${res.status})`;
    if (errObj?.code === "validation_error" && Array.isArray(errObj.details) && errObj.details.length > 0) {
      const first = errObj.details[0] as { loc?: string[]; msg?: string };
      if (first?.msg) {
        const field = first.loc?.filter((p) => p !== "body").join(".");
        message = field ? `${field}: ${first.msg}` : first.msg;
      }
    } else if (errObj?.code === "schedule_overlap" && Array.isArray(errObj.details) && errObj.details.length > 0) {
      const c = errObj.details[0] as { title?: string; start_at?: string; end_at?: string };
      if (c?.start_at && c?.end_at) {
        const sTime = new Date(c.start_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const eTime = new Date(c.end_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        message = `Overlaps existing "${c.title || "Schedule block"}" (${sTime} – ${eTime}). Delete or clear conflicting blocks, or pick a free time window.`;
      }
    }
    throw new ApiClientError(
      res.status,
      errObj?.code || `http_${res.status}`,
      message,
      errObj?.details
    );
  }

  return data as T;
}

export const api = {
  // Auth
  me: async () => {
    const u = await request<User>("/api/auth/me");
    setCsrfToken(u.csrf_token);
    return u;
  },
  register: async (
    email: string,
    password: string,
    display_name: string,
    role: UserRole = "staff"
  ) => {
    const u = await request<User>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, display_name, role }),
    });
    setCsrfToken(u.csrf_token);
    return u;
  },
  login: async (email: string, password: string) => {
    const u = await request<User>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    setCsrfToken(u.csrf_token);
    return u;
  },
  logout: async () => {
    await request<void>("/api/auth/logout", { method: "POST" });
    setCsrfToken("");
  },

  // Manager Console (RBAC: manager role only)
  getManagerOverview: () => request<ManagerOverview>("/api/manager/overview"),
  updateMemberRole: (userId: string, role: UserRole) =>
    request<{ id: string; email: string; role: UserRole; is_active: boolean }>(
      `/api/manager/users/${userId}/role`,
      {
        method: "PATCH",
        body: JSON.stringify({ role }),
      }
    ),
  updateMemberStatus: (userId: string, is_active: boolean) =>
    request<{ id: string; email: string; role: UserRole; is_active: boolean }>(
      `/api/manager/users/${userId}/status`,
      {
        method: "PATCH",
        body: JSON.stringify({ is_active }),
      }
    ),

  // Preferences & Calibration
  getPreferences: () => request<Preferences>("/api/preferences"),
  updatePreferences: (patch: Partial<Preferences>) =>
    request<Preferences>("/api/preferences", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  getCalibration: () => request<Calibration>("/api/calibration"),
  updateCalibration: (body: Omit<Calibration, "calibrated_at">) =>
    request<Calibration>("/api/calibration", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  // Subjects
  listSubjects: () => request<Subject[]>("/api/subjects"),
  createSubject: (body: { name: string; color: string; archived?: boolean }) =>
    request<Subject>("/api/subjects", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSubject: (id: string, body: { name: string; color: string; archived: boolean }) =>
    request<Subject>(`/api/subjects/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteSubject: (id: string) =>
    request<void>(`/api/subjects/${id}`, { method: "DELETE" }),

  // Daily targets
  getTarget: (day: string) => request<DailyTarget>(`/api/targets/${day}`),
  setTarget: (day: string, target_minutes: number) =>
    request<DailyTarget>(`/api/targets/${day}`, {
      method: "PUT",
      body: JSON.stringify({ target_minutes }),
    }),

  // Schedule & Plan Generator
  listSchedule: (fromIso: string, toIso: string) =>
    request<ScheduleEntry[]>(
      `/api/schedule?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`
    ),
  createSchedule: (body: {
    kind: "study" | "break";
    title: string;
    notes?: string;
    subject_id?: string | null;
    start_at: string;
    end_at: string;
    recurrence?: { weekdays: number[]; weeks: number } | null;
  }) =>
    request<ScheduleEntry[]>("/api/schedule", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteSchedule: (id: string) =>
    request<void>(`/api/schedule/${id}`, { method: "DELETE" }),
  previewPlan: (body: {
    date: string;
    target_minutes?: number | null;
    block_minutes?: number | null;
    short_break_minutes?: number | null;
    long_break_minutes?: number | null;
    long_break_every?: number | null;
    start_time?: string | null;
    window_end?: string | null;
    subject_id?: string | null;
  }) =>
    request<PlanPreview>("/api/schedule/plan", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  commitPlan: (body: {
    date: string;
    target_minutes?: number | null;
    block_minutes?: number | null;
    short_break_minutes?: number | null;
    long_break_minutes?: number | null;
    long_break_every?: number | null;
    start_time?: string | null;
    window_end?: string | null;
    subject_id?: string | null;
  }) =>
    request<ScheduleEntry[]>("/api/schedule/plan/commit", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Sessions & Tracking
  getActiveSession: () => request<SessionSnapshot | null>("/api/sessions/active"),
  listSessions: (limit = 15, offset = 0) =>
    request<SessionListResponse>(`/api/sessions?limit=${limit}&offset=${offset}`),
  startSession: (body: {
    device_id: string;
    mode: "camera" | "manual";
    subject_id?: string | null;
    schedule_entry_id?: string | null;
    notes?: string;
  }) =>
    request<SessionSnapshot>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  sendEvents: (
    sessionId: string,
    device_id: string,
    events: Array<{
      id: string;
      seq: number;
      type: "transition";
      to_state: Exclude<SessionState, "READY">;
      reason?: string | null;
      occurred_at: string;
    }>
  ) =>
    request<{
      acked: string[];
      deferred: string[];
      rejected: Array<{ id: string; code: string; message: string }>;
      last_seq: number;
      snapshot: SessionSnapshot;
    }>(`/api/sessions/${sessionId}/events`, {
      method: "POST",
      body: JSON.stringify({ device_id, events }),
    }),
  checkpoint: (sessionId: string, device_id: string, at: string) =>
    request<{ last_event_at: string }>(`/api/sessions/${sessionId}/checkpoint`, {
      method: "POST",
      body: JSON.stringify({ device_id, at }),
    }),
  claimLease: (sessionId: string, device_id: string, takeover = false) =>
    request<SessionSnapshot>(`/api/sessions/${sessionId}/lease`, {
      method: "POST",
      body: JSON.stringify({ device_id, takeover }),
    }),
  updateSessionNotes: (sessionId: string, notes: string) =>
    request<SessionSnapshot>(`/api/sessions/${sessionId}/notes`, {
      method: "PATCH",
      body: JSON.stringify({ notes }),
    }),
  endSession: (sessionId: string) =>
    request<SessionSnapshot>(`/api/sessions/${sessionId}/end`, {
      method: "POST",
    }),

  // Analytics & Export
  getDailyAnalytics: (dateStr?: string) =>
    request<DailyAnalytics>(
      dateStr ? `/api/analytics/daily?date=${encodeURIComponent(dateStr)}` : "/api/analytics/daily"
    ),
  getWeeklyAnalytics: (weekStart?: string) =>
    request<WeeklyAnalytics>(
      weekStart
        ? `/api/analytics/weekly?week_start=${encodeURIComponent(weekStart)}`
        : "/api/analytics/weekly"
    ),
  exportSummaryUrl: (from: string, to: string) =>
    `/api/export/summary.csv?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  exportIntervalsUrl: (from: string, to: string) =>
    `/api/export/intervals.csv?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,

  // Integrations & Reminders & Account
  getGoogleStatus: () => request<GoogleStatus>("/api/integrations/google/status"),
  connectGoogle: () => request<{ authorization_url: string }>("/api/integrations/google/connect"),
  disconnectGoogle: () =>
    request<void>("/api/integrations/google/disconnect", { method: "POST" }),
  listGoogleCalendars: () =>
    request<Array<{ id: string; summary: string; primary: boolean }>>(
      "/api/integrations/google/calendars"
    ),
  selectGoogleCalendar: (calendar_id: string) =>
    request<{ calendar_id: string }>("/api/integrations/google/calendar", {
      method: "PUT",
      body: JSON.stringify({ calendar_id }),
    }),
  importGoogleEvents: (days_ahead = 30) =>
    request<{
      imported: number;
      updated: number;
      deleted: number;
      skipped_overlaps: number;
      last_sync_at: string;
    }>(`/api/integrations/google/import?days_ahead=${days_ahead}`, {
      method: "POST",
    }),
  connectGoogleIcal: (ical_url: string) =>
    request<{
      imported: number;
      updated: number;
      deleted: number;
      skipped_overlaps: number;
      last_sync_at: string;
    }>("/api/integrations/google/ical", {
      method: "POST",
      body: JSON.stringify({ ical_url }),
    }),
  exportEntriesToGoogle: (entry_ids: string[]) =>
    request<{ queued: number; already_synced: number }>("/api/integrations/google/export", {
      method: "POST",
      body: JSON.stringify({ entry_ids }),
    }),
  getGoogleJobs: () => request<BackgroundJob[]>("/api/integrations/google/jobs"),
  getUpcomingReminders: (minutes = 15) =>
    request<UpcomingReminder[]>(`/api/reminders/upcoming?minutes=${minutes}`),
  exportAccount: () => request<Record<string, unknown>>("/api/account/export"),
  deleteAccount: (password: string) =>
    request<void>("/api/account/delete", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
};
