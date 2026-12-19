import { describe, expect, it, vi } from "vitest";
import type { Calibration } from "../../../types/api";
import { CameraManager } from "../cameraManager";
import { isFrameBlocked, VisionProcessor } from "../../vision/mediapipeProcessor";

const DEFAULT_CALIBRATION: Calibration = {
  device_label: "",
  mirrored: true,
  face_min_confidence: 0.5,
  body_min_confidence: 0.5,
  pitch_min_deg: -45,
  pitch_max_deg: 30,
  face_area_min: 0.01,
};

interface TestTrack extends MediaStreamTrack {
  _triggerEnded: () => void;
  _triggerMute: () => void;
  _stopped: boolean;
}

function createTestTrack(deviceId: string, label: string): TestTrack {
  const listeners = new Map<string, Set<EventListener>>();
  const track = {
    kind: "video",
    label,
    readyState: "live",
    muted: false,
    _stopped: false,
    stop: vi.fn(() => {
      track.readyState = "ended";
      track._stopped = true;
    }),
    getSettings: () => ({ deviceId, width: 640, height: 480 }),
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    _triggerEnded: () => {
      track.readyState = "ended";
      for (const fn of listeners.get("ended") ?? []) fn(new Event("ended"));
    },
    _triggerMute: () => {
      track.muted = true;
      for (const fn of listeners.get("mute") ?? []) fn(new Event("mute"));
    },
  };
  return track as unknown as TestTrack;
}

