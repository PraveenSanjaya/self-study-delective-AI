/**
 * Pure Web Audio API chime/alarm generator (zero external files, works offline).
 * Plays distinct pleasant alerts for Study Start, Break Start, and Session Complete.
 */

let sharedCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedCtx) {
    sharedCtx = new Ctx();
  }
  if (sharedCtx.state === "suspended") {
    void sharedCtx.resume().catch(() => undefined);
  }
  return sharedCtx;
}

function playToneSequence(
  notes: Array<{ freq: number; start: number; duration: number; gain?: number; type?: OscillatorType }>
): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  const base = ctx.currentTime + 0.02;

  for (const n of notes) {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = n.type ?? "sine";
    osc.frequency.setValueAtTime(n.freq, base + n.start);

    const peak = n.gain ?? 0.18;
    amp.gain.setValueAtTime(0.0001, base + n.start);
    amp.gain.exponentialRampToValueAtTime(peak, base + n.start + 0.025);
    amp.gain.exponentialRampToValueAtTime(0.0001, base + n.start + n.duration);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(base + n.start);
    osc.stop(base + n.start + n.duration + 0.03);
  }
}

/** Call on a user gesture (button click) to ensure AudioContext is unlocked for scheduled alarms. */
export function unlockAlarmAudio(): void {
  getAudioContext();
}

/** Bright ascending 3-note chime played when a study session or study block begins. */
export function playStudyStartAlarm(): void {
  playToneSequence([
    { freq: 523.25, start: 0.0, duration: 0.22, gain: 0.2, type: "triangle" }, // C5
    { freq: 659.25, start: 0.18, duration: 0.22, gain: 0.2, type: "triangle" }, // E5
    { freq: 783.99, start: 0.36, duration: 0.42, gain: 0.22, type: "triangle" }, // G5
  ]);
}

/** Calm descending 2-note bell played when a scheduled or manual break begins. */
export function playBreakStartAlarm(): void {
  playToneSequence([
    { freq: 698.46, start: 0.0, duration: 0.28, gain: 0.18, type: "sine" }, // F5
    { freq: 523.25, start: 0.26, duration: 0.48, gain: 0.18, type: "sine" }, // C5
  ]);
}

/** Celebratory chord played when a scheduled study plan / block completes. */
export function playSessionCompleteAlarm(): void {
  playToneSequence([
    { freq: 523.25, start: 0.0, duration: 0.2, gain: 0.18, type: "triangle" },
    { freq: 659.25, start: 0.14, duration: 0.2, gain: 0.18, type: "triangle" },
    { freq: 783.99, start: 0.28, duration: 0.24, gain: 0.18, type: "triangle" },
    { freq: 1046.5, start: 0.44, duration: 0.55, gain: 0.22, type: "triangle" },
  ]);
}
