import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bell,
  BellOff,
  CalendarClock,
  CheckCircle2,
  Clock,
  Coffee,
  Eye,
  History,
  Pause,
  Play,
  RefreshCw,
  Save,
  Smile,
  Square,
  UserCheck,
  UserX,
  Volume2,
  Zap,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import { CameraControlPanel } from "../components/CameraControlPanel";
import {
  playBreakStartAlarm,
  playSessionCompleteAlarm,
  playStudyStartAlarm,
  unlockAlarmAudio,
} from "../core/audio/alarm";
import {
  CameraManager,
  type CameraStateSnapshot,
} from "../core/camera/cameraManager";
import {
  canTransition,
  dateToIsoLocal,
  formatDuration,
  formatMinutesShort,
  getOrCreateDeviceId,
  stateMeta,
  todayIsoLocal,
} from "../core/timer/transitions";
import {
  createInitialFreeCycleState,
  evaluateFreeCycleProgress,
  getBreakDurationSeconds,
  type FreeCycleState,
} from "../core/timer/studyCycle";
import {
  VisionProcessor,
  type VisionReading,
} from "../core/vision/mediapipeProcessor";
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
  upcomingEntries: ScheduleEntry[];
  preselectedEntry?: ScheduleEntry | null;
  onClearPreselected?: () => void;
  onDataChanged: () => void;
}