function createTestStream(track: TestTrack): MediaStream {
  return {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
}

function createFakeMediaDevices(initialDevices: Array<{ deviceId: string; label: string }>) {
  let devices = initialDevices.map(
    (d, i) =>
      ({
        deviceId: d.deviceId,
        label: d.label,
        kind: "videoinput",
        groupId: `grp-${i}`,
      }) as MediaDeviceInfo
  );
  const createdTracks: TestTrack[] = [];
  const deviceChangeListeners = new Set<EventListener>();
  let customGetUserMedia:
    | ((c: MediaStreamConstraints) => Promise<MediaStream>)
    | null = null;

  const mediaDevices = {
    enumerateDevices: vi.fn(async () => devices),
    getUserMedia: vi.fn(async (constraints: MediaStreamConstraints) => {
      if (customGetUserMedia) {
        return customGetUserMedia(constraints);
      }
      const video = constraints.video;
      let requestedId = devices[0]?.deviceId ?? "";
      if (typeof video === "object" && video?.deviceId) {
        const dId = video.deviceId as { exact?: string };
        requestedId = dId.exact || requestedId;
      }
      const dev = devices.find((d) => d.deviceId === requestedId);
      if (!dev) {
        throw new DOMException("Requested device not found", "NotFoundError");
      }
      const track = createTestTrack(dev.deviceId, dev.label);
      createdTracks.push(track);
      return createTestStream(track);
    }),
    addEventListener: (type: string, fn: EventListener) => {
      if (type === "devicechange") deviceChangeListeners.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      if (type === "devicechange") deviceChangeListeners.delete(fn);
    },
  } as unknown as MediaDevices;

  return {
    mediaDevices,
    createdTracks,
    setDevices: (next: Array<{ deviceId: string; label: string }>) => {
      devices = next.map(
        (d, i) =>
          ({
            deviceId: d.deviceId,
            label: d.label,
            kind: "videoinput",
            groupId: `grp-${i}`,
          }) as MediaDeviceInfo
      );
      for (const fn of deviceChangeListeners) fn(new Event("devicechange"));
    },
    setGetUserMedia: (fn: ((c: MediaStreamConstraints) => Promise<MediaStream>) | null) => {
      customGetUserMedia = fn;
    },
  };
}

describe("CameraManager & MediaPipe VisionProcessor (10 reliability scenarios)", () => {
  const INTEGRATED = { deviceId: "dev-sunplus-1", label: "Integrated Camera (SunplusIT)" };
  const DROIDCAM = { deviceId: "dev-droidcam-2", label: "DroidCam Video" };

  it("1. Integrated Camera starts normally and reports Connected + active label", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    const ok = await manager.start(INTEGRATED.deviceId);
    expect(ok).toBe(true);
    const st = manager.getState();
    expect(st.status).toBe("Connected");
    expect(st.activeDeviceId).toBe(INTEGRATED.deviceId);
    expect(st.activeDeviceLabel).toBe(INTEGRATED.label);
    expect(st.devices).toHaveLength(2);
    expect(st.devices[0].isIntegrated).toBe(true);
    expect(st.devices[1].isDroidCam).toBe(true);
    manager.dispose();
  });

  it("2. DroidCam Video works normally via MediaDevices API deviceId", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    const ok = await manager.start(DROIDCAM.deviceId);
    expect(ok).toBe(true);
    const st = manager.getState();
    expect(st.status).toBe("Connected");
    expect(st.activeDeviceId).toBe(DROIDCAM.deviceId);
    expect(st.activeDeviceLabel).toBe("DroidCam Video");
    manager.dispose();
  });

  it("3 & 4. Switch Integrated -> DroidCam -> Integrated stops prior stream before opening next", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    await manager.start(INTEGRATED.deviceId);
    const track1 = fake.createdTracks[0];
    expect(track1._stopped).toBe(false);

    // Switch Integrated -> DroidCam
    const switchedToDroid = await manager.switchCamera(DROIDCAM.deviceId);
    expect(switchedToDroid).toBe(true);
    expect(track1._stopped).toBe(true);
    expect(manager.getState().activeDeviceLabel).toBe("DroidCam Video");

    const track2 = fake.createdTracks[1];
    expect(track2._stopped).toBe(false);

    // Switch DroidCam -> Integrated
    const switchedBack = await manager.switchCamera(INTEGRATED.deviceId);
    expect(switchedBack).toBe(true);
    expect(track2._stopped).toBe(true);
    expect(manager.getState().activeDeviceLabel).toBe(INTEGRATED.label);

    // Only the final track is still live
    const liveTracks = fake.createdTracks.filter((t) => !t._stopped);
    expect(liveTracks).toHaveLength(1);
    manager.dispose();
  });

  it("5. DroidCam disconnects from Wi-Fi -> Camera Unavailable with troubleshooting & clean reconnect", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    await manager.start(DROIDCAM.deviceId);
    const droidTrack = fake.createdTracks[0];

    // Simulate Wi-Fi drop ending the virtual camera video track
    droidTrack._triggerEnded();
    const disconnected = manager.getState();
    expect(disconnected.status).toBe("Camera Unavailable");
    expect(disconnected.stream).toBeNull();
    expect(disconnected.error).toMatch(/DroidCam/i);
    expect(disconnected.error).toMatch(/Wi-Fi/i);

    // Reconnect once Wi-Fi returns
    const reconnected = await manager.reconnect();
    expect(reconnected).toBe(true);
    expect(manager.getState().status).toBe("Connected");
    expect(manager.getState().activeDeviceId).toBe(DROIDCAM.deviceId);
    manager.dispose();
  });

  it("6. Phone camera unavailable (NotReadableError) -> Camera Unavailable without hopping cameras", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    fake.setGetUserMedia(async () => {
      throw new DOMException("Could not start video source", "NotReadableError");
    });
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });
    await manager.refreshDevices();

    const ok = await manager.start(DROIDCAM.deviceId);
    expect(ok).toBe(false);
    const st = manager.getState();
    expect(st.status).toBe("Camera Unavailable");
    expect(st.activeDeviceId).toBe("");
    expect(st.error).toMatch(/DroidCam/i);
    // Must only target DROIDCAM constraints, never silently request INTEGRATED
    const calls = (fake.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mock.calls;
    for (const [constraint] of calls) {
      expect(JSON.stringify(constraint)).toContain(DROIDCAM.deviceId);
    }
    manager.dispose();
  });

  it("7. Camera permissions denied -> Permission Required with no infinite retries", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    fake.setGetUserMedia(async () => {
      throw new DOMException("Permission denied", "NotAllowedError");
    });
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    const ok = await manager.start(INTEGRATED.deviceId);
    expect(ok).toBe(false);
    const st = manager.getState();
    expect(st.status).toBe("Permission Required");
    expect(st.permission).toBe("denied");
    expect(st.error).toMatch(/denied/i);
    expect(fake.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("8. Rapid concurrent camera switches never create multiple active streams", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    let resolveFirst!: (s: MediaStream) => void;
    let callCount = 0;

    fake.setGetUserMedia(async (constraints) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<MediaStream>((resolve) => {
          resolveFirst = resolve;
        });
      }
      const video = constraints.video as { deviceId?: { exact?: string } };
      const id = video?.deviceId?.exact || DROIDCAM.deviceId;
      const track = createTestTrack(id, id === DROIDCAM.deviceId ? DROIDCAM.label : INTEGRATED.label);
      fake.createdTracks.push(track);
      return createTestStream(track);
    });

    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });

    // Start Integrated (stays pending), then immediately switch to DroidCam
    const p1 = manager.start(INTEGRATED.deviceId);
    const p2 = manager.switchCamera(DROIDCAM.deviceId);

    // Resolve the stale first request AFTER the second request already started
    const staleTrack = createTestTrack(INTEGRATED.deviceId, INTEGRATED.label);
    fake.createdTracks.push(staleTrack);
    resolveFirst(createTestStream(staleTrack));

    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe(false);
    expect(ok2).toBe(true);
    expect(staleTrack._stopped).toBe(true);

    const liveTracks = fake.createdTracks.filter((t) => !t._stopped);
    expect(liveTracks).toHaveLength(1);
    expect(liveTracks[0].label).toBe("DroidCam Video");
    manager.dispose();
  });

  it("9. MediaPipe VisionProcessor continues tracking cleanly after camera switches with single loop", async () => {
    const detectTimestamps: number[] = [];
    const closeSpy = vi.fn();

    // Generate synthetic 478-landmark centered face
    const faceLandmarks = Array.from({ length: 478 }, (_, idx) => {
      if (idx === 33) return { x: 0.42, y: 0.35 };
      if (idx === 263) return { x: 0.58, y: 0.35 };
      if (idx === 1) return { x: 0.5, y: 0.48 };
      if (idx === 152) return { x: 0.5, y: 0.68 };
      return { x: 0.38 + (idx % 10) * 0.025, y: 0.3 + Math.floor(idx / 50) * 0.04 };
    });

    const fakeLandmarker = {
      detectForVideo: vi.fn((_video: HTMLVideoElement, ts: number) => {
        detectTimestamps.push(ts);
        return { faceLandmarks: [faceLandmarks] };
      }),
      close: closeSpy,
    };

    const processor = new VisionProcessor(DEFAULT_CALIBRATION, {
      intervalMs: 5000, // manual processFrame calls for deterministic test
      createLandmarker: async () => fakeLandmarker,
    });

    const videoEl = { readyState: 4, videoWidth: 640, videoHeight: 480 } as HTMLVideoElement;
    const readings: Array<{ present: boolean; engine: string }> = [];

    processor.start(videoEl, (r) => readings.push({ present: r.present, engine: r.engine }));
    await Promise.resolve(); // allow landmarker promise to settle
    await Promise.resolve();

    const r1 = processor.processFrame();
    expect(r1?.present).toBe(true);
    expect(r1?.engine).toBe("mediapipe");

    // Simulate switching camera: re-calling start() + onStreamSwitched() must keep 1 loop & monotonic timestamps
    processor.onStreamSwitched();
    processor.start(videoEl, (r) => readings.push({ present: r.present, engine: r.engine }));
    const r2 = processor.processFrame();
    expect(r2?.present).toBe(true);
    expect(r2?.engine).toBe("mediapipe");
    expect(detectTimestamps[1]).toBeGreaterThan(detectTimestamps[0]);

    processor.dispose();
    expect(processor.isRunning()).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("10. Closing Focus Studio (dispose) releases active camera tracks and cancels pending streams", async () => {
    const fake = createFakeMediaDevices([INTEGRATED, DROIDCAM]);
    const manager = new CameraManager({ releaseDelayMs: 0, mediaDevices: fake.mediaDevices, permissions: null });
    const videoEl = { srcObject: null, play: vi.fn(async () => undefined) } as unknown as HTMLVideoElement;
    manager.attachVideoElement(videoEl);

    await manager.start(INTEGRATED.deviceId);
    expect(fake.createdTracks[0]._stopped).toBe(false);
    expect(videoEl.srcObject).not.toBeNull();

    manager.dispose();
    expect(fake.createdTracks[0]._stopped).toBe(true);
    expect(videoEl.srcObject).toBeNull();
  });

  it("11. Detects blocked/covered/dark camera frames and allows normal high-contrast frames", () => {
    const w = 16;
    const h = 10;
    const total = w * h * 4;

    // Pitch dark frame (covered lens / closed E-Shutter)
    const dark = new Uint8ClampedArray(total);
    for (let i = 0; i < total; i += 4) {
      dark[i] = 4;
      dark[i + 1] = 4;
      dark[i + 2] = 4;
      dark[i + 3] = 255;
    }
    expect(isFrameBlocked(dark, w, h)).toBe(true);

    // Uniform warm reddish frame (finger pressed directly over lens)
    const finger = new Uint8ClampedArray(total);
    for (let i = 0; i < total; i += 4) {
      finger[i] = 140;
      finger[i + 1] = 62;
      finger[i + 2] = 52;
      finger[i + 3] = 255;
    }
    expect(isFrameBlocked(finger, w, h)).toBe(true);

    // Normal lit scene with clear edges/contrast (face & room)
    const normal = new Uint8ClampedArray(total);
    for (let p = 0; p < w * h; p++) {
      const bright = p % 2 === 0 ? 210 : 45;
      normal[p * 4] = bright;
      normal[p * 4 + 1] = bright;
      normal[p * 4 + 2] = bright;
      normal[p * 4 + 3] = 255;
    }
    expect(isFrameBlocked(normal, w, h)).toBe(false);
  });
});
