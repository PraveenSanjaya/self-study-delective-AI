import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  Calendar as CalendarIcon,
  CalendarPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import {
  computeAutoTargetMinutes,
  dateToIsoLocal,
  todayIsoLocal,
} from "../core/timer/transitions";
import type { PlanPreview, Preferences, ScheduleEntry, Subject } from "../types/api";

interface PlannerViewProps {
  subjects: Subject[];
  preferences: Preferences;
  googleConnected?: boolean;
  onSubjectsChanged: () => void;
  onScheduleChanged: () => void;
  onExecuteInStudio?: (entry: ScheduleEntry) => void;
}

const PRESET_COLORS = ["#4f46e5", "#0d9488", "#d97706", "#e11d48", "#2563eb", "#7c3aed", "#059669"];
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function currentLiveHHMM(roundUpMinutes = 1): string {
  const now = new Date();
  const totalMins = now.getHours() * 60 + now.getMinutes() + roundUpMinutes;
  const clamped = Math.min(23 * 60 + 50, totalMins);
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function defaultWindowForDate(dateIso: string, prefStart: string, prefEnd: string): { start: string; end: string } {
  if (dateIso !== todayIsoLocal()) {
    return { start: prefStart, end: prefEnd };
  }
  const liveStart = currentLiveHHMM(2);
  // If current live time is later than prefStart and before prefEnd, align Preview Plan to Live Study Time
  if (liveStart > prefStart && liveStart < prefEnd) {
    return { start: liveStart, end: prefEnd };
  }
  if (liveStart >= prefEnd) {
    const [lh, lm] = liveStart.split(":").map(Number);
    const endMins = Math.min(23 * 60 + 59, lh * 60 + lm + 120);
    const endStr = `${String(Math.floor(endMins / 60)).padStart(2, "0")}:${String(endMins % 60).padStart(2, "0")}`;
    return { start: liveStart, end: endStr };
  }
  return { start: prefStart, end: prefEnd };
}

function defaultUpcomingTimes(): { start: string; end: string } {
  const now = new Date();
  const nextHour = Math.min(22, now.getHours() + 1);
  const endHour = Math.min(23, nextHour + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { start: `${pad(nextHour)}:00`, end: `${pad(endHour)}:00` };
}

export function PlannerView({
  subjects,
  preferences,
  googleConnected = false,
  onSubjectsChanged,
  onScheduleChanged,
  onExecuteInStudio,
}: PlannerViewProps) {
  const [syncingGoogle, setSyncingGoogle] = useState(false);
  const todayIso = todayIsoLocal();
  const [selectedDate, setSelectedDate] = useState(todayIso);
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [monthScheduledDates, setMonthScheduledDates] = useState<Set<string>>(new Set());
  const [entries, setEntries] = useState<ScheduleEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Plan generator form — aligned with current Live Study Time for today, auto-calculates target minutes
  const initialWindow = useMemo(
    () => defaultWindowForDate(todayIso, preferences.availability_start, preferences.availability_end),
    [todayIso, preferences.availability_start, preferences.availability_end]
  );
  const [planBlock, setPlanBlock] = useState(preferences.block_minutes);
  const [planShortBreak, setPlanShortBreak] = useState(preferences.short_break_minutes);
  const [planStart, setPlanStart] = useState(initialWindow.start);
  const [planEnd, setPlanEnd] = useState(initialWindow.end);

  const initialCalc = useMemo(
    () =>
      computeAutoTargetMinutes(
        initialWindow.start,
        initialWindow.end,
        preferences.block_minutes,
        preferences.short_break_minutes,
        preferences.long_break_minutes,
        preferences.long_break_every
      ),
    [
      initialWindow.start,
      initialWindow.end,
      preferences.block_minutes,
      preferences.short_break_minutes,
      preferences.long_break_minutes,
      preferences.long_break_every,
    ]
  );

  const [planTarget, setPlanTarget] = useState(initialCalc.targetMinutes);
  const [planSubjectId, setPlanSubjectId] = useState("");
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [busyPlan, setBusyPlan] = useState(false);

  // Automatically recalculate Target Minutes whenever Window Start/End or Block/Break changes
  const autoCalc = useMemo(
    () =>
      computeAutoTargetMinutes(
        planStart,
        planEnd,
        planBlock,
        planShortBreak,
        preferences.long_break_minutes,
        preferences.long_break_every
      ),
    [
      planStart,
      planEnd,
      planBlock,
      planShortBreak,
      preferences.long_break_minutes,
      preferences.long_break_every,
    ]
  );

  useEffect(() => {
    setPlanTarget(autoCalc.targetMinutes);
    setPreview(null);
  }, [autoCalc.targetMinutes]);

  // Quick manual block form
  const defaultTimes = useMemo(() => defaultUpcomingTimes(), []);
  const [blockTitle, setBlockTitle] = useState("");
  const [blockKind, setBlockKind] = useState<"study" | "break">("study");
  const [blockSubject, setBlockSubject] = useState("");
  const [blockStartTime, setBlockStartTime] = useState(defaultTimes.start);
  const [blockEndTime, setBlockEndTime] = useState(defaultTimes.end);

  // Subject form
  const [newSubName, setNewSubName] = useState("");
  const [newSubColor, setNewSubColor] = useState(PRESET_COLORS[0]);

  function handleSelectDate(iso: string) {
    if (!iso) return;
    const today = todayIsoLocal();
    if (iso < today) {
      setError("Past dates cannot be selected. Choose today or a future date.");
      return;
    }
    setError(null);
    setSelectedDate(iso);
    setPreview(null);
    const win = defaultWindowForDate(iso, preferences.availability_start, preferences.availability_end);
    setPlanStart(win.start);
    setPlanEnd(win.end);
    const [y, m] = iso.split("-").map(Number);
    if (y && m) {
      setCalMonth(new Date(y, m - 1, 1));
    }
  }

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

  const loadMonthDots = useCallback(async () => {
    try {
      const year = calMonth.getFullYear();
      const month = calMonth.getMonth();
      const first = new Date(year, month, 1, 0, 0, 0).toISOString();
      const last = new Date(year, month + 1, 0, 23, 59, 59).toISOString();
      const rows = await api.listSchedule(first, last);
      const dates = new Set<string>();
      for (const r of rows) {
        dates.add(dateToIsoLocal(new Date(r.start_at)));
      }
      setMonthScheduledDates(dates);
    } catch {
      // Non-blocking indicator
    }
  }, [calMonth]);

  useEffect(() => {
    loadSchedule();
  }, [loadSchedule]);

  useEffect(() => {
    loadMonthDots();
  }, [loadMonthDots]);

  const calendarCells = useMemo(() => {
    const year = calMonth.getFullYear();
    const month = calMonth.getMonth();
    const firstDay = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    // Convert JS Sunday=0..Saturday=6 into Monday=0..Sunday=6
    const startOffset = (firstDay.getDay() + 6) % 7;
    const cells: Array<{ iso: string | null; dayNum: number | null }> = [];
    for (let i = 0; i < startOffset; i++) {
      cells.push({ iso: null, dayNum: null });
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day);
      cells.push({ iso: dateToIsoLocal(d), dayNum: day });
    }
    return cells;
  }, [calMonth]);

  const currentMonthStart = useMemo(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  }, []);

  const canGoPrevMonth =
    calMonth.getFullYear() > currentMonthStart.getFullYear() ||
    (calMonth.getFullYear() === currentMonthStart.getFullYear() &&
      calMonth.getMonth() > currentMonthStart.getMonth());

  async function handlePreviewPlan(e: FormEvent) {
    e.preventDefault();
    if (selectedDate < todayIsoLocal()) {
      setError("Please select today or a future date.");
      return;
    }
    if (autoCalc.windowMinutes <= 0 || planTarget <= 0) {
      setError("Window End must be later than Window Start.");
      return;
    }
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
    if (selectedDate < todayIsoLocal()) {
      setError("Please select today or a future date.");
      return;
    }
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
      setNotice(
        `Committed ${created.length} blocks to your schedule for ${selectedDate}. They are now ready to run in Focus Studio.`
      );
      setPreview(null);
      await Promise.all([loadSchedule(), loadMonthDots()]);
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
    if (selectedDate < todayIsoLocal()) {
      setError("Past dates cannot be scheduled. Pick today or a future date.");
      return;
    }
    try {
      const startDate = new Date(`${selectedDate}T${blockStartTime}:00`);
      const endDate = new Date(`${selectedDate}T${blockEndTime}:00`);
      if (endDate <= startDate) {
        setError("End time must be after start time.");
        return;
      }
      await api.createSchedule({
        kind: blockKind,
        title: blockTitle.trim() || (blockKind === "study" ? "Study block" : "Break"),
        subject_id: blockKind === "study" && blockSubject ? blockSubject : null,
        start_at: startDate.toISOString(),
        end_at: endDate.toISOString(),
      });
      setBlockTitle("");
      setNotice("Schedule block added and queued for Focus Studio.");
      await Promise.all([loadSchedule(), loadMonthDots()]);
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleDeleteEntry(id: string) {
    setError(null);
    try {
      await api.deleteSchedule(id);
      await Promise.all([loadSchedule(), loadMonthDots()]);
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleClearDay() {
    if (entries.length === 0) return;
    setError(null);
    setNotice(null);
    try {
      await Promise.all(entries.map((entry) => api.deleteSchedule(entry.id)));
      setNotice(`Cleared ${entries.length} scheduled block(s) for ${selectedDate}.`);
      await Promise.all([loadSchedule(), loadMonthDots()]);
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }

  async function handleSyncGoogleNow() {
    setSyncingGoogle(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.importGoogleEvents(14);
      setNotice(
        `Google Calendar synced: ${res.imported} imported, ${res.updated} updated, ${res.deleted} removed.`
      );
      await Promise.all([loadSchedule(), loadMonthDots()]);
      onScheduleChanged();
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    } finally {
      setSyncingGoogle(false);
    }
  }

  async function handleAddSubject(e: FormEvent) {
    e.preventDefault();
    if (!newSubName.trim()) return;
    setError(null);
    try {
      await api.createSubject({ name: newSubName.trim(), color: newSubColor });
      setNewSubName("");
      setNotice("Subject added.");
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
  const monthTitle = calMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Study Planner &amp; Subjects</h1>
          <p className="page-subtitle">
            Pick today or any future date on the calendar, auto-generate study plans from your
            available window, and queue sessions for Focus Studio.
          </p>
        </div>
        <div className="row">
          {googleConnected && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={syncingGoogle}
              onClick={handleSyncGoogleNow}
            >
              <RefreshCw size={14} /> {syncingGoogle ? "Syncing..." : "Sync Google Calendar"}
            </button>
          )}
          <label
            htmlFor="planner-date-input"
            style={{ fontSize: 13, fontWeight: 600, color: "var(--text-muted)" }}
          >
            Schedule Date:
          </label>
          <input
            id="planner-date-input"
            type="date"
            min={todayIso}
            className="input"
            style={{ width: "auto" }}
            value={selectedDate}
            onChange={(e) => handleSelectDate(e.target.value)}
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

      {/* Interactive Daily Schedule Calendar (Today & Future Dates Only) */}
      <div className="card calendar-card">
        <div className="calendar-header">
          <div className="row" style={{ gap: 8 }}>
            <CalendarIcon size={16} style={{ color: "var(--primary)" }} />
            <span className="calendar-month-label">{monthTitle}</span>
            <span className="badge neutral">Today &amp; future dates only</span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => handleSelectDate(todayIsoLocal())}
            >
              Today
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canGoPrevMonth}
              onClick={() =>
                setCalMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1))
              }
              title="Previous month"
            >
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                setCalMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1))
              }
              title="Next month"
            >
              <ChevronRight size={15} />
            </button>
          </div>
        </div>

        <div className="calendar-weekdays">
          {WEEKDAY_LABELS.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>

        <div className="calendar-grid">
          {calendarCells.map((cell, idx) => {
            if (!cell.iso || cell.dayNum === null) {
              return <div key={`empty-${idx}`} className="calendar-day outside" />;
            }
            const isPast = cell.iso < todayIso;
            const isToday = cell.iso === todayIso;
            const isSelected = cell.iso === selectedDate;
            const hasEntries = monthScheduledDates.has(cell.iso);
            return (
              <button
                key={cell.iso}
                type="button"
                disabled={isPast}
                className={`calendar-day ${isPast ? "past" : ""} ${isToday ? "today" : ""} ${
                  isSelected ? "selected" : ""
                }`}
                onClick={() => handleSelectDate(cell.iso!)}
                title={
                  isPast
                    ? "Past date unavailable"
                    : hasEntries
                      ? `${cell.iso} (has scheduled blocks)`
                      : cell.iso
                }
              >
                <span>{cell.dayNum}</span>
                {hasEntries && !isPast && <span className="calendar-dot" />}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid-2">
        {/* Smart Plan Generator */}
        <div className="card">
          <div className="card-title">
            <Sparkles size={16} /> Smart Study Plan Generator
          </div>
          <form className="stack" onSubmit={handlePreviewPlan}>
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

            <div className="grid-3">
              <div className="field">
                <label>Target (min · Auto)</label>
                <input
                  className="input"
                  type="number"
                  min={5}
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

            <div
              className={`alert ${autoCalc.windowMinutes > 0 ? "info" : "warn"}`}
              style={{ padding: "8px 12px", fontSize: 12.5 }}
            >
              <span>
                {autoCalc.windowMinutes > 0
                  ? `Auto-calculated for ${planStart}–${planEnd} (${autoCalc.windowMinutes}m window): ${autoCalc.targetMinutes}m study + ${autoCalc.breakMinutes}m breaks.`
                  : "Window End must be after Window Start to calculate target minutes."}
              </span>
            </div>

            <div className="row">
              <button
                className="btn btn-primary"
                type="submit"
                disabled={busyPlan || autoCalc.windowMinutes <= 0}
              >
                <Sparkles size={15} /> Preview Plan
              </button>
              {selectedDate === todayIso && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const win = defaultWindowForDate(
                      todayIso,
                      preferences.availability_start,
                      preferences.availability_end
                    );
                    setPlanStart(win.start);
                    setPlanEnd(win.end);
                    setPreview(null);
                  }}
                  title="Align Window Start to the current live clock"
                >
                  Align to Live Time ({currentLiveHHMM(2)})
                </button>
              )}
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

        {/* Add Custom Schedule Block + Manually Add Subject */}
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
              <BookOpen size={16} /> Manually add your subject name
            </div>
            <form className="row" onSubmit={handleAddSubject} style={{ marginBottom: 12 }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 150 }}
                placeholder="Type subject name (e.g. Linear Algebra)"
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
          <div className="row" style={{ gap: 10 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {entries.length} block{entries.length === 1 ? "" : "s"}
            </span>
            {entries.length > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleClearDay}
                title="Remove all blocks on this date"
              >
                <Trash2 size={13} style={{ color: "var(--danger)" }} /> Clear Day
              </button>
            )}
          </div>
        </div>

        {entries.length === 0 ? (
          <div className="empty-state">
            No blocks scheduled for {selectedDate}. Use the Smart Study Plan Generator or Add
            Custom Block above.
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
                  <div className="row" style={{ gap: 6 }}>
                    {entry.kind === "study" && onExecuteInStudio && (
                      <button
                        className="btn btn-sm btn-study"
                        onClick={() => onExecuteInStudio(entry)}
                        title="Run this scheduled session in Focus Studio"
                      >
                        <Play size={13} /> Run in Studio
                      </button>
                    )}
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => handleDeleteEntry(entry.id)}
                      title="Delete entry"
                    >
                      <Trash2 size={15} style={{ color: "var(--danger)" }} />
                    </button>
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
