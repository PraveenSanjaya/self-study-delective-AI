import type { Preferences, SessionState } from "../../types/api";

export type FreeCyclePhase = "study" | "break";
export type BreakSource = "auto" | "manual" | null;

export interface FreeCycleState {
  phase: FreeCyclePhase;
  breakSource: BreakSource;
  baselineStudySec: number;
  baselineBreakSec: number;
  completedStudyBlocks: number;
  activeBreakDurationSec: number;
}

export interface FreeCycleProgress {
  phase: FreeCyclePhase;
  blockNumber: number;
  targetDurationSec: number;
  elapsedSec: number;
  remainingSec: number;
  progressPct: number;
  nextBreakDurationSec: number;
  shouldStartAutoBreak: boolean;
  shouldEndAutoBreak: boolean;
}

export type CyclePrefs = Pick<
  Preferences,
  "block_minutes" | "short_break_minutes" | "long_break_minutes" | "long_break_every"
>;

export function getStudyBlockDurationSeconds(prefs: Pick<CyclePrefs, "block_minutes">): number {
  const mins = Number(prefs.block_minutes);
  const safeMins = Number.isFinite(mins) && mins > 0 ? Math.floor(mins) : 40;
  return safeMins * 60;
}

export function getBreakDurationSeconds(
  prefs: Pick<CyclePrefs, "short_break_minutes" | "long_break_minutes" | "long_break_every">,
  completedStudyBlocksAfterThis: number
): number {
  const shortMins = Number(prefs.short_break_minutes);
  const shortSec = Number.isFinite(shortMins) && shortMins > 0 ? Math.floor(shortMins) * 60 : 0;

  const longEvery = Number(prefs.long_break_every);
  const longMins = Number(prefs.long_break_minutes);
  if (
    Number.isFinite(longEvery) &&
    longEvery > 0 &&
    Number.isFinite(longMins) &&
    longMins > 0 &&
    completedStudyBlocksAfterThis > 0 &&
    completedStudyBlocksAfterThis % Math.floor(longEvery) === 0
  ) {
    return Math.floor(longMins) * 60;
  }

  return shortSec;
}

export function createInitialFreeCycleState(
  prefs: CyclePrefs,
  initialStudySec = 0,
  initialBreakSec = 0,
  sessionState: SessionState = "READY"
): FreeCycleState {
  const studyBlockSec = getStudyBlockDurationSeconds(prefs);
  const safeStudy = Math.max(0, Math.floor(initialStudySec));
  const safeBreak = Math.max(0, Math.floor(initialBreakSec));
  const completedBlocks = Math.floor(safeStudy / studyBlockSec);

  if (sessionState === "BREAK") {
    return {
      phase: "break",
      breakSource: "manual",
      baselineStudySec: completedBlocks * studyBlockSec,
      baselineBreakSec: safeBreak,
      completedStudyBlocks: completedBlocks,
      activeBreakDurationSec: getBreakDurationSeconds(prefs, Math.max(1, completedBlocks)),
    };
  }

  return {
    phase: "study",
    breakSource: null,
    baselineStudySec: completedBlocks * studyBlockSec,
    baselineBreakSec: safeBreak,
    completedStudyBlocks: completedBlocks,
    activeBreakDurationSec: getBreakDurationSeconds(prefs, completedBlocks + 1),
  };
}

export function evaluateFreeCycleProgress(
  cycle: FreeCycleState,
  prefs: CyclePrefs,
  liveStudySec: number,
  liveBreakSec: number,
  sessionState: SessionState,
  autoBreakEnabled: boolean
): FreeCycleProgress {
  const studyBlockSec = getStudyBlockDurationSeconds(prefs);
  const nextBreakDurationSec = getBreakDurationSeconds(prefs, cycle.completedStudyBlocks + 1);

  if (cycle.phase === "break") {
    const breakTargetSec =
      cycle.activeBreakDurationSec > 0 ? cycle.activeBreakDurationSec : nextBreakDurationSec;
    const elapsedSec = Math.max(0, liveBreakSec - cycle.baselineBreakSec);
    const remainingSec =
      breakTargetSec > 0 ? Math.max(0, breakTargetSec - elapsedSec) : 0;
    const progressPct =
      breakTargetSec > 0 ? Math.min(100, Math.round((elapsedSec / breakTargetSec) * 100)) : 0;
    const shouldEndAutoBreak =
      autoBreakEnabled &&
      cycle.breakSource === "auto" &&
      sessionState === "BREAK" &&
      breakTargetSec > 0 &&
      elapsedSec >= breakTargetSec;

    return {
      phase: "break",
      blockNumber: Math.max(1, cycle.completedStudyBlocks),
      targetDurationSec: breakTargetSec,
      elapsedSec,
      remainingSec,
      progressPct,
      nextBreakDurationSec: breakTargetSec,
      shouldStartAutoBreak: false,
      shouldEndAutoBreak,
    };
  }

  const elapsedSec = Math.max(0, liveStudySec - cycle.baselineStudySec);
  const remainingSec = Math.max(0, studyBlockSec - elapsedSec);
  const progressPct = Math.min(100, Math.round((elapsedSec / studyBlockSec) * 100));
  const shouldStartAutoBreak =
    autoBreakEnabled &&
    sessionState === "STUDYING" &&
    nextBreakDurationSec > 0 &&
    elapsedSec >= studyBlockSec;

  return {
    phase: "study",
    blockNumber: cycle.completedStudyBlocks + 1,
    targetDurationSec: studyBlockSec,
    elapsedSec,
    remainingSec,
    progressPct,
    nextBreakDurationSec,
    shouldStartAutoBreak,
    shouldEndAutoBreak: false,
  };
}
