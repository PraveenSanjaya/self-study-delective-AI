import type { Calibration } from "../../types/api";

export type PostureStatus = "focused" | "looking_down" | "looking_away" | "absent" | "blocked";

export interface VisionReading {
  present: boolean;
  blocked: boolean;
  confidence: number;
  pitchDeg: number | null;
  faceArea: number;
  posture: PostureStatus;
  engine: "mediapipe" | "local_fallback";
  cue: string;
}

interface MediaPipeFaceLandmarkerLike {
  detectForVideo(
    video: HTMLVideoElement,
    timestampMs: number
  ): {
    faceLandmarks?: Array<Array<{ x: number; y: number; z?: number }>>;
    facialTransformationMatrixes?: Array<{ data: number[] }>;
  };
  close(): void;
}

export interface VisionProcessorOptions {
  intervalMs?: number;
  /** Optional factory injected in tests or custom builds. */
  createLandmarker?: () => Promise<MediaPipeFaceLandmarkerLike | null>;
}

const WASM_ROOT = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm";
const FACE_LANDMARKER_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

async function defaultCreateLandmarker(): Promise<MediaPipeFaceLandmarkerLike | null> {
  try {
    const mp = await import("@mediapipe/tasks-vision");
    const vision = await mp.FilesetResolver.forVisionTasks(WASM_ROOT);
    const landmarker = await mp.FaceLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: FACE_LANDMARKER_MODEL,
        delegate: "GPU",
      },
      runningMode: "VIDEO",
      numFaces: 1,
      minFaceDetectionConfidence: 0.3,
      minFacePresenceConfidence: 0.3,
      minTrackingConfidence: 0.3,
      outputFacialTransformationMatrixes: true,
    });
    return landmarker as unknown as MediaPipeFaceLandmarkerLike;
  } catch {
    // Offline or WebGL unavailable -> fall back gracefully to local canvas analysis (still 100% on-device)
    return null;
  }
}

/**
 * Estimates vertical head pitch in degrees from either the 4x4 facial transformation matrix
 * or key facial landmarks (nose tip vs. eye midpoint and chin).
 */
export function estimatePitchDegrees(
  landmarks: Array<{ x: number; y: number; z?: number }>,
  matrixData?: number[]
): number {
  if (matrixData && matrixData.length >= 16) {
    // Rotation matrix row-major: R[2][1] = matrixData[9], R[2][2] = matrixData[10]
    const pitchRad = Math.atan2(matrixData[9], matrixData[10]);
    const deg = (pitchRad * 180) / Math.PI;
    if (Number.isFinite(deg)) {
      return Math.max(-85, Math.min(85, Math.round(deg)));
    }
  }
  // Fallback landmark geometry: left eye (33), right eye (263), nose tip (1), chin (152)
  const leftEye = landmarks[33];
  const rightEye = landmarks[263];
  const nose = landmarks[1];
  const chin = landmarks[152];
  if (leftEye && rightEye && nose && chin) {
    const eyeY = (leftEye.y + rightEye.y) / 2;
    const faceH = Math.max(0.001, chin.y - eyeY);
    const noseRatio = (nose.y - eyeY) / faceH; // ~0.42 neutral; higher = looking down; lower = looking up
    return Math.max(-85, Math.min(85, Math.round((0.42 - noseRatio) * 140)));
  }
  return 0;
}

/**
 * Detects whether a video frame is physically blocked/covered (pitch dark, closed shutter,
 * finger over lens, or flat solid-color virtual camera placeholder).
 */
export function isFrameBlocked(rgba: Uint8ClampedArray, width: number, height: number): boolean {
  const totalPixels = width * height;
  if (totalPixels === 0 || rgba.length < totalPixels * 4) return true;

  let sum = 0;
  const luma = new Float32Array(totalPixels);
  for (let i = 0, p = 0; p < totalPixels; i += 4, p++) {
    const y = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    luma[p] = y;
    sum += y;
  }
  const mean = sum / totalPixels;

  // Pitch dark / closed shutter / covered lens
  if (mean < 18) return true;

  let sqDiffSum = 0;
  let edgeSum = 0;
  let edgeCount = 0;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const idx = row * width + col;
      const diff = luma[idx] - mean;
      sqDiffSum += diff * diff;
      if (col + 1 < width) {
        edgeSum += Math.abs(luma[idx] - luma[idx + 1]);
        edgeCount++;
      }
      if (row + 1 < height) {
        edgeSum += Math.abs(luma[idx] - luma[idx + width]);
        edgeCount++;
      }
    }
  }

  const stdDev = Math.sqrt(sqDiffSum / totalPixels);
  const avgEdge = edgeCount > 0 ? edgeSum / edgeCount : 0;

  // Uniform flat color, blurred finger pressed against lens, or blank virtual camera placeholder
  return stdDev < 10 && avgEdge < 3.5;
}

