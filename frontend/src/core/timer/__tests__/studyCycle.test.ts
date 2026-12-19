import { describe, expect, it } from "vitest";
import {
  createInitialFreeCycleState,
  evaluateFreeCycleProgress,
  getBreakDurationSeconds,
  getStudyBlockDurationSeconds,
  type CyclePrefs,
} from "../studyCycle";

const DEFAULT_PREFS: CyclePrefs = {
  block_minutes: 40,
  short_break_minutes: 10,
  long_break_minutes: null,
  long_break_every: null,
};

describe("studyCycle", () => {
  it("uses 40-minute study block and 10-minute short break from preferences", () => {
    expect(getStudyBlockDurationSeconds(DEFAULT_PREFS)).toBe(2400);
    expect(getBreakDurationSeconds(DEFAULT_PREFS, 1)).toBe(600);
  });

  it("triggers automatic 10-minute break after 40 minutes of STUDYING", () => {
    const cycle = createInitialFreeCycleState(DEFAULT_PREFS, 0, 0, "STUDYING");

    const before40 = evaluateFreeCycleProgress(cycle, DEFAULT_PREFS, 2399, 0, "STUDYING", true);
    expect(before40.remainingSec).toBe(1);
    expect(before40.shouldStartAutoBreak).toBe(false);

    // Away time does not advance liveStudySec, and AWAY state does not trigger break
    const whileAway = evaluateFreeCycleProgress(cycle, DEFAULT_PREFS, 2400, 0, "AWAY", true);
    expect(whileAway.shouldStartAutoBreak).toBe(false);

    const at40 = evaluateFreeCycleProgress(cycle, DEFAULT_PREFS, 2400, 0, "STUDYING", true);
    expect(at40.remainingSec).toBe(0);
    expect(at40.progressPct).toBe(100);
    expect(at40.shouldStartAutoBreak).toBe(true);
    expect(at40.nextBreakDurationSec).toBe(600);
  });

  it("counts down 10-minute auto break and signals resume after 600 seconds", () => {
    const breakCycle = {
      phase: "break" as const,
      breakSource: "auto" as const,
      baselineStudySec: 2400,
      baselineBreakSec: 0,
      completedStudyBlocks: 1,
      activeBreakDurationSec: 600,
    };

    const midBreak = evaluateFreeCycleProgress(breakCycle, DEFAULT_PREFS, 2400, 300, "BREAK", true);
    expect(midBreak.remainingSec).toBe(300);
    expect(midBreak.progressPct).toBe(50);
    expect(midBreak.shouldEndAutoBreak).toBe(false);

    const endBreak = evaluateFreeCycleProgress(breakCycle, DEFAULT_PREFS, 2400, 600, "BREAK", true);
    expect(endBreak.remainingSec).toBe(0);
    expect(endBreak.shouldEndAutoBreak).toBe(true);
  });

  it("does not auto-end manual breaks or trigger auto-break when disabled or short_break=0", () => {
    const cycle = createInitialFreeCycleState(DEFAULT_PREFS, 0, 0, "STUDYING");
    const disabled = evaluateFreeCycleProgress(cycle, DEFAULT_PREFS, 2400, 0, "STUDYING", false);
    expect(disabled.shouldStartAutoBreak).toBe(false);

    const zeroBreakPrefs: CyclePrefs = { ...DEFAULT_PREFS, short_break_minutes: 0 };
    const zeroBreak = evaluateFreeCycleProgress(cycle, zeroBreakPrefs, 2400, 0, "STUDYING", true);
    expect(zeroBreak.shouldStartAutoBreak).toBe(false);

    const manualBreak = {
      phase: "break" as const,
      breakSource: "manual" as const,
      baselineStudySec: 900,
      baselineBreakSec: 0,
      completedStudyBlocks: 0,
      activeBreakDurationSec: 600,
    };
    const manualProgress = evaluateFreeCycleProgress(
      manualBreak,
      DEFAULT_PREFS,
      900,
      700,
      "BREAK",
      true
    );
    expect(manualProgress.shouldEndAutoBreak).toBe(false);
  });

  it("supports long breaks every N blocks when configured", () => {
    const prefs: CyclePrefs = {
      block_minutes: 40,
      short_break_minutes: 10,
      long_break_minutes: 25,
      long_break_every: 3,
    };
    expect(getBreakDurationSeconds(prefs, 1)).toBe(600);
    expect(getBreakDurationSeconds(prefs, 2)).toBe(600);
    expect(getBreakDurationSeconds(prefs, 3)).toBe(1500);
  });

  it("aligns baseline on reload after completing multiple blocks", () => {
    const reloaded = createInitialFreeCycleState(DEFAULT_PREFS, 2700, 600, "STUDYING");
    expect(reloaded.completedStudyBlocks).toBe(1);
    expect(reloaded.baselineStudySec).toBe(2400);

    const progress = evaluateFreeCycleProgress(reloaded, DEFAULT_PREFS, 2700, 600, "STUDYING", true);
    expect(progress.blockNumber).toBe(2);
    expect(progress.elapsedSec).toBe(300);
    expect(progress.remainingSec).toBe(2100);
    expect(progress.shouldStartAutoBreak).toBe(false);
  });
});
