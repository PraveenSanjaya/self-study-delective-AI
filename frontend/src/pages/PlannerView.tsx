import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  CalendarPlus,
  CheckCircle2,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import { todayIsoLocal } from "../core/timer/transitions";
import type { PlanPreview, Preferences, ScheduleEntry, Subject } from "../types/api";

interface PlannerViewProps {
  subjects: Subject[];
  preferences: Preferences;
  onSubjectsChanged: () => void;
  onScheduleChanged: () => void;
}

const PRESET_COLORS = ["#4f46e5", "#0d9488", "#d97706", "#e11d48", "#2563eb", "#7c3aed", "#059669"];

export function PlannerView({
  subjects,
  preferences,
  onSubjectsChanged,
  onScheduleChanged,
}: PlannerViewProps) {
  const [selectedDate, setSelectedDate] = useState(todayIsoLocal);
  const [entries, setEntries] = useState<ScheduleEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Plan generator form
  const [planTarget, setPlanTarget] = useState(preferences.daily_target_minutes);
  const [planBlock, setPlanBlock] = useState(preferences.block_minutes);
  const [planShortBreak, setPlanShortBreak] = useState(preferences.short_break_minutes);
  const [planStart, setPlanStart] = useState(preferences.availability_start);
  const [planEnd, setPlanEnd] = useState(preferences.availability_end);
  const [planSubjectId, setPlanSubjectId] = useState("");
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [busyPlan, setBusyPlan] = useState(false);

  // Quick manual block form
  const [blockTitle, setBlockTitle] = useState("");
  const [blockKind, setBlockKind] = useState<"study" | "break">("study");
  const [blockSubject, setBlockSubject] = useState("");
  const [blockStartTime, setBlockStartTime] = useState("10:00");
  const [blockEndTime, setBlockEndTime] = useState("11:00");

  // Subject form
  const [newSubName, setNewSubName] = useState("");
  const [newSubColor, setNewSubColor] = useState(PRESET_COLORS[0]);

  const loadSchedule = useCallback(async () => {
    try {
      const from = new Date(`${selectedDate}T00:00:00`).toISOString();
      const to = new Date(`${selectedDate}T23:59:59`).toISOString();
      const rows = await api.listSchedule(from, to);
      setEntries(rows);
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }, [selectedDate]);

  useEffect(() => {
    loadSchedule();
  }, [loadSchedule]);

  async function handlePreviewPlan(e: FormEvent) {
    e.preventDefault();
    setBusyPlan(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.previewPlan({
        date: selectedDate,
        target_minutes: Number(planTarget),
        block_minutes: Number(planBlock),
        short_break_minutes: Number(planShortBreak),
        start_time: planStart,
        window_end: planEnd,
        subject_id: planSubjectId || null,
      });
      setPreview(res);
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusyPlan(false);
    }
  }

  async function handleCommitPlan() {
    setBusyPlan(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api.commitPlan({
        date: selectedDate,
        target_minutes: Number(planTarget),
        block_minutes: Number(planBlock),
        short_break_minutes: Number(planShortBreak),
        start_time: planStart,
        window_end: planEnd,
        subject_id: planSubjectId || null,
      });
      setNotice(`Committed ${created.length} blocks to your schedule for ${selectedDate}.`);
      setPreview(null);
      await loadSchedule();
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setBusyPlan(false);
    }
  }

  async function handleAddEntry(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const startIso = new Date(`${selectedDate}T${blockStartTime}:00`).toISOString();
      const endIso = new Date(`${selectedDate}T${blockEndTime}:00`).toISOString();
      await api.createSchedule({
        kind: blockKind,
        title: blockTitle.trim() || (blockKind === "study" ? "Study block" : "Break"),
        subject_id: blockKind === "study" && blockSubject ? blockSubject : null,
        start_at: startIso,
        end_at: endIso,
      });
      setBlockTitle("");
      setNotice("Schedule block added.");
      await loadSchedule();
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleDeleteEntry(id: string) {
    setError(null);
    try {
      await api.deleteSchedule(id);
      await loadSchedule();
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleAddSubject(e: FormEvent) {
    e.preventDefault();
    if (!newSubName.trim()) return;
    setError(null);
    try {
      await api.createSubject({ name: newSubName.trim(), color: newSubColor });
      setNewSubName("");
      setNotice("Subject created.");
      onSubjectsChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleDeleteSubject(id: string) {
    setError(null);
    try {
      await api.deleteSubject(id);
      onSubjectsChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  const subjectMap = new Map(subjects.map((s) => [s.id, s]));

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Study Planner &amp; Subjects</h1>
          <p className="page-subtitle">
            Generate optimized Pomodoro study blocks, manage your daily schedule, and organize
            subjects.
          </p>
        </div>
        <div className="row">
          <label style={{ fontSize: 13, fontWeight: 600, color: "var(--text-muted)" }}>
            Schedule Date:
          </label>
          <input
            type="date"
            className="input"
            style={{ width: "auto" }}
            value={selectedDate}
            onChange={(e) => {
              setSelectedDate(e.target.value);
              setPreview(null);
            }}
          />
        </div>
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

      <div className="grid-2">
        {/* Smart Plan Generator */}
        <div className="card">
          <div className="card-title">
            <Sparkles size={16} /> Smart Study Plan Generator
          </div>
          <form className="stack" onSubmit={handlePreviewPlan}>
            <div className="grid-3">
              <div className="field">
                <label>Target (min)</label>
                <input
                  className="input"
                  type="number"
                  min={10}
                  max={1440}
                  value={planTarget}
                  onChange={(e) => setPlanTarget(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>Block (min)</label>
                <input
                  className="input"
                  type="number"
                  min={5}
                  max={480}
                  value={planBlock}
                  onChange={(e) => setPlanBlock(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>Short Break (min)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={120}
                  value={planShortBreak}
                  onChange={(e) => setPlanShortBreak(Number(e.target.value))}
                />
              </div>
            </div>

            <div className="grid-3">
              <div className="field">
                <label>Window Start</label>
                <input
                  className="input"
                  type="time"
                  value={planStart}
                  onChange={(e) => setPlanStart(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Window End</label>
                <input
                  className="input"
                  type="time"
                  value={planEnd}
                  onChange={(e) => setPlanEnd(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Subject</label>
                <select
                  className="select"
                  value={planSubjectId}
                  onChange={(e) => setPlanSubjectId(e.target.value)}
                >
                  <option value="">Any / General</option>
                  {subjects.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="row">
              <button className="btn btn-primary" type="submit" disabled={busyPlan}>
                <Sparkles size={15} /> Preview Plan
              </button>
              {preview && preview.fits && (
                <button
                  type="button"
                  className="btn btn-study"
                  onClick={handleCommitPlan}
                  disabled={busyPlan}
                >
                  <CheckCircle2 size={15} /> Commit {preview.blocks.length} Blocks
                </button>
              )}
            </div>
          </form>

          {preview && (
            <div className="stack" style={{ marginTop: 16 }}>
              <div className={`alert ${preview.fits ? "info" : "warn"}`}>
                <span>
                  {preview.fits
                    ? `Fits cleanly! ${preview.study_minutes}m study + ${preview.break_minutes}m break · Finishes at ${preview.finish_local}`
                    : `Shortfall of ${preview.shortfall_minutes}m inside the availability window. Widen the window or reduce the target.`}
                </span>
              </div>
              <div className="stack" style={{ gap: 6, maxHeight: 220, overflowY: "auto" }}>
                {preview.blocks.map((b, idx) => (
                  <div className="list-item" key={idx} style={{ padding: "8px 12px" }}>
                    <span className={`badge ${b.kind === "study" ? "study" : "break"}`}>
                      {b.kind === "study" ? "Study" : "Break"}
                    </span>
                    <span className="mono" style={{ fontSize: 13 }}>
                      {b.local_start} – {b.local_end}
                    </span>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{b.minutes}m</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Add Custom Schedule Block + Subjects */}
        <div className="stack">
          <div className="card">
            <div className="card-title">
              <CalendarPlus size={16} /> Add Custom Block ({selectedDate})
            </div>
            <form className="stack" onSubmit={handleAddEntry}>
              <div className="grid-2">
                <div className="field">
                  <label>Title</label>
                  <input
                    className="input"
                    placeholder="e.g. Algorithms Ch. 4"
                    value={blockTitle}
                    onChange={(e) => setBlockTitle(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Type</label>
                  <select
                    className="select"
                    value={blockKind}
                    onChange={(e) => setBlockKind(e.target.value as "study" | "break")}
                  >
                    <option value="study">Study Block</option>
                    <option value="break">Break</option>
                  </select>
                </div>
              </div>
              <div className="grid-3">
                <div className="field">
                  <label>Start</label>
                  <input
                    className="input"
                    type="time"
                    value={blockStartTime}
                    onChange={(e) => setBlockStartTime(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>End</label>
                  <input
                    className="input"
                    type="time"
                    value={blockEndTime}
                    onChange={(e) => setBlockEndTime(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Subject</label>
                  <select
                    className="select"
                    disabled={blockKind === "break"}
                    value={blockSubject}
                    onChange={(e) => setBlockSubject(e.target.value)}
                  >
                    <option value="">None</option>
                    {subjects.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <button className="btn btn-primary" type="submit">
                <Plus size={15} /> Add to Schedule
              </button>
            </form>
          </div>

          <div className="card">
            <div className="card-title">
              <BookOpen size={16} /> Subjects ({subjects.length})
            </div>
            <form className="row" onSubmit={handleAddSubject} style={{ marginBottom: 12 }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 150 }}
                placeholder="New subject (e.g. Linear Algebra)"
                value={newSubName}
                onChange={(e) => setNewSubName(e.target.value)}
              />
              <input
                type="color"
                value={newSubColor}
                onChange={(e) => setNewSubColor(e.target.value)}
                title="Pick subject color"
                style={{
                  width: 38,
                  height: 38,
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: 2,
                  background: "var(--surface)",
                  cursor: "pointer",
                }}
              />
              <button className="btn btn-primary" type="submit">
                <Plus size={15} /> Add
              </button>
            </form>

            {subjects.length === 0 ? (
              <div className="empty-state" style={{ padding: 14 }}>
                Add subjects to tag sessions and view per-subject analytics.
              </div>
            ) : (
              <div className="row" style={{ gap: 8 }}>
                {subjects.map((sub) => (
                  <span
                    key={sub.id}
                    className="badge neutral"
                    style={{ padding: "6px 10px", gap: 8 }}
                  >
                    <span className="color-swatch" style={{ background: sub.color }} />
                    <span>{sub.name}</span>
                    <button
                      type="button"
                      onClick={() => handleDeleteSubject(sub.id)}
                      style={{
                        border: "none",
                        background: "transparent",
                        color: "var(--text-muted)",
                        cursor: "pointer",
                        padding: 0,
                        display: "grid",
                      }}
                      title="Delete subject"
                    >
                      <Trash2 size={13} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Scheduled Blocks for Selected Date */}
      <div className="card">
        <div className="row-between" style={{ marginBottom: 12 }}>
          <div className="card-title" style={{ margin: 0 }}>
            Schedule for {selectedDate}
          </div>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {entries.length} block{entries.length === 1 ? "" : "s"}
          </span>
        </div>

        {entries.length === 0 ? (
          <div className="empty-state">
            No blocks scheduled for {selectedDate}. Use the Smart Plan Generator or Add Custom Block
            above.
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            {entries.map((entry) => {
              const sub = entry.subject_id ? subjectMap.get(entry.subject_id) : null;
              return (
                <div className="list-item" key={entry.id}>
                  <div className="row" style={{ gap: 12 }}>
                    <span className={`badge ${entry.kind === "study" ? "study" : "break"}`}>
                      {entry.kind === "study" ? "Study" : "Break"}
                    </span>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>
                        {entry.title || (entry.kind === "study" ? "Study block" : "Break")}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        <span className="mono">
                          {new Date(entry.start_at).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          {" – "}
                          {new Date(entry.end_at).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                        {sub && ` · ${sub.name}`}
                      </div>
                    </div>
                  </div>
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => handleDeleteEntry(entry.id)}
                    title="Delete entry"
                  >
                    <Trash2 size={15} style={{ color: "var(--danger)" }} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