/**
 * Manages a single local in-browser MediaPipe FaceLandmarker processing loop.
 * - Zero duplicate loops even across rapid camera switches.
 * - Enforces monotonic VIDEO timestamps so switching MediaStreams never throws.
 * - Zero video frames leave the browser.
 */
export class VisionProcessor {
  private readonly intervalMs: number;
  private readonly createLandmarkerFn: () => Promise<MediaPipeFaceLandmarkerLike | null>;

  private landmarker: MediaPipeFaceLandmarkerLike | null = null;
  private initPromise: Promise<MediaPipeFaceLandmarkerLike | null> | null = null;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private calibration: Calibration;
  private onReading: ((reading: VisionReading) => void) | null = null;
  private lastTimestampMs = 0;
  private disposed = false;

  // Lightweight local canvas fallback state (used only if MediaPipe WASM/model is offline)
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private prevLuma: Uint8ClampedArray | null = null;

  constructor(calibration: Calibration, options: VisionProcessorOptions = {}) {
    this.calibration = calibration;
    this.intervalMs = options.intervalMs ?? 500;
    this.createLandmarkerFn = options.createLandmarker ?? defaultCreateLandmarker;
  }

  public updateCalibration(calibration: Calibration): void {
    this.calibration = calibration;
  }

  public isRunning(): boolean {
    return this.timerId !== null;
  }

  private ensureLandmarker(): Promise<MediaPipeFaceLandmarkerLike | null> {
    if (this.landmarker) return Promise.resolve(this.landmarker);
    if (!this.initPromise) {
      this.initPromise = this.createLandmarkerFn()
        .then((lm) => {
          if (this.disposed) {
            lm?.close();
            return null;
          }
          this.landmarker = lm;
          return lm;
        })
        .catch(() => null);
    }
    return this.initPromise;
  }

  /**
   * Starts (or re-targets) the single processing loop against `videoEl`.
   * Calling start() again while running updates the target without spawning a second loop.
   */
  public start(videoEl: HTMLVideoElement, onReading: (reading: VisionReading) => void): void {
    if (this.disposed) return;
    this.videoEl = videoEl;
    this.onReading = onReading;
    this.prevLuma = null;
    void this.ensureLandmarker();

    if (this.timerId !== null) {
      return; // Single loop guarantee: reuse active loop cleanly
    }

    this.timerId = setInterval(() => {
      this.processFrame();
    }, this.intervalMs);
  }

  /** Resets transient frame delta state cleanly when the underlying camera stream switches. */
  public onStreamSwitched(): void {
    this.prevLuma = null;
  }

  public stop(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.prevLuma = null;
  }

  private checkVideoBlocked(video: HTMLVideoElement): boolean {
    if (typeof document === "undefined") return false;
    if (!this.fallbackCanvas) {
      this.fallbackCanvas = document.createElement("canvas");
      this.fallbackCanvas.width = 64;
      this.fallbackCanvas.height = 40;
    }
    const ctx = this.fallbackCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return false;
    try {
      ctx.drawImage(video, 0, 0, 64, 40);
      const { data } = ctx.getImageData(0, 0, 64, 40);
      return isFrameBlocked(data, 64, 40);
    } catch {
      return false;
    }
  }

  public processFrame(): VisionReading | null {
    const video = this.videoEl;
    if (this.disposed || !video || !this.onReading) return null;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }

    // Always reject dark/covered/flat-blocked camera lenses first before running detection
    if (this.checkVideoBlocked(video)) {
      const blockedReading: VisionReading = {
        present: false,
        blocked: true,
        confidence: 0,
        pitchDeg: null,
        faceArea: 0,
        posture: "blocked",
        engine: this.landmarker ? "mediapipe" : "local_fallback",
        cue: "Camera lens is blocked or covered — study timer paused",
      };
      this.onReading(blockedReading);
      return blockedReading;
    }

