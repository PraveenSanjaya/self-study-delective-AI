import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  CheckCircle2,
  Clock,
  Download,
  Flame,
  Target,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import { formatMinutesShort, todayIsoLocal } from "../core/timer/transitions";
import type { DailyAnalytics, WeeklyAnalytics } from "../types/api";

interface AnalyticsViewProps {
  refreshKey: number;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function segmentColor(kind: string): string {
  switch (kind) {
    case "study":
      return "var(--study)";
    case "break":
      return "var(--break)";
    case "away":
      return "var(--away)";
    case "manual_pause":
      return "var(--pause)";
    default:
      return "var(--danger)";
  }
}

export function AnalyticsView({ refreshKey }: AnalyticsViewProps) {
  const [selectedDate, setSelectedDate] = useState(todayIsoLocal);
  const [daily, setDaily] = useState<DailyAnalytics | null>(null);
  const [weekly, setWeekly] = useState<WeeklyAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [d, w] = await Promise.all([
        api.getDailyAnalytics(selectedDate),
        api.getWeeklyAnalytics(),
      ]);
      setDaily(d);
      setWeekly(w);
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [selectedDate]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const maxMinutes = Math.max(
    60,
    ...(weekly?.days.map((d) => Math.max(Math.round(d.study_seconds / 60), d.target_minutes)) ?? [
      60,
    ])
  );

  const totalSubjectSec =
    weekly?.subjects.reduce((acc, item) => acc + item.seconds, 0) ?? 0;

  const weekStart = weekly?.week_start ?? selectedDate;
  const exportEnd = selectedDate >= weekStart ? selectedDate : weekStart;

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Study Analytics</h1>
          <p className="page-subtitle">
            Track daily targets, camera vs. manual focus split, subject distribution, and streaks.
          </p>
        </div>
        <div className="row">
          <input
            type="date"
            className="input"
            style={{ width: "auto" }}
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
          />
          <a
            className="btn btn-sm"
            href={api.exportSummaryUrl(weekStart, exportEnd)}
            download
          >
            <Download size={14} /> Summary CSV
          </a>
          <a
            className="btn btn-sm"
            href={api.exportIntervalsUrl(weekStart, exportEnd)}
            download
          >
            <Download size={14} /> Intervals CSV
          </a>
        </div>
      </div>

      {error && (
        <div className="alert error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading && !daily ? (
        <div className="card empty-state">Loading study analytics...</div>
      ) : (
        <>
          {/* KPI Strip */}
          <div className="grid-4">
            <div className="kpi-card">
              <div className="kpi-label">
                <span>Selected Day Study</span>
                <Clock size={15} style={{ color: "var(--study)" }} />
              </div>
              <div className="kpi-value mono">
                {formatMinutesShort(daily?.study_seconds ?? 0)}
              </div>
              <div className="kpi-foot">
                Camera {formatMinutesShort(daily?.camera_study_seconds ?? 0)} · Manual{" "}
                {formatMinutesShort(daily?.manual_study_seconds ?? 0)}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Daily Target</span>
                <Target size={15} style={{ color: "var(--primary)" }} />
              </div>
              <div className="kpi-value mono">
                {daily?.completion_percent != null
                  ? `${Math.round(daily.completion_percent)}%`
                  : "—"}
              </div>
              <div className="kpi-foot">
                Goal: {daily?.target_minutes ?? 0}m · Breaks{" "}
                {formatMinutesShort(daily?.break_seconds ?? 0)}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Current Streak</span>
                <Flame size={15} style={{ color: "var(--away)" }} />
              </div>
              <div className="kpi-value mono">
                {daily?.streak_days ?? weekly?.streak_days ?? 0}d
              </div>
              <div className="kpi-foot">
                {weekly?.days_met_target ?? 0} of 7 days met target this week
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Planned Blocks</span>
                <CheckCircle2 size={15} style={{ color: "var(--break)" }} />
              </div>
              <div className="kpi-value mono">
                {daily?.completed_blocks ?? 0}/{daily?.planned_blocks ?? 0}
              </div>
              <div className="kpi-foot">
                Weekly total: {formatMinutesShort(weekly?.total_study_seconds ?? 0)}
              </div>
            </div>
          </div>

          <div className="grid-2">
            {/* Weekly Bar Chart */}
            <div className="card">
              <div className="row-between" style={{ marginBottom: 8 }}>
                <div className="card-title" style={{ margin: 0 }}>
                  <BarChart3 size={16} /> Weekly Study vs. Target
                </div>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  Week of {weekly?.week_start}
                </span>
              </div>

              <div className="chart-bars">
                {(weekly?.days ?? []).map((d, idx) => {
                  const mins = Math.round(d.study_seconds / 60);
                  const barPct = Math.min(100, Math.round((mins / maxMinutes) * 100));
                  const targetPct = Math.min(
                    100,
                    Math.round((d.target_minutes / maxMinutes) * 100)
                  );
                  const met = d.target_minutes > 0 && mins >= d.target_minutes;
                  return (
                    <div
                      className="chart-col"
                      key={d.date}
                      title={`${d.date}: ${mins}m studied / ${d.target_minutes}m target`}
                    >
                      <div className="chart-mins mono">{mins}m</div>
                      <div className="chart-bar-wrap">
                        {d.target_minutes > 0 && (
                          <div
                            className="chart-target-line"
                            style={{ bottom: `${targetPct}%` }}
                          />
                        )}
                        <div
                          className="chart-bar-fill"
                          style={{
                            height: `${barPct}%`,
                            background: met ? "var(--study)" : "var(--primary)",
                          }}
                        />
                      </div>
                      <div
                        className="chart-day"
                        style={{
                          color: d.date === selectedDate ? "var(--primary)" : undefined,
                        }}
                      >
                        {WEEKDAYS[idx] ?? d.date.slice(5)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Subject Breakdown */}
            <div className="card">
              <div className="card-title">Weekly Subject Breakdown</div>
              {!weekly?.subjects || weekly.subjects.length === 0 ? (
                <div className="empty-state">
                  No tracked study intervals this week yet. Complete a session in Focus Studio to
                  see subject distribution.
                </div>
              ) : (
                <div className="stack" style={{ gap: 12 }}>
                  {weekly.subjects.map((sub) => {
                    const share =
                      totalSubjectSec > 0 ? Math.round((sub.seconds / totalSubjectSec) * 100) : 0;
                    return (
                      <div key={sub.subject_id ?? "none"}>
                        <div className="row-between" style={{ fontSize: 13.5, marginBottom: 5 }}>
                          <div className="row" style={{ gap: 8 }}>
                            <span className="color-swatch" style={{ background: sub.color }} />
                            <span style={{ fontWeight: 600 }}>{sub.name}</span>
                          </div>
                          <span className="mono" style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                            {formatMinutesShort(sub.seconds)} ({share}%)
                          </span>
                        </div>
                        <div className="meter-track">
                          <div
                            className="meter-fill"
                            style={{ width: `${share}%`, background: sub.color }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Daily Interval Timeline & Planned vs Actual */}
          <div className="card">
            <div className="card-title">Daily Activity Timeline ({daily?.date})</div>
            {!daily?.timeline || daily.timeline.length === 0 ? (
              <div className="empty-state" style={{ padding: 16 }}>
                No intervals recorded on {daily?.date}.
              </div>
            ) : (
              <div className="stack" style={{ gap: 12 }}>
                <div className="timeline-bar">
                  {daily.timeline.map((seg, i) => {
                    const dur = Math.max(
                      1,
                      new Date(seg.end_at).getTime() - new Date(seg.start_at).getTime()
                    );
                    return (
                      <div
                        key={i}
                        className="timeline-seg"
                        style={{
                          flexGrow: dur,
                          background: segmentColor(seg.kind),
                        }}
                        title={`${seg.kind} (${seg.source}): ${new Date(seg.start_at).toLocaleTimeString()} - ${new Date(seg.end_at).toLocaleTimeString()}`}
                      />
                    );
                  })}
                </div>
                <div className="row" style={{ fontSize: 12, color: "var(--text-muted)", gap: 16 }}>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="color-swatch" style={{ background: "var(--study)" }} /> Study
                  </span>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="color-swatch" style={{ background: "var(--break)" }} /> Break
                  </span>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="color-swatch" style={{ background: "var(--away)" }} /> Away
                  </span>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="color-swatch" style={{ background: "var(--pause)" }} /> Paused
                  </span>
                </div>
              </div>
            )}

            {daily?.planned && daily.planned.length > 0 && (
              <div className="stack" style={{ marginTop: 18, gap: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-muted)" }}>
                  Planned vs. Actual Blocks
                </div>
                {daily.planned.map((item) => (
                  <div className="list-item" key={item.id}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                        {item.title || (item.kind === "study" ? "Study block" : "Break")}
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {new Date(item.start_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}{" "}
                        –{" "}
                        {new Date(item.end_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </div>
                    </div>
                    <div className="row">
                      {item.actual_study_seconds != null && (
                        <span className="mono" style={{ fontSize: 12.5 }}>
                          Actual: {formatMinutesShort(item.actual_study_seconds)}
                        </span>
                      )}
                      <span className={`badge ${item.completed ? "study" : "neutral"}`}>
                        {item.kind === "break"
                          ? "Break"
                          : item.completed
                            ? "Completed"
                            : "Pending"}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
