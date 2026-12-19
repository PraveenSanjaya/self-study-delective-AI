export type CameraConnectionStatus =
  | "Connected"
  | "Connecting"
  | "Disconnected"
  | "Permission Required"
  | "Camera Unavailable";

export type CameraPermissionState = "granted" | "prompt" | "denied" | "unknown";

export interface CameraDeviceInfo {
  deviceId: string;
  label: string;
  groupId: string;
  isDroidCam: boolean;
  isIntegrated: boolean;
}

export interface CameraStateSnapshot {
  status: CameraConnectionStatus;
  permission: CameraPermissionState;
  devices: CameraDeviceInfo[];
  selectedDeviceId: string;
  activeDeviceId: string;
  activeDeviceLabel: string;
  stream: MediaStream | null;
  error: string | null;
  isMuted: boolean;
}

export interface CameraManagerOptions {
  /** Delay (ms) after stopping tracks before requesting a new stream so Windows drivers release handles. */
  releaseDelayMs?: number;
  mediaDevices?: MediaDevices | null;
  permissions?: Permissions | null;
}

type Listener = (state: CameraStateSnapshot) => void;

const STORAGE_KEY = "ssda_preferred_camera_id";

function classifyDevice(dev: MediaDeviceInfo, index: number): CameraDeviceInfo {
  const rawLabel = dev.label?.trim() || "";
  const lower = rawLabel.toLowerCase();
  const isDroidCam = lower.includes("droidcam");
  const isIntegrated =
    !isDroidCam &&
    (lower.includes("integrated") ||
      lower.includes("sunplus") ||
      lower.includes("built-in") ||
      lower.includes("webcam"));
  return {
    deviceId: dev.deviceId,
    label: rawLabel || `Camera ${index + 1}`,
    groupId: dev.groupId || "",
    isDroidCam,
    isIntegrated,
  };
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors
    }
  }
}