    let reading: VisionReading;
    if (this.landmarker) {
      reading = this.runMediaPipe(video);
    } else {
      reading = this.runLocalFallback(video);
    }
    this.onReading(reading);
    return reading;
  }

  private runMediaPipe(video: HTMLVideoElement): VisionReading {
    const now = typeof performance !== "undefined" ? Math.floor(performance.now()) : Date.now();
    const ts = Math.max(now, this.lastTimestampMs + 1);
    this.lastTimestampMs = ts;

    try {
      const result = this.landmarker!.detectForVideo(video, ts);
      const face = result.faceLandmarks?.[0];
      if (!face || face.length === 0) {
        return {
          present: false,
          blocked: false,
          confidence: 0,
          pitchDeg: null,
          faceArea: 0,
          posture: "absent",
          engine: "mediapipe",
          cue: "No face detected — study timer paused until you return",
        };
      }

      let minX = 1,
        maxX = 0,
        minY = 1,
        maxY = 0;
      for (const pt of face) {
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      const faceArea = Math.max(0, (maxX - minX) * (maxY - minY));
      const matrixData = result.facialTransformationMatrixes?.[0]?.data;
      const pitchDeg = estimatePitchDegrees(face, matrixData);
      const areaOk = faceArea >= this.calibration.face_area_min;
      const pitchOk =
        pitchDeg >= this.calibration.pitch_min_deg && pitchDeg <= this.calibration.pitch_max_deg;

      // Convert area & alignment into a stable 0..1 presence score
      const confidence = Math.min(1, Math.max(0.55, Math.min(faceArea * 6, 0.35) + (pitchOk ? 0.65 : 0.35)));
      const present = areaOk && confidence >= this.calibration.face_min_confidence && pitchOk;

      let posture: PostureStatus = "focused";
      let cue = `MediaPipe face & posture verified (pitch ${pitchDeg}°) — tracking study time`;
      if (!areaOk) {
        posture = "absent";
        cue = "Face too far from camera — move closer within frame";
      } else if (pitchDeg < this.calibration.pitch_min_deg) {
        posture = "looking_down";
        cue = `Head tilted down (${pitchDeg}°) outside calibrated range`;
      } else if (pitchDeg > this.calibration.pitch_max_deg) {
        posture = "looking_away";
        cue = `Looking up/away (${pitchDeg}°) outside calibrated range`;
      }

      return {
        present,
        blocked: false,
        confidence,
        pitchDeg,
        faceArea,
        posture,
        engine: "mediapipe",
        cue,
      };
    } catch {
      return this.runLocalFallback(video);
    }
  }

  private runLocalFallback(video: HTMLVideoElement): VisionReading {
    if (typeof document === "undefined") {
      return {
        present: false,
        blocked: false,
        confidence: 0,
        pitchDeg: null,
        faceArea: 0,
        posture: "absent",
        engine: "local_fallback",
        cue: "Waiting for local video frame...",
      };
    }
    if (!this.fallbackCanvas) {
      this.fallbackCanvas = document.createElement("canvas");
      this.fallbackCanvas.width = 64;
      this.fallbackCanvas.height = 40;
    }
    const ctx = this.fallbackCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      return {
        present: false,
        blocked: false,
        confidence: 0,
        pitchDeg: null,
        faceArea: 0,
        posture: "absent",
        engine: "local_fallback",
        cue: "Canvas context unavailable",
      };
    }

    ctx.drawImage(video, 0, 0, 64, 40);
    const { data } = ctx.getImageData(0, 0, 64, 40);
    const luma = new Uint8ClampedArray(64 * 40);
    let centerEnergy = 0;
    let skinPixels = 0;
    let motionDiff = 0;

    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      luma[p] = y;
      if (this.prevLuma) {
        motionDiff += Math.abs(y - this.prevLuma[p]);
      }
      const x = p % 64;
      const row = Math.floor(p / 64);
      if (x >= 16 && x <= 48 && row >= 6 && row <= 34) {
        centerEnergy += y > 22 && y < 240 ? 1 : 0;
        if (r > 75 && g > 40 && b > 25 && r > g && r > b && r - g > 10) {
          skinPixels++;
        }
      }
    }
    this.prevLuma = luma;

    const avgMotion = motionDiff / (64 * 40);
    const skinRatio = skinPixels / (33 * 29);
    const centerRatio = centerEnergy / (33 * 29);
    const confidence = Math.min(
      1,
      Math.max(0, skinRatio * 2.4 + Math.min(avgMotion / 18, 0.35) + centerRatio * 0.25)
    );
    const present = confidence >= this.calibration.face_min_confidence;

    return {
      present,
      blocked: false,
      confidence,
      pitchDeg: null,
      faceArea: skinRatio,
      posture: present ? "focused" : "absent",
      engine: "local_fallback",
      cue: present
        ? "Presence confirmed (local vision fallback) — tracking study time"
        : "No subject detected in frame — study timer pauses after confirm delay",
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.landmarker) {
      try {
        this.landmarker.close();
      } catch {
        // ignore
      }
      this.landmarker = null;
    }
    this.videoEl = null;
    this.onReading = null;
  }
}