function formatScheduleDayLabel(isoTimestamp: string): string {
  const d = new Date(isoTimestamp);
  const entryIso = dateToIsoLocal(d);
  const today = todayIsoLocal();
  if (entryIso === today) return "Today";
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (entryIso === dateToIsoLocal(tomorrow)) return "Tomorrow";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function entryDurationSeconds(entry: ScheduleEntry): number {
  return Math.max(
    60,
    Math.floor((new Date(entry.end_at).getTime() - new Date(entry.start_at).getTime()) / 1000)
  );
}

const INITIAL_CAMERA_STATE: CameraStateSnapshot = {
  status: "Disconnected",
  permission: "unknown",
  devices: [],
  selectedDeviceId: "",
  activeDeviceId: "",
  activeDeviceLabel: "",
  stream: null,
  error: null,
  isMuted: false,
};

export function FocusStudio({
  subjects,
  preferences,
  calibration,
  upcomingEntries,
  preselectedEntry,
  onClearPreselected,
  onDataChanged,
}: FocusStudioProps) {
  const [deviceId] = useState(getOrCreateDeviceId);
  const [active, setActive] = useState<SessionSnapshot | null>(null);
  const [history, setHistory] = useState<SessionSnapshot[]>([]);
  const [subjectId, setSubjectId] = useState<string>("");
  const [scheduleEntryId, setScheduleEntryId] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [autoStartScheduled, setAutoStartScheduled] = useState(true);
  const [alarmEnabled, setAlarmEnabled] = useState(true);
  const [sessionsTab, setSessionsTab] = useState<"next" | "recent">("next");
  const autoStartedIdsRef = useRef<Set<string>>(new Set());

  // Timeline progression tracking (aligned with committed Preview Plan: Study -> Break -> Study)
  const [timelineIdx, setTimelineIdx] = useState(0);
  const [phaseBaselineStudySec, setPhaseBaselineStudySec] = useState(0);
  const [phaseBaselineBreakSec, setPhaseBaselineBreakSec] = useState(0);
  const [planFinished, setPlanFinished] = useState(false);
  const advancingRef = useRef(false);

  // Free-session preference cycle tracking (Study Block min -> Short Break min)
  const [autoBreakEnabled, setAutoBreakEnabled] = useState(true);
  const [freeCycle, setFreeCycle] = useState<FreeCycleState>(() =>
    createInitialFreeCycleState(preferences)
  );
  const freeCycleSessionIdRef = useRef<string | null>(null);

  // Managed Camera + MediaPipe Vision state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraManagerRef = useRef<CameraManager | null>(null);
  const visionProcessorRef = useRef<VisionProcessor | null>(null);
  const [cameraState, setCameraState] = useState<CameraStateSnapshot>(INITIAL_CAMERA_STATE);
  const [vision, setVision] = useState<VisionReading | null>(null);
  const [autoDetect, setAutoDetect] = useState(true);

  const presenceDebounceRef = useRef<{ lastSignal: boolean | null; streakMs: number }>({
    lastSignal: null,
    streakMs: 0,
  });

  const activeRef = useRef<SessionSnapshot | null>(null);
  activeRef.current = active;
  const autoDetectRef = useRef(true);
  autoDetectRef.current = autoDetect;
  const cameraStatusRef = useRef(cameraState.status);
  cameraStatusRef.current = cameraState.status;
  const cameraMutedRef = useRef(cameraState.isMuted);
  cameraMutedRef.current = cameraState.isMuted;
  const visionRef = useRef<VisionReading | null>(null);
  visionRef.current = vision;
  const alarmEnabledRef = useRef(true);
  alarmEnabledRef.current = alarmEnabled;
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;

  const loadSessions = useCallback(async () => {
    try {
      const [act, list] = await Promise.all([api.getActiveSession(), api.listSessions(12, 0)]);
      setActive(act);
      if (act) {
        setNotes(act.notes || "");
      }
      setHistory(list.items);
    } catch (err) {
      if (err instanceof ApiClientError) setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  // Initialize CameraManager & VisionProcessor once per mount and dispose cleanly on unmount
  useEffect(() => {
    const manager = new CameraManager();
    const processor = new VisionProcessor(calibration, { intervalMs: 500 });
    cameraManagerRef.current = manager;
    visionProcessorRef.current = processor;

    const unsubscribe = manager.subscribe((snap) => {
      setCameraState(snap);
    });
    manager.attachVideoElement(videoRef.current);
    void manager.refreshDevices();

    return () => {
      unsubscribe();
      processor.dispose();
      manager.dispose();
      visionProcessorRef.current = null;
      cameraManagerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep VisionProcessor calibration synced without recreating the processor
  useEffect(() => {
    visionProcessorRef.current?.updateCalibration(calibration);
  }, [calibration]);

  // Apply preselected scheduled entry when navigating from Study Planner
  useEffect(() => {
    if (!preselectedEntry) return;
    setScheduleEntryId(preselectedEntry.id);
    if (preselectedEntry.subject_id) {
      setSubjectId(preselectedEntry.subject_id);
    }
    setSessionsTab("next");
    onClearPreselected?.();
  }, [preselectedEntry, onClearPreselected]);

  // 1-second UI tick (drives live timer, countdowns, and timeline transitions)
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

  const sendTransition = useCallback(
    async (toState: Exclude<SessionState, "READY">, reason?: string) => {
      const curr = activeRef.current;
      if (!curr || curr.ended_at) return null;
      if (!canTransition(curr.mode, curr.state, toState)) return curr;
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
          return null;
        }
        setActive(res.snapshot.ended_at ? null : res.snapshot);
        if (toState === "BREAK" && alarmEnabledRef.current) {
          playBreakStartAlarm();
        } else if (
          toState === "STUDYING" &&
          curr.state === "BREAK" &&
          alarmEnabledRef.current
        ) {
          playStudyStartAlarm();
        }
        if (res.snapshot.ended_at) {
          visionProcessorRef.current?.stop();
          cameraManagerRef.current?.stop();
          setVision(null);
          setPlanFinished(false);
          setTimelineIdx(0);
          setPhaseBaselineStudySec(0);
          setPhaseBaselineBreakSec(0);
          setNotice("Study session completed and saved.");
          await loadSessions();
          onDataChanged();
        }
        return res.snapshot;
      } catch (err) {
        if (err instanceof ApiClientError) {
          if (err.code === "lease_held") {
            setError("Another tab holds this session lease. Click 'Take Over Lease' to resume here.");
          } else {
            setError(err.message);
          }
        }
        return null;
      }
    },
    [deviceId, loadSessions, onDataChanged]
  );

  // Strict Camera-Verified Study invariant:
  // Study time MUST NEVER run when camera is Disconnected, Unavailable, Permission Required, Muted, or Lens-Blocked.
  const cameraReadyForStudy =
    cameraState.status === "Connected" && !cameraState.isMuted && !vision?.blocked;

  useEffect(() => {
    const processor = visionProcessorRef.current;
    if (!processor) return;

    if (cameraState.status === "Connected" && !cameraState.isMuted && videoRef.current) {
      cameraManagerRef.current?.attachVideoElement(videoRef.current);
      processor.onStreamSwitched();
      presenceDebounceRef.current = { lastSignal: null, streakMs: 0 };

      processor.start(videoRef.current, (reading) => {
        setVision(reading);

        const curr = activeRef.current;
        if (
          !curr ||
          curr.ended_at ||
          curr.state === "BREAK" ||
          curr.state === "MANUAL_PAUSE"
        ) {
          return;
        }

        // If the lens is physically covered/blocked/dark, pause study IMMEDIATELY
        if (reading.blocked) {
          presenceDebounceRef.current = { lastSignal: false, streakMs: 0 };
          if (curr.state === "STUDYING") {
            const targetState = curr.mode === "camera" ? "CAMERA_UNAVAILABLE" : "MANUAL_PAUSE";
            setError("Camera lens is blocked or covered — study timer paused automatically.");
            void sendTransition(targetState, "camera_lens_blocked");
          }
          return;
        }

        if (!autoDetectRef.current || curr.mode !== "camera") {
          return;
        }

        const deb = presenceDebounceRef.current;
        if (deb.lastSignal === reading.present) {
          deb.streakMs += 500;
        } else {
          deb.lastSignal = reading.present;
          deb.streakMs = 500;
        }

        if (
          reading.present &&
          (curr.state === "AWAY" ||
            curr.state === "READY" ||
            curr.state === "CAMERA_UNAVAILABLE") &&
          deb.streakMs >= prefsRef.current.presence_confirm_ms
        ) {
          deb.streakMs = 0;
          setError(null);
          void sendTransition("STUDYING", "mediapipe_presence_confirmed");
        } else if (
          !reading.present &&
          curr.state === "STUDYING" &&
          deb.streakMs >= prefsRef.current.absence_confirm_ms
        ) {
          deb.streakMs = 0;
          void sendTransition("AWAY", "mediapipe_absence_confirmed");
        }
      });
    } else if (cameraState.status !== "Connecting") {
      // Camera is Disconnected, Unavailable, Permission Required, or Muted -> stop vision & freeze timer immediately!
      processor.stop();
      setVision(null);
      const curr = activeRef.current;
      if (curr && !curr.ended_at && curr.state === "STUDYING") {
        const targetState = curr.mode === "camera" ? "CAMERA_UNAVAILABLE" : "MANUAL_PAUSE";
        setError(
          "Study timer paused — camera is blocked, stopped, or unavailable. Connect an unblocked camera to continue studying."
        );
        void sendTransition(targetState, "camera_blocked_or_unavailable");
      }
    }
  }, [
    cameraState.status,
    cameraState.isMuted,
    cameraState.stream,
    cameraState.activeDeviceId,
    active?.id,
    active?.state,
    sendTransition,
  ]);

  // Start either a free session or a scheduled entry — strictly requires an active, working camera!
  const executeSession = useCallback(
    async (opts?: { entry?: ScheduleEntry; reason?: string }) => {
      if (activeRef.current && !activeRef.current.ended_at) return;
      unlockAlarmAudio();
      setBusy(true);
      setError(null);
      setNotice(null);
      setPlanFinished(false);
      setTimelineIdx(0);
      setPhaseBaselineStudySec(0);
      setPhaseBaselineBreakSec(0);

      const targetEntry = opts?.entry;
      const chosenEntryId = targetEntry ? targetEntry.id : scheduleEntryId || null;
      const chosenSubjectId = targetEntry ? targetEntry.subject_id : subjectId || null;
      const initialNotes =
        targetEntry && !notes
          ? `Scheduled: ${targetEntry.title || "Study block"}`
          : notes;

      // Enforce core concept: a connected, unblocked camera is mandatory before starting study time
      let cameraStarted = cameraStatusRef.current === "Connected";
      if (!cameraStarted && cameraManagerRef.current) {
        cameraStarted = await cameraManagerRef.current.start();
      }
      if (!cameraStarted) {
        setError(
          "Cannot start study session while the camera is blocked or unavailable. Enable Integrated Camera or switch to DroidCam Video first."
        );
        setBusy(false);
        return;
      }

      try {
        const created = await api.startSession({
          device_id: deviceId,
          mode: "camera",
          subject_id: chosenSubjectId,
          schedule_entry_id: chosenEntryId,
          notes: initialNotes,
        });
        const res = await api.sendEvents(created.id, deviceId, [
          {
            id: crypto.randomUUID(),
            seq: created.last_seq + 1,
            type: "transition",
            to_state: "STUDYING",
            reason: opts?.reason ?? "session_started",
            occurred_at: new Date().toISOString(),
          },
        ]);
        setActive(res.snapshot);
        setNotes(res.snapshot.notes || "");
        const freshCycle = createInitialFreeCycleState(
          prefsRef.current,
          0,
          0,
          res.snapshot.state
        );
        freeCycleSessionIdRef.current = res.snapshot.id;
        setFreeCycle(freshCycle);
        try {
          sessionStorage.setItem(
            `ssda_free_cycle_${res.snapshot.id}`,
            JSON.stringify(freshCycle)
          );
        } catch {
          // Ignore storage quota errors
        }

        if (alarmEnabledRef.current) {
          playStudyStartAlarm();
        }

        if (targetEntry) {
          setNotice(
            opts?.reason === "scheduled_auto_start"
              ? `Auto-started "${targetEntry.title || "Study block"}" with MediaPipe camera verification.`
              : `Started "${targetEntry.title || "Study block"}" with MediaPipe camera verification.`
          );
        } else {
          setNotice("Study session started — MediaPipe camera presence verification is active.");
        }
        await loadSessions();
      } catch (err) {
        if (err instanceof ApiClientError) setError(err.message);
      } finally {
        setBusy(false);
      }
    },
    [deviceId, loadSessions, notes, scheduleEntryId, subjectId]
  );

  // Completed scheduled entry IDs (so finished tasks move out of "Next study sessions")
  const completedEntryIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of history) {
      if (s.ended_at && s.schedule_entry_id) {
        set.add(s.schedule_entry_id);
      }
    }
    return set;
  }, [history]);

  // All upcoming study schedule entries (today & future dates whose end_at is still in the future)
  const nextStudySessions = useMemo(() => {
    return upcomingEntries
      .filter((e) => {
        if (e.kind !== "study") return false;
        if (completedEntryIds.has(e.id)) return false;
        if (active?.schedule_entry_id === e.id) return false;
        return new Date(e.end_at).getTime() > nowMs;
      })
      .sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime());
  }, [upcomingEntries, completedEntryIds, active?.schedule_entry_id, nowMs]);

  const primaryNextBlock = useMemo(() => {
    if (scheduleEntryId) {
      const matched = nextStudySessions.find((e) => e.id === scheduleEntryId);
      if (matched) return matched;
    }
    return nextStudySessions[0] ?? null;
  }, [nextStudySessions, scheduleEntryId]);

  // Full Preview Plan timeline (both Study AND Break blocks) anchored to active or next block
  const scheduledTimeline = useMemo(() => {
    const anchorId = active?.schedule_entry_id ?? primaryNextBlock?.id ?? null;
    if (!anchorId) return [];
    const anchor = upcomingEntries.find((e) => e.id === anchorId);
    if (!anchor) return [];

    const sorted = [...upcomingEntries].sort(
      (a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime()
    );
    if (anchor.series_id) {
      const seriesBlocks = sorted.filter(
        (e) =>
          e.series_id === anchor.series_id &&
          new Date(e.start_at).getTime() >= new Date(anchor.start_at).getTime()
      );
      if (seriesBlocks.length > 0) return seriesBlocks;
    }
    return [anchor];
  }, [active?.schedule_entry_id, primaryNextBlock?.id, upcomingEntries]);

  const currentTimelineBlock =
    active && scheduledTimeline.length > 0
      ? scheduledTimeline[Math.min(timelineIdx, scheduledTimeline.length - 1)]
      : null;

  // Automatic execution at scheduled start time when Auto-Start is enabled
  useEffect(() => {
    if (!autoStartScheduled || active || busy || !primaryNextBlock) return;
    const startMs = new Date(primaryNextBlock.start_at).getTime();
    const endMs = new Date(primaryNextBlock.end_at).getTime();
    if (
      nowMs >= startMs &&
      nowMs < endMs &&
      !autoStartedIdsRef.current.has(primaryNextBlock.id)
    ) {
      autoStartedIdsRef.current.add(primaryNextBlock.id);
      void executeSession({ entry: primaryNextBlock, reason: "scheduled_auto_start" });
    }
  }, [autoStartScheduled, active, busy, primaryNextBlock, nowMs, executeSession]);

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
    (active?.state === "STUDYING" && cameraReadyForStudy ? deltaOpen : 0);
  const liveBreakSec = baseTotals.break + (active?.state === "BREAK" ? deltaOpen : 0);
  const liveAwaySec = baseTotals.away + (active?.state === "AWAY" ? deltaOpen : 0);
  const livePauseSec =
    baseTotals.manual_pause + (active?.state === "MANUAL_PAUSE" ? deltaOpen : 0);

  const currentBlockDurationSec = currentTimelineBlock
    ? entryDurationSeconds(currentTimelineBlock)
    : null;

  const currentPhaseElapsedSec = currentTimelineBlock
    ? currentTimelineBlock.kind === "break"
      ? Math.max(0, liveBreakSec - phaseBaselineBreakSec)
      : Math.max(0, liveStudySec - phaseBaselineStudySec)
    : 0;

  const currentBlockRemainingSec =
    currentBlockDurationSec !== null
      ? Math.max(0, currentBlockDurationSec - currentPhaseElapsedSec)
      : null;

  const currentBlockProgressPct =
    currentBlockDurationSec && currentBlockDurationSec > 0
      ? Math.min(100, Math.round((currentPhaseElapsedSec / currentBlockDurationSec) * 100))
      : 0;

  // Automatic Study <-> Break timeline progression with alarm sounds
  useEffect(() => {
    if (
      !active ||
      active.ended_at ||
      !currentTimelineBlock ||
      currentBlockRemainingSec === null ||
      currentBlockRemainingSec > 0 ||
      planFinished ||
      advancingRef.current
    ) {
      return;
    }

    const nextIdx = timelineIdx + 1;
    if (nextIdx < scheduledTimeline.length) {
      const nextBlock = scheduledTimeline[nextIdx];
      advancingRef.current = true;
      void (async () => {
        try {
          setTimelineIdx(nextIdx);
          setPhaseBaselineStudySec(liveStudySec);
          setPhaseBaselineBreakSec(liveBreakSec);
          if (nextBlock.kind === "break") {
            await sendTransition("BREAK", "scheduled_break_started");
            setNotice(
              `Study block finished! Break started (${formatMinutesShort(entryDurationSeconds(nextBlock))}).`
            );
          } else {
            const resumeState: Exclude<SessionState, "READY"> =
              active.mode === "camera" &&
              cameraStatusRef.current === "Connected" &&
              visionRef.current?.present === false
                ? "AWAY"
                : "STUDYING";
            if (alarmEnabledRef.current) {
              playStudyStartAlarm();
            }
            await sendTransition(resumeState, "scheduled_study_resumed");
            setNotice(
              resumeState === "AWAY"
                ? `Break finished! Sit at your desk to start "${nextBlock.title || "next study block"}".`
                : `Break finished! Starting "${nextBlock.title || "next study block"}".`
            );
          }
        } finally {
          advancingRef.current = false;
        }
      })();
    } else {
      setPlanFinished(true);
      if (alarmEnabledRef.current) {
        playSessionCompleteAlarm();
      }
      setNotice("All scheduled blocks in your study plan are complete! Click End Session to finish.");
    }
  }, [
    active,
    currentTimelineBlock,
    currentBlockRemainingSec,
    planFinished,
    timelineIdx,
    scheduledTimeline,
    liveStudySec,
    liveBreakSec,
    sendTransition,
  ]);

  // Sync free-session cycle state with active session & sessionStorage across reloads
  useEffect(() => {
    if (!active || active.ended_at) {
      if (freeCycleSessionIdRef.current) {
        try {
          sessionStorage.removeItem(`ssda_free_cycle_${freeCycleSessionIdRef.current}`);
        } catch {
          // Ignore storage errors
        }
        freeCycleSessionIdRef.current = null;
      }
      setFreeCycle(createInitialFreeCycleState(prefsRef.current));
      return;
    }

    if (currentTimelineBlock) return;
    if (freeCycleSessionIdRef.current === active.id) return;

    freeCycleSessionIdRef.current = active.id;
    let restored: FreeCycleState | null = null;
    try {
      const raw = sessionStorage.getItem(`ssda_free_cycle_${active.id}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<FreeCycleState>;
        if (
          (parsed.phase === "study" || parsed.phase === "break") &&
          typeof parsed.baselineStudySec === "number" &&
          typeof parsed.baselineBreakSec === "number" &&
          typeof parsed.completedStudyBlocks === "number"
        ) {
          restored = {
            phase: parsed.phase,
            breakSource:
              parsed.breakSource === "auto" || parsed.breakSource === "manual"
                ? parsed.breakSource
                : null,
            baselineStudySec: parsed.baselineStudySec,
            baselineBreakSec: parsed.baselineBreakSec,
            completedStudyBlocks: parsed.completedStudyBlocks,
            activeBreakDurationSec:
              typeof parsed.activeBreakDurationSec === "number"
                ? parsed.activeBreakDurationSec
                : getBreakDurationSeconds(
                    prefsRef.current,
                    Math.max(1, parsed.completedStudyBlocks)
                  ),
          };
        }
      }
    } catch {
      restored = null;
    }

    if (restored) {
      setFreeCycle(restored);
    } else {
      const totalStudy =
        active.totals_seconds.study + active.totals_seconds.manual_study;
      setFreeCycle(
        createInitialFreeCycleState(
          prefsRef.current,
          totalStudy,
          active.totals_seconds.break,
          active.state
        )
      );
    }
  }, [active, currentTimelineBlock]);

  useEffect(() => {
    if (!active || active.ended_at || currentTimelineBlock) return;
    try {
      sessionStorage.setItem(`ssda_free_cycle_${active.id}`, JSON.stringify(freeCycle));
    } catch {
      // Ignore storage errors
    }
  }, [active, currentTimelineBlock, freeCycle]);

  const freeCycleProgress = useMemo(() => {
    if (!active || active.ended_at || currentTimelineBlock) return null;
    return evaluateFreeCycleProgress(
      freeCycle,
      preferences,
      liveStudySec,
      liveBreakSec,
      active.state,
      autoBreakEnabled
    );
  }, [
    active,
    currentTimelineBlock,
    freeCycle,
    preferences,
    liveStudySec,
    liveBreakSec,
    autoBreakEnabled,
  ]);

  // Automatic Study <-> Break progression for free sessions using Study & Timer Preferences
  useEffect(() => {
    if (
      !active ||
      active.ended_at ||
      currentTimelineBlock ||
      !freeCycleProgress ||
      advancingRef.current
    ) {
      return;
    }

    if (freeCycleProgress.shouldStartAutoBreak) {
      advancingRef.current = true;
      void (async () => {
        try {
          const nextSnap = await sendTransition("BREAK", "auto_study_block_complete");
          if (nextSnap && !nextSnap.ended_at) {
            const nextCompleted = freeCycle.completedStudyBlocks + 1;
            const nextBreakSec = getBreakDurationSeconds(prefsRef.current, nextCompleted);
            setFreeCycle({
              phase: "break",
              breakSource: "auto",
              baselineStudySec: liveStudySec,
              baselineBreakSec: liveBreakSec,
              completedStudyBlocks: nextCompleted,
              activeBreakDurationSec: nextBreakSec,
            });
            setNotice(
              `${prefsRef.current.block_minutes}m study block completed! Starting an automatic ${Math.round(nextBreakSec / 60)}m break.`
            );
          }
        } finally {
          advancingRef.current = false;
        }
      })();
      return;
    }

    if (freeCycleProgress.shouldEndAutoBreak) {
      advancingRef.current = true;
      void (async () => {
        try {
          const resumeState: Exclude<SessionState, "READY"> =
            active.mode === "camera"
              ? cameraStatusRef.current !== "Connected" ||
                cameraMutedRef.current ||
                visionRef.current?.blocked
                ? "CAMERA_UNAVAILABLE"
                : visionRef.current?.present === false
                  ? "AWAY"
                  : "STUDYING"
              : "STUDYING";
          const nextSnap = await sendTransition(resumeState, "auto_break_finished");
          if (nextSnap && !nextSnap.ended_at) {
            if (resumeState !== "STUDYING" && alarmEnabledRef.current) {
              playStudyStartAlarm();
            }
            const nextBreakSec = getBreakDurationSeconds(
              prefsRef.current,
              freeCycle.completedStudyBlocks + 1
            );
            setFreeCycle({
              phase: "study",
              breakSource: null,
              baselineStudySec: liveStudySec,
              baselineBreakSec: liveBreakSec,
              completedStudyBlocks: freeCycle.completedStudyBlocks,
              activeBreakDurationSec: nextBreakSec,
            });
            const breakMins = Math.round(freeCycleProgress.targetDurationSec / 60);
            setNotice(
              resumeState === "STUDYING"
                ? `${breakMins}m break finished! Starting your next ${prefsRef.current.block_minutes}m study block.`
                : resumeState === "AWAY"
                  ? `${breakMins}m break finished! Sit at your desk to start your next ${prefsRef.current.block_minutes}m study block.`
                  : `${breakMins}m break finished! Connect an unblocked camera to resume studying.`
            );
          }
        } finally {
          advancingRef.current = false;
        }
      })();
    }
  }, [
    active,
    currentTimelineBlock,
    freeCycleProgress,
    freeCycle.completedStudyBlocks,
    liveStudySec,
    liveBreakSec,
    sendTransition,
  ]);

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
      visionProcessorRef.current?.stop();
      cameraManagerRef.current?.stop();
      setVision(null);
      setActive(null);
      await loadSessions();
      onDataChanged();
    } finally {
      setBusy(false);
    }
  }

  const nextStartDeltaSec = primaryNextBlock
    ? Math.max(0, Math.floor((new Date(primaryNextBlock.start_at).getTime() - nowMs) / 1000))
    : null;

  const meta = stateMeta(active?.state ?? "READY");
  const subjectMap = new Map(subjects.map((s) => [s.id, s]));

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Focus Studio</h1>
          <p className="page-subtitle">
            Switch cleanly between Integrated Camera and DroidCam Video, track focus locally via
            MediaPipe, and follow your Preview Plan with study &amp; break alarms.
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className={`btn btn-sm ${alarmEnabled ? "btn-primary" : ""}`}
            onClick={() => {
              unlockAlarmAudio();
              setAlarmEnabled((v) => !v);
            }}
            title="Toggle alarm sounds for study & break transitions"
          >
            {alarmEnabled ? <Bell size={14} /> : <BellOff size={14} />}
            {alarmEnabled ? "Alarm ON" : "Alarm Muted"}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              unlockAlarmAudio();
              playStudyStartAlarm();
            }}
            title="Preview the study start alarm chime"
          >
            <Volume2 size={14} /> Test Alarm
          </button>
          {active && (
            <>
              <span className={`badge ${meta.tone}`}>
                <span className="dot" />
                {meta.label}
              </span>
              <button className="btn btn-sm" onClick={handleTakeover} disabled={busy}>
                <RefreshCw size={14} /> Take Over Lease
              </button>
            </>
          )}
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

      {/* Upcoming Scheduled Session Live Decreasing Countdown Banner */}
      {!active && primaryNextBlock && (
        <div className="countdown-banner">
          <div className="stack" style={{ gap: 6 }}>
            <div className="row" style={{ gap: 8 }}>
              <span className="badge study">
                <CalendarClock size={13} /> Next Scheduled Session
              </span>
              {primaryNextBlock.subject_id && subjectMap.get(primaryNextBlock.subject_id) && (
                <span className="badge neutral">
                  <span
                    className="color-swatch"
                    style={{
                      background: subjectMap.get(primaryNextBlock.subject_id)?.color,
                    }}
                  />
                  {subjectMap.get(primaryNextBlock.subject_id)?.name}
                </span>
              )}
              {scheduledTimeline.length > 1 && (
                <span className="badge neutral">
                  {scheduledTimeline.length}-block timeline (study + breaks)
                </span>
              )}
            </div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>
              {primaryNextBlock.title || "Scheduled Study Block"}
            </div>
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              {formatScheduleDayLabel(primaryNextBlock.start_at)} ·{" "}
              <span className="mono">
                {new Date(primaryNextBlock.start_at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                {" – "}
                {new Date(primaryNextBlock.end_at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </div>
            <label
              className="row"
              style={{ fontSize: 12.5, cursor: "pointer", userSelect: "none", marginTop: 2 }}
            >
              <input
                type="checkbox"
                checked={autoStartScheduled}
                onChange={(e) => {
                  unlockAlarmAudio();
                  setAutoStartScheduled(e.target.checked);
                }}
              />
              <Zap size={13} style={{ color: "var(--primary)" }} />
              <span>
                Auto-start with camera &amp; alarm at{" "}
                {new Date(primaryNextBlock.start_at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </label>
          </div>

          <div className="stack" style={{ alignItems: "flex-end", gap: 8 }}>
            <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
              {nextStartDeltaSec && nextStartDeltaSec > 0
                ? "STARTS IN (COUNTDOWN)"
                : "SCHEDULED WINDOW ACTIVE"}
            </div>
            <div className="countdown-clock mono">
              {nextStartDeltaSec && nextStartDeltaSec > 0
                ? formatDuration(nextStartDeltaSec)
                : "00:00:00"}
            </div>
            <button
              className="btn btn-study"
              onClick={() =>
                executeSession({ entry: primaryNextBlock, reason: "scheduled_manual_start" })
              }
              disabled={busy}
            >
              <Play size={15} /> Start Scheduled Session Now
            </button>
          </div>
        </div>
      )}

      <div className="studio-grid">
        {/* Left: Timer, Live Plan Timeline Strip & Controls */}
        <div className="card">
          <div className="row-between" style={{ marginBottom: 12 }}>
            <div className="card-title" style={{ margin: 0 }}>
              {currentTimelineBlock
                ? currentTimelineBlock.kind === "break"
                  ? "Scheduled Break (Preview Timeline)"
                  : `Executing: ${currentTimelineBlock.title || "Scheduled Study Block"}`
                : freeCycleProgress?.phase === "break"
                  ? freeCycle.breakSource === "auto"
                    ? `Automatic Break (${formatMinutesShort(freeCycleProgress.targetDurationSec)})`
                    : "Manual Break"
                  : "Live Study Timer"}
            </div>
            <span className="badge neutral">
              {active ? "Camera-Verified Study" : "Camera Required"}
            </span>
          </div>

          {!currentTimelineBlock && preferences.short_break_minutes > 0 && (
            <label
              className="row"
              style={{
                fontSize: 12.5,
                cursor: "pointer",
                userSelect: "none",
                marginBottom: 10,
                color: "var(--text-muted)",
              }}
            >
              <input
                type="checkbox"
                checked={autoBreakEnabled}
                onChange={(e) => {
                  unlockAlarmAudio();
                  setAutoBreakEnabled(e.target.checked);
                }}
              />
              <Coffee size={13} style={{ color: "var(--break)" }} />
              <span>
                Auto-take <strong>{preferences.short_break_minutes}m</strong> break after each{" "}
                <strong>{preferences.block_minutes}m</strong> study block
              </span>
            </label>
          )}

          {scheduledTimeline.length > 0 && (
            <div className="plan-strip" aria-label="Scheduled study and break timeline">
              {scheduledTimeline.map((blk, idx) => {
                const isCurrent = Boolean(active) && idx === timelineIdx && !planFinished;
                const isDone = Boolean(active) && (idx < timelineIdx || planFinished);
                const cls = isDone
                  ? "plan-chip done"
                  : isCurrent
                    ? blk.kind === "break"
                      ? "plan-chip active-break"
                      : "plan-chip active-study"
                    : "plan-chip";
                return (
                  <div className={cls} key={blk.id}>
                    <span>{blk.kind === "break" ? "Break" : "Study"}</span>
                    <span className="mono">
                      {new Date(blk.start_at).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                    <span>({formatMinutesShort(entryDurationSeconds(blk))})</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="timer-display">
            <span className={`badge ${meta.tone}`}>
              <span className="dot" />
              {meta.label}
            </span>

            {active && currentTimelineBlock && currentBlockRemainingSec !== null ? (
              <>
                <div className="timer-clock mono">{formatDuration(currentBlockRemainingSec)}</div>
                <div className="timer-sub">
                  {currentTimelineBlock.kind === "break" ? (
                    <>
                      Scheduled break remaining ·{" "}
                      <strong className="mono">{formatDuration(currentPhaseElapsedSec)}</strong> /{" "}
                      <strong className="mono">{formatDuration(currentBlockDurationSec ?? 0)}</strong>
                    </>
                  ) : (
                    <>
                      Remaining in block {timelineIdx + 1}/{scheduledTimeline.length} · Tracked{" "}
                      <strong className="mono">{formatDuration(currentPhaseElapsedSec)}</strong> of{" "}
                      <strong className="mono">{formatDuration(currentBlockDurationSec ?? 0)}</strong>
                      {active.state === "AWAY" && " (paused — away from desk)"}
                      {active.state === "CAMERA_UNAVAILABLE" && " (paused — camera blocked/unavailable)"}
                      {active.state === "MANUAL_PAUSE" && " (paused)"}
                    </>
                  )}
                </div>
                <div style={{ width: "100%", maxWidth: 360, marginTop: 12 }}>
                  <div className="meter-track">
                    <div
                      className="meter-fill"
                      style={{
                        width: `${currentBlockProgressPct}%`,
                        background:
                          currentTimelineBlock.kind === "break" ? "var(--break)" : "var(--study)",
                      }}
                    />
                  </div>
                </div>
                {planFinished && (
                  <div className="badge study" style={{ marginTop: 10 }}>
                    Full scheduled timeline completed — click End Session to save!
                  </div>
                )}
              </>
            ) : !active && primaryNextBlock && nextStartDeltaSec !== null && nextStartDeltaSec > 0 ? (
              <>
                <div className="timer-clock mono">{formatDuration(nextStartDeltaSec)}</div>
                <div className="timer-sub">
                  Countdown to{" "}
                  <strong>{primaryNextBlock.title || "next study session"}</strong> at{" "}
                  {new Date(primaryNextBlock.start_at).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}{" "}
                  ({autoStartScheduled ? "camera & alarm auto-start ON" : "manual start"})
                </div>
              </>
            ) : active &&
              freeCycleProgress &&
              autoBreakEnabled &&
              preferences.short_break_minutes > 0 ? (
              freeCycleProgress.phase === "break" && freeCycle.breakSource === "manual" ? (
                <>
                  <div className="timer-clock mono">{formatDuration(freeCycleProgress.elapsedSec)}</div>
                  <div className="timer-sub">
                    Manual break elapsed · Click Resume Studying to finish the remaining{" "}
                    <strong className="mono">
                      {formatDuration(
                        Math.max(
                          0,
                          preferences.block_minutes * 60 -
                            Math.max(0, liveStudySec - freeCycle.baselineStudySec)
                        )
                      )}
                    </strong>{" "}
                    of block #{freeCycle.completedStudyBlocks + 1}
                  </div>
                </>
              ) : (
                <>
                  <div className="timer-clock mono">
                    {formatDuration(freeCycleProgress.remainingSec)}
                  </div>
                  <div className="timer-sub">
                    {freeCycleProgress.phase === "break" ? (
                      <>
                        Auto break remaining ·{" "}
                        <strong className="mono">
                          {formatDuration(freeCycleProgress.elapsedSec)}
                        </strong>{" "}
                        /{" "}
                        <strong className="mono">
                          {formatDuration(freeCycleProgress.targetDurationSec)}
                        </strong>
                      </>
                    ) : (
                      <>
                        Study block #{freeCycleProgress.blockNumber} · Tracked{" "}
                        <strong className="mono">
                          {formatDuration(freeCycleProgress.elapsedSec)}
                        </strong>{" "}
                        of{" "}
                        <strong className="mono">
                          {formatDuration(freeCycleProgress.targetDurationSec)}
                        </strong>
                        {` · ${Math.round(freeCycleProgress.nextBreakDurationSec / 60)}m auto break next`}
                        {active.state === "AWAY" && " (paused — away from desk)"}
                        {active.state === "CAMERA_UNAVAILABLE" &&
                          " (paused — camera blocked/unavailable)"}
                        {active.state === "MANUAL_PAUSE" && " (paused)"}
                      </>
                    )}
                  </div>
                  <div style={{ width: "100%", maxWidth: 360, marginTop: 12 }}>
                    <div className="meter-track">
                      <div
                        className="meter-fill"
                        style={{
                          width: `${freeCycleProgress.progressPct}%`,
                          background:
                            freeCycleProgress.phase === "break"
                              ? "var(--break)"
                              : "var(--study)",
                        }}
                      />
                    </div>
                  </div>
                </>
              )
            ) : (
              <>
                <div className="timer-clock mono">{formatDuration(liveStudySec)}</div>
                <div className="timer-sub">
                  {active
                    ? `In ${meta.label.toLowerCase()} for ${formatDuration(openExtraSec)} · Event #${active.last_seq}`
                    : "Choose a subject and mode below — camera activates automatically in Camera-Assisted mode."}
                </div>
              </>
            )}
          </div>

          {!active ? (
            <div className="stack">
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

              {nextStudySessions.length > 0 && (
                <div className="field">
                  <label>Link to Upcoming Scheduled Block (Optional)</label>
                  <select
                    className="select"
                    value={scheduleEntryId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setScheduleEntryId(id);
                      const chosen = nextStudySessions.find((entry) => entry.id === id);
                      if (chosen?.subject_id) setSubjectId(chosen.subject_id);
                    }}
                  >
                    <option value="">Unlinked free session</option>
                    {nextStudySessions.map((e) => (
                      <option key={e.id} value={e.id}>
                        {formatScheduleDayLabel(e.start_at)} · {e.title || "Study block"} (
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
                onClick={() => executeSession()}
                disabled={busy}
              >
                <Play size={17} /> Start Studying (Camera-Verified)
              </button>
            </div>
          ) : (
            <div className="stack">
              <div className="row">
                {active.state !== "STUDYING" && (
                  <button
                    className="btn btn-study"
                    onClick={async () => {
                      unlockAlarmAudio();
                      let camOk = cameraStatusRef.current === "Connected";
                      if (!camOk && cameraManagerRef.current) {
                        camOk = await cameraManagerRef.current.start();
                      }
                      if (!camOk || visionRef.current?.blocked) {
                        setError(
                          "Cannot resume studying while camera is blocked or unavailable. Unblock or connect a working camera first."
                        );
                        return;
                      }
                      setError(null);
                      const wasOnBreak = active.state === "BREAK";
                      const nextSnap = await sendTransition("STUDYING", "manual_resume");
                      if (nextSnap && !nextSnap.ended_at && !currentTimelineBlock && wasOnBreak) {
                        setFreeCycle((prev) => ({
                          ...prev,
                          phase: "study",
                          breakSource: null,
                          baselineStudySec:
                            prev.breakSource === "auto" ? liveStudySec : prev.baselineStudySec,
                          baselineBreakSec: liveBreakSec,
                        }));
                      }
                    }}
                    disabled={busy}
                  >
                    <Play size={15} /> Resume Studying
                  </button>
                )}
                {active.state !== "BREAK" && (
                  <button
                    className="btn"
                    onClick={() => {
                      unlockAlarmAudio();
                      if (!currentTimelineBlock) {
                        setFreeCycle((prev) => ({
                          ...prev,
                          phase: "break",
                          breakSource: "manual",
                          baselineBreakSec: liveBreakSec,
                        }));
                      }
                      void sendTransition("BREAK", "user_break");
                    }}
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

        {/* Right: Managed Camera Control Panel + Posture/Focus Cues */}
        <div className="stack">
          <CameraControlPanel
            videoRef={videoRef}
            cameraState={cameraState}
            vision={vision}
            calibration={calibration}
            preferences={preferences}
            autoDetect={autoDetect}
            onToggleAutoDetect={setAutoDetect}
            onEnableCamera={() => void cameraManagerRef.current?.start()}
            onStopCamera={() => {
              visionProcessorRef.current?.stop();
              cameraManagerRef.current?.stop();
              setVision(null);
            }}
            onSelectCamera={(id) => {
              cameraManagerRef.current?.selectDeviceId(id);
              if (
                cameraState.status === "Connected" ||
                cameraState.status === "Camera Unavailable" ||
                Boolean(active)
              ) {
                void cameraManagerRef.current?.switchCamera(id);
              }
            }}
            onSwitchNextCamera={() => void cameraManagerRef.current?.switchToNextCamera()}
            onReconnectCamera={() => void cameraManagerRef.current?.reconnect()}
          />

          {preferences.expression_panel_enabled && (
            <div className="card">
              <div className="card-title">
                <Smile size={16} /> Focus &amp; Posture Cues
              </div>
              <div className="list-item">
                <div className="row">
                  {vision?.present ? (
                    <UserCheck size={18} style={{ color: "var(--study)" }} />
                  ) : (
                    <Eye size={18} style={{ color: "var(--text-muted)" }} />
                  )}
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {vision?.cue ??
                        "Enable Integrated Camera or DroidCam Video to start local MediaPipe tracking"}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      Pitch window {calibration.pitch_min_deg}° to {calibration.pitch_max_deg}°
                      {vision?.pitchDeg != null ? ` · Current pitch: ${vision.pitchDeg}°` : ""} ·
                      100% local in-browser processing
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Divided Sessions Panel: Next Study Sessions vs. Recent Study Sessions */}
      <div className="card">
        <div className="row-between" style={{ marginBottom: 14 }}>
          <div className="segmented" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sessionsTab === "next"}
              className={`segmented-btn ${sessionsTab === "next" ? "active" : ""}`}
              onClick={() => setSessionsTab("next")}
            >
              <CalendarClock size={14} /> Next study sessions ({nextStudySessions.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sessionsTab === "recent"}
              className={`segmented-btn ${sessionsTab === "recent" ? "active" : ""}`}
              onClick={() => setSessionsTab("recent")}
            >
              <History size={14} /> Recent study sessions ({history.length})
            </button>
          </div>
          {sessionsTab === "next" && nextStudySessions.length > 0 && (
            <label className="row" style={{ fontSize: 12.5, cursor: "pointer", userSelect: "none" }}>
              <input
                type="checkbox"
                checked={autoStartScheduled}
                onChange={(e) => {
                  unlockAlarmAudio();
                  setAutoStartScheduled(e.target.checked);
                }}
              />
              <span>Auto-start next session on time</span>
            </label>
          )}
        </div>

        {sessionsTab === "next" ? (
          nextStudySessions.length === 0 ? (
            <div className="empty-state">
              No upcoming scheduled study sessions. Create a schedule in Study Planner to see
              countdowns and run them here.
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {nextStudySessions.map((entry) => {
                const sub = entry.subject_id ? subjectMap.get(entry.subject_id) : null;
                const startMs = new Date(entry.start_at).getTime();
                const endMs = new Date(entry.end_at).getTime();
                const deltaSec = Math.max(0, Math.floor((startMs - nowMs) / 1000));
                const durationSec = Math.max(60, Math.floor((endMs - startMs) / 1000));
                const isDueNow = nowMs >= startMs && nowMs < endMs;
                return (
                  <div className="list-item" key={entry.id}>
                    <div className="row" style={{ gap: 12 }}>
                      <span
                        className="color-swatch"
                        style={{ background: sub?.color ?? "var(--primary)" }}
                      />
                      <div>
                        <div style={{ fontSize: 14, fontWeight: 600 }}>
                          {entry.title || "Study block"}{" "}
                          {sub && (
                            <span
                              style={{ fontWeight: 400, color: "var(--text-muted)", fontSize: 12 }}
                            >
                              · {sub.name}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          {formatScheduleDayLabel(entry.start_at)} ·{" "}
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
                          </span>{" "}
                          ({formatMinutesShort(durationSec)})
                        </div>
                      </div>
                    </div>

                    <div className="row" style={{ gap: 8 }}>
                      <span className={`badge ${isDueNow ? "study" : "neutral"} mono`}>
                        <Clock size={12} />
                        {isDueNow ? "Due now" : `Starts in ${formatDuration(deltaSec)}`}
                      </span>
                      <button
                        className="btn btn-sm btn-study"
                        disabled={busy || Boolean(active)}
                        onClick={() =>
                          executeSession({ entry, reason: "scheduled_manual_start" })
                        }
                        title={
                          active
                            ? "End your current session before starting another"
                            : "Start this scheduled session manually now"
                        }
                      >
                        <Play size={13} /> Start Now
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : history.length === 0 ? (
          <div className="empty-state">
            No sessions recorded yet. Start a session above to build your study log.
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