function wait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CameraManager {
  private readonly releaseDelayMs: number;
  private readonly mediaDevices: MediaDevices | null;
  private readonly permissions: Permissions | null;
  private readonly listeners = new Set<Listener>();

  private state: CameraStateSnapshot;
  private requestSeq = 0;
  private disposed = false;
  private activeVideoEl: HTMLVideoElement | null = null;
  private trackedVideoTrack: MediaStreamTrack | null = null;
  private permissionStatus: PermissionStatus | null = null;

  constructor(options: CameraManagerOptions = {}) {
    this.releaseDelayMs = options.releaseDelayMs ?? 160;
    this.mediaDevices =
      options.mediaDevices !== undefined
        ? options.mediaDevices
        : typeof navigator !== "undefined"
          ? navigator.mediaDevices ?? null
          : null;
    this.permissions =
      options.permissions !== undefined
        ? options.permissions
        : typeof navigator !== "undefined"
          ? navigator.permissions ?? null
          : null;

    let savedId = "";
    try {
      savedId = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) || "" : "";
    } catch {
      savedId = "";
    }

    this.state = {
      status: "Disconnected",
      permission: "unknown",
      devices: [],
      selectedDeviceId: savedId,
      activeDeviceId: "",
      activeDeviceLabel: "",
      stream: null,
      error: null,
      isMuted: false,
    };

    if (this.mediaDevices?.addEventListener) {
      this.mediaDevices.addEventListener("devicechange", this.handleDeviceChange);
    }
    void this.initPermissionWatcher();
  }

  public getState(): CameraStateSnapshot {
    return { ...this.state, devices: [...this.state.devices] };
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const l of this.listeners) {
      l(snap);
    }
  }

  private updateState(patch: Partial<CameraStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  public attachVideoElement(video: HTMLVideoElement | null): void {
    this.activeVideoEl = video;
    if (video) {
      video.srcObject = this.state.stream;
      if (this.state.stream) {
        void video.play().catch(() => undefined);
      }
    }
  }

  public selectDeviceId(deviceId: string): void {
    try {
      if (typeof localStorage !== "undefined") {
        if (deviceId) localStorage.setItem(STORAGE_KEY, deviceId);
        else localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage failures
    }
    this.updateState({ selectedDeviceId: deviceId });
  }

  private async initPermissionWatcher(): Promise<void> {
    if (!this.permissions?.query) return;
    try {
      const status = await this.permissions.query({ name: "camera" as PermissionName });
      if (this.disposed) return;
      this.permissionStatus = status;
      this.applyPermissionState(status.state);
      status.addEventListener?.("change", this.handlePermissionChange);
    } catch {
      // Firefox / unsupported permissions API
    }
  }

  private handlePermissionChange = (): void => {
    if (!this.permissionStatus || this.disposed) return;
    this.applyPermissionState(this.permissionStatus.state);
  };

  private applyPermissionState(perm: PermissionState): void {
    const mapped: CameraPermissionState =
      perm === "granted" || perm === "prompt" || perm === "denied" ? perm : "unknown";
    const patch: Partial<CameraStateSnapshot> = { permission: mapped };
    if (mapped === "denied" && this.state.status !== "Connected") {
      patch.status = "Permission Required";
      patch.error =
        "Camera permission is denied in your browser. Click the camera icon in the address bar and choose Allow.";
    }
    this.updateState(patch);
  }

  private handleDeviceChange = (): void => {
    if (this.disposed) return;
    void this.refreshDevices().then((devices) => {
      if (this.disposed) return;
      // Check if currently active camera vanished from the system (e.g. USB unplug / virtual driver stop)
      if (
        this.state.status === "Connected" &&
        this.state.activeDeviceId &&
        devices.length > 0 &&
        !devices.some((d) => d.deviceId === this.state.activeDeviceId)
      ) {
        this.handleUnexpectedDisconnect("Active camera was disconnected from Windows.");
      }
    });
  };

  public async refreshDevices(): Promise<CameraDeviceInfo[]> {
    if (!this.mediaDevices?.enumerateDevices) {
      this.updateState({ devices: [] });
      return [];
    }
    try {
      const all = await this.mediaDevices.enumerateDevices();
      if (this.disposed) return [];
      const videos = all
        .filter((d) => d.kind === "videoinput")
        .map((d, idx) => classifyDevice(d, idx));

      // Keep selectedDeviceId only if empty or still present (when labels/ids exist)
      let nextSelected = this.state.selectedDeviceId;
      if (
        nextSelected &&
        videos.length > 0 &&
        videos.every((v) => v.deviceId !== "") &&
        !videos.some((v) => v.deviceId === nextSelected)
      ) {
        nextSelected = "";
      }

      this.updateState({ devices: videos, selectedDeviceId: nextSelected });
      return videos;
    } catch {
      return this.state.devices;
    }
  }

  private detachTrackListeners(): void {
    if (!this.trackedVideoTrack) return;
    this.trackedVideoTrack.removeEventListener("ended", this.handleTrackEnded);
    this.trackedVideoTrack.removeEventListener("mute", this.handleTrackMuted);
    this.trackedVideoTrack.removeEventListener("unmute", this.handleTrackUnmuted);
    this.trackedVideoTrack = null;
  }

  private attachTrackListeners(track: MediaStreamTrack): void {
    this.detachTrackListeners();
    this.trackedVideoTrack = track;
    track.addEventListener("ended", this.handleTrackEnded);
    track.addEventListener("mute", this.handleTrackMuted);
    track.addEventListener("unmute", this.handleTrackUnmuted);
  }

  private handleTrackEnded = (): void => {
    if (this.disposed) return;
    const isDroid = this.state.activeDeviceLabel.toLowerCase().includes("droidcam");
    const msg = isDroid
      ? "DroidCam video stream disconnected. Check that the DroidCam app on your phone and the DroidCam Windows Client are connected on the same Wi-Fi network, then click Reconnect Camera."
      : "Camera stream stopped unexpectedly. Check the camera connection or privacy shutter, then click Reconnect Camera.";
    this.handleUnexpectedDisconnect(msg);
  };

  private handleTrackMuted = (): void => {
    if (this.disposed || this.state.status !== "Connected") return;
    const isDroid = this.state.activeDeviceLabel.toLowerCase().includes("droidcam");
    this.updateState({
      isMuted: true,
      error: isDroid
        ? "DroidCam feed paused or lost signal. Check your phone's Wi-Fi connection and DroidCam Client."
        : "Camera video track is temporarily muted (no frames arriving).",
    });
  };

  private handleTrackUnmuted = (): void => {
    if (this.disposed || this.state.status !== "Connected") return;
    this.updateState({ isMuted: false, error: null });
  };

  private handleUnexpectedDisconnect(message: string): void {
    this.requestSeq += 1;
    this.detachTrackListeners();
    stopStreamTracks(this.state.stream);
    if (this.activeVideoEl) {
      this.activeVideoEl.srcObject = null;
    }
    this.updateState({
      status: "Camera Unavailable",
      stream: null,
      isMuted: false,
      error: message,
    });
  }

  private releaseActiveStreamOnly(): void {
    this.detachTrackListeners();
    if (this.activeVideoEl) {
      this.activeVideoEl.srcObject = null;
    }
    stopStreamTracks(this.state.stream);
  }

  /**
   * Stops any active camera stream and cancels any pending getUserMedia() request.
   */
  public stop(): void {
    this.requestSeq += 1;
    this.releaseActiveStreamOnly();
    this.updateState({
      status: "Disconnected",
      stream: null,
      activeDeviceId: "",
      activeDeviceLabel: "",
      isMuted: false,
      error: null,
    });
  }

  /**
   * Starts the specified camera (or currently selected camera / browser default).
   * Concurrency-safe: cancels any earlier in-flight request and stops any prior stream first.
   */
  public async start(requestedDeviceId?: string): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.mediaDevices?.getUserMedia) {
      this.updateState({
        status: "Camera Unavailable",
        error: "Browser MediaDevices API is unavailable in this environment.",
      });
      return false;
    }

    const mySeq = ++this.requestSeq;
    const targetDeviceId =
      requestedDeviceId !== undefined ? requestedDeviceId : this.state.selectedDeviceId;

    if (requestedDeviceId !== undefined) {
      this.selectDeviceId(requestedDeviceId);
    }

    const hadStream = Boolean(this.state.stream);
    this.releaseActiveStreamOnly();
    this.updateState({
      status: "Connecting",
      stream: null,
      isMuted: false,
      error: null,
    });

    // Give Windows DirectShow / MediaFoundation drivers a brief window to release the device handle
    if (hadStream && this.releaseDelayMs > 0) {
      await wait(this.releaseDelayMs);
      if (this.disposed || mySeq !== this.requestSeq) return false;
    }

    // Build targeted constraint attempts ONLY for the chosen camera (never cycle other cameras)
    const attempts: MediaStreamConstraints[] = targetDeviceId
      ? [
          {
            video: {
              deviceId: { exact: targetDeviceId },
              width: { ideal: 640 },
              height: { ideal: 480 },
            },
            audio: false,
          },
          { video: { deviceId: { exact: targetDeviceId } }, audio: false },
        ]
      : [
          { video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
          { video: true, audio: false },
        ];

    let stream: MediaStream | null = null;
    let lastError: unknown = null;

    for (const constraints of attempts) {
      if (this.disposed || mySeq !== this.requestSeq) return false;
      try {
        stream = await this.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastError = err;
        const name = err instanceof DOMException ? err.name : (err as Error)?.name || "";
        // Only retry simplified constraints for OverconstrainedError or generic constraint mismatch
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "NotFoundError") {
          break;
        }
      }
    }

    // Check if another start/switch/stop superseded this call while getUserMedia was pending!
    if (this.disposed || mySeq !== this.requestSeq) {
      stopStreamTracks(stream);
      return false;
    }

    if (!stream) {
      this.handleStartError(lastError, targetDeviceId);
      return false;
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState === "ended") {
      stopStreamTracks(stream);
      this.updateState({
        status: "Camera Unavailable",
        stream: null,
        error: "Camera opened without an active video track. Click Reconnect Camera to retry.",
      });
      return false;
    }

    // Refresh device list now that permission is granted so human-readable labels populate
    const devices = await this.refreshDevices();
    if (this.disposed || mySeq !== this.requestSeq) {
      stopStreamTracks(stream);
      return false;
    }

    const settings = videoTrack.getSettings?.() ?? {};
    const resolvedId = settings.deviceId || targetDeviceId || "";
    const matchedDevice = devices.find((d) => d.deviceId === resolvedId);
    const resolvedLabel =
      matchedDevice?.label || videoTrack.label || (resolvedId ? "Selected Camera" : "Default Camera");

    this.attachTrackListeners(videoTrack);

    if (this.activeVideoEl) {
      this.activeVideoEl.srcObject = stream;
      try {
        await this.activeVideoEl.play();
      } catch {
        // Autoplay policy or headless jsdom — stream is still attached
      }
    }

    if (resolvedId) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(STORAGE_KEY, resolvedId);
        }
      } catch {
        // ignore
      }
    }

    this.updateState({
      status: "Connected",
      permission: "granted",
      selectedDeviceId: resolvedId || targetDeviceId,
      activeDeviceId: resolvedId,
      activeDeviceLabel: resolvedLabel,
      stream,
      isMuted: Boolean(videoTrack.muted),
      error: null,
    });
    return true;
  }

  /**
   * Cleanly switches to another camera deviceId without refreshing the page.
   */
  public async switchCamera(deviceId: string): Promise<boolean> {
    return this.start(deviceId);
  }

  /**
   * Cycles to the next available video input device (e.g., Integrated Camera <-> DroidCam Video).
   */
  public async switchToNextCamera(): Promise<boolean> {
    const devices = await this.refreshDevices();
    if (devices.length === 0) {
      this.updateState({
        status: "Camera Unavailable",
        error: "No camera devices were detected by your browser.",
      });
      return false;
    }
    const currentId = this.state.activeDeviceId || this.state.selectedDeviceId;
    const currentIdx = devices.findIndex((d) => d.deviceId === currentId);
    const nextDevice = devices[(currentIdx + 1) % devices.length];
    return this.start(nextDevice.deviceId);
  }

  /**
   * Reconnects the currently selected camera (useful after Wi-Fi drops or driver resets).
   */
  public async reconnect(): Promise<boolean> {
    await this.refreshDevices();
    return this.start(this.state.selectedDeviceId);
  }

  private handleStartError(err: unknown, targetDeviceId: string): void {
    const name = err instanceof DOMException ? err.name : (err as Error)?.name || "";
    const targetInfo = this.state.devices.find((d) => d.deviceId === targetDeviceId);
    const isDroidCam = Boolean(targetInfo?.isDroidCam);

    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      this.updateState({
        status: "Permission Required",
        permission: "denied",
        stream: null,
        error:
          "Camera access was denied. Click the camera/lock icon in your browser's address bar, allow Camera access, and click Reconnect Camera.",
      });
      return;
    }

    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      this.updateState({
        status: "Camera Unavailable",
        stream: null,
        error: isDroidCam
          ? "DroidCam Video virtual camera was not found. Make sure the DroidCam Windows Client is running and connected to your phone."
          : "Selected camera was not found. Check your webcam connection or switch to another camera.",
      });
      return;
    }

    if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
      this.updateState({
        status: "Camera Unavailable",
        stream: null,
        error: isDroidCam
          ? "Could not start DroidCam Video. Verify the DroidCam app on your phone is open, connected in the DroidCam Windows Client over Wi-Fi/USB, and not in use by another app — then click Reconnect Camera."
          : "Could not start the selected camera (device busy or hardware blocked). Close other apps/tabs using the webcam, check your laptop's physical camera E-Shutter switch, or switch to DroidCam Video.",
      });
      return;
    }

    const fallbackMsg = err instanceof Error ? err.message : "Could not start camera.";
    this.updateState({
      status: "Camera Unavailable",
      stream: null,
      error: fallbackMsg,
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.requestSeq += 1;
    this.releaseActiveStreamOnly();
    if (this.mediaDevices?.removeEventListener) {
      this.mediaDevices.removeEventListener("devicechange", this.handleDeviceChange);
    }
    if (this.permissionStatus?.removeEventListener) {
      this.permissionStatus.removeEventListener("change", this.handlePermissionChange);
    }
    this.listeners.clear();
  }
}
