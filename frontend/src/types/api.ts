export type UserRole = "staff" | "manager";

export interface User {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  csrf_token: string;
}

export interface ManagerMember {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  is_active: boolean;
  total_sessions: number;
  total_study_seconds: number;
  active_state: string | null;
  created_at: string;
}

export interface ManagerOverview {
  summary: {
    total_members: number;
    managers_count: number;
    staff_count: number;
    active_sessions_now: number;
    total_study_seconds: number;
  };
  members: ManagerMember[];
}

export interface Preferences {
  timezone: string;
  daily_target_minutes: number;
  block_minutes: number;
  short_break_minutes: number;
  long_break_minutes: number | null;
  long_break_every: number | null;
  availability_start: string;
  availability_end: string;
  tracking_mode: "face" | "body" | "combined";
  presence_confirm_ms: number;
  absence_confirm_ms: number;
  theme: "system" | "light" | "dark";
  reminders_enabled: boolean;
  expression_panel_enabled: boolean;
  onboarding_completed: boolean;
}

export interface Subject {
  id: string;
  name: string;
  color: string;
  archived: boolean;
}

export interface DailyTarget {
  local_date: string;
  target_minutes: number;
}

export interface Calibration {
  device_label: string;
  mirrored: boolean;
  face_min_confidence: number;
  body_min_confidence: number;
  pitch_min_deg: number;
  pitch_max_deg: number;
  face_area_min: number;
  calibrated_at?: string | null;
}

export interface ScheduleEntry {
  id: string;
  kind: "study" | "break";
  title: string;
  notes: string;
  subject_id: string | null;
  start_at: string;
  end_at: string;
  series_id: string | null;
}

export interface PlanBlock {
  kind: "study" | "break";
  start_at: string;
  end_at: string;
  minutes: number;
  local_start: string;
  local_end: string;
}

export interface PlanOption {
  kind?: string;
  label?: string;
  description?: string;
  [key: string]: unknown;
}

export interface PlanPreview {
  blocks: PlanBlock[];
  study_minutes: number;
  break_minutes: number;
  total_minutes: number;
  finish_at: string | null;
  finish_local: string | null;
  window_end: string;
  fits: boolean;
  shortfall_minutes: number;
  options: PlanOption[];
}

export type SessionState =
  | "READY"
  | "STUDYING"
  | "AWAY"
  | "BREAK"
  | "MANUAL_PAUSE"
  | "CAMERA_UNAVAILABLE"
  | "COMPLETED";

export interface SessionIntervalItem {
  kind: string;
  source: string;
  start_at: string;
  end_at: string;
}

export interface SessionSnapshot {
  id: string;
  mode: "camera" | "manual";
  subject_id: string | null;
  schedule_entry_id: string | null;
  notes: string;
  started_at: string;
  ended_at: string | null;
  state: SessionState;
  state_since: string;
  last_event_at: string;
  last_seq: number;
  lease: {
    device_id: string | null;
    expires_at: string | null;
  };
  totals_seconds: {
    study: number;
    manual_study: number;
    away: number;
    break: number;
    manual_pause: number;
    camera_unavailable: number;
  };
  intervals: SessionIntervalItem[];
  open_interval: {
    kind: string;
    start_at: string;
    known_until: string;
  } | null;
}

export interface SessionListResponse {
  items: SessionSnapshot[];
  total: number;
  limit: number;
  offset: number;
}

export interface SubjectBreakdownItem {
  subject_id: string | null;
  name: string;
  color: string;
  seconds: number;
}

export interface PlannedActualItem {
  id: string;
  kind: "study" | "break";
  title: string;
  start_at: string;
  end_at: string;
  completed: boolean;
  actual_study_seconds: number | null;
}

export interface DailyAnalytics {
  date: string;
  timezone: string;
  day_length_hours: number;
  target_minutes: number;
  camera_study_seconds: number;
  manual_study_seconds: number;
  study_seconds: number;
  away_seconds: number;
  break_seconds: number;
  planned_break_seconds: number;
  manual_pause_seconds: number;
  camera_unavailable_seconds: number;
  planned_study_seconds: number;
  planned_blocks: number;
  completed_blocks: number;
  completion_ratio: number | null;
  completion_percent: number | null;
  completion_capped_percent?: number | null;
  completion_met?: boolean;
  streak_days?: number;
  subjects?: SubjectBreakdownItem[];
  timeline?: Array<{
    kind: string;
    source: string;
    subject_id: string | null;
    start_at: string;
    end_at: string;
  }>;
  planned?: PlannedActualItem[];
}

export interface WeeklyAnalytics {
  week_start: string;
  timezone: string;
  days: DailyAnalytics[];
  total_study_seconds: number;
  total_target_seconds: number;
  total_break_seconds: number;
  total_away_seconds: number;
  days_met_target: number;
  average_study_seconds: number;
  completion_ratio: number | null;
  completion_percent: number | null;
  subjects: SubjectBreakdownItem[];
  streak_days: number;
}

export interface GoogleStatus {
  configured: boolean;
  connected: boolean;
  provider?: string | null;
  status: string;
  calendar_id: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  mappings: Record<string, number>;
  exported_entry_ids: string[];
}

export interface BackgroundJob {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

export interface UpcomingReminder {
  id: string;
  title: string;
  start_at: string;
}
