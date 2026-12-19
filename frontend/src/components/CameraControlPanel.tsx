import { RefObject } from "react";
import {
  AlertCircle,
  ArrowLeftRight,
  Camera,
  CameraOff,
  RefreshCw,
  ShieldCheck,
  Wifi,
} from "lucide-react";
import type {
  CameraConnectionStatus,
  CameraStateSnapshot,
} from "../core/camera/cameraManager";
import type { VisionReading } from "../core/vision/mediapipeProcessor";
import type { Calibration, Preferences } from "../types/api";

interface CameraControlPanelProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  cameraState: CameraStateSnapshot;
  vision: VisionReading | null;
  calibration: Calibration;
  preferences: Preferences;
  autoDetect: boolean;
  onToggleAutoDetect: (enabled: boolean) => void;
  onEnableCamera: () => void;
  onStopCamera: () => void;
  onSelectCamera: (deviceId: string) => void;
  onSwitchNextCamera: () => void;
  onReconnectCamera: () => void;
}

function statusTone(status: CameraConnectionStatus): string {
  switch (status) {
    case "Connected":
      return "study";
    case "Connecting":
      return "break";
    case "Permission Required":
      return "away";
    case "Camera Unavailable":
      return "danger";
    default:
      return "neutral";
  }
}

function formatPermissionLabel(perm: CameraStateSnapshot["permission"]): string {
  switch (perm) {
    case "granted":
      return "Granted";
    case "denied":
      return "Denied";
    case "prompt":
      return "Prompt";
    default:
      return "Unknown";
  }
}

export function CameraControlPanel({
  videoRef,
  cameraState,
  vision,
  calibration,
  preferences,
  autoDetect,
  onToggleAutoDetect,
  onEnableCamera,
  onStopCamera,
  onSelectCamera,
  onSwitchNextCamera,
  onReconnectCamera,
}: CameraControlPanelProps) {
  const isConnected = cameraState.status === "Connected";
  const isConnecting = cameraState.status === "Connecting";
  const confidencePct = Math.round((vision?.confidence ?? 0) * 100);
  const thresholdPct = Math.round(calibration.face_min_confidence * 100);
  const droidCamDetected = cameraState.devices.some((d) => d.isDroidCam);

  return (
    <div className="card">
      <div className="row-between" style={{ marginBottom: 10 }}>
        <div className="card-title" style={{ margin: 0 }}>
          <Camera size={16} /> On-Device Presence Monitor
        </div>
        <span className={`badge ${statusTone(cameraState.status)}`} data-testid="camera-status-badge">
          <span className="dot" />
          {cameraState.status}
        </span>
      </div>

      {/* Active Camera Name & Permission Status */}
      <div
        className="row-between"
        style={{
          fontSize: 12,
          color: "var(--text-muted)",
          marginBottom: 10,
          gap: 8,
        }}
      >
        <span>
          Active:{" "}
          <strong style={{ color: "var(--text)" }} data-testid="active-camera-name">
            {isConnected && cameraState.activeDeviceLabel
              ? cameraState.activeDeviceLabel
              : "None"}
          </strong>
        </span>
        <span className="row" style={{ gap: 5 }}>
          <ShieldCheck size={13} style={{ color: "var(--study)" }} />
          <span>Permission: {formatPermissionLabel(cameraState.permission)}</span>
        </span>
      </div>

      {/* Live Camera Preview */}
      <div className="camera-frame">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`camera-video ${calibration.mirrored ? "mirrored" : ""}`}
          style={{ display: isConnected ? "block" : "none" }}
        />
        {!isConnected && (
          <div style={{ textAlign: "center", padding: 20 }}>
            <Camera size={30} style={{ opacity: 0.65, marginBottom: 8 }} />
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>
              {isConnecting ? "Connecting to Camera..." : cameraState.status}
            </div>
            <div style={{ fontSize: 12, opacity: 0.72, marginTop: 4 }}>
              An active, unblocked camera is required to track study time. Select Integrated Camera
              or DroidCam Video below — all MediaPipe processing runs 100% locally in your browser.
            </div>
          </div>
        )}
        {isConnected && (
          <div className="camera-overlay">
            <span className="camera-pill">
              {cameraState.isMuted
                ? "Feed Paused / Muted"
                : vision?.blocked
                  ? "Camera Lens Blocked — Paused"
                  : vision?.present
                    ? "Present & Studying"
                    : "Away / No Face Detected"}{" "}
              · {confidencePct}%
            </span>
            <span className="camera-pill" style={{ alignSelf: "flex-end" }}>
              {vision?.engine === "mediapipe" ? "MediaPipe" : "Local Vision"}
              {vision?.pitchDeg != null ? ` · Pitch ${vision.pitchDeg}°` : ""} ·{" "}
              {autoDetect ? "Auto-Track ON" : "Auto-Track OFF"}
            </span>
          </div>
        )}
      </div>

      {/* Camera Device Selector + Action Buttons */}
      <div className="stack" style={{ marginTop: 12, gap: 10 }}>
        <div className="field">
          <label htmlFor="camera-device-select">
            Camera Device ({cameraState.devices.length} detected)
          </label>
          <select
            id="camera-device-select"
            className="select"
            disabled={isConnecting}
            value={cameraState.selectedDeviceId}
            onChange={(e) => onSelectCamera(e.target.value)}
          >
            <option value="">Default System Camera</option>
            {cameraState.devices.map((dev) => (
              <option key={dev.deviceId || dev.label} value={dev.deviceId}>
                {dev.label}
                {dev.isDroidCam ? " (Phone / Virtual)" : dev.isIntegrated ? " (Laptop)" : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="row" style={{ gap: 8 }}>
          {isConnected ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onStopCamera}
              disabled={isConnecting}
            >
              <CameraOff size={14} /> Stop Camera
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onEnableCamera}
              disabled={isConnecting}
            >
              <Camera size={14} /> {isConnecting ? "Connecting..." : "Enable Camera"}
            </button>
          )}

          <button
            type="button"
            className="btn btn-sm"
            onClick={onSwitchNextCamera}
            disabled={isConnecting || cameraState.devices.length < 2}
            title={
              cameraState.devices.length < 2
                ? "Connect at least two cameras (e.g., Integrated Camera + DroidCam Video) to switch"
                : "Switch to the next available camera without ending your study session"
            }
          >
            <ArrowLeftRight size={14} /> Switch Camera
          </button>

          <button
            type="button"
            className="btn btn-sm"
            onClick={onReconnectCamera}
            disabled={isConnecting}
            title="Reconnect the selected camera"
          >
            <RefreshCw size={14} /> Reconnect Camera
          </button>
        </div>

        {/* DroidCam Tip (when virtual driver is available or troubleshooting) */}
        <div
          className="row"
          style={{
            fontSize: 11.5,
            color: "var(--text-muted)",
            gap: 6,
          }}
        >
          <Wifi size={13} style={{ flexShrink: 0, color: droidCamDetected ? "var(--study)" : undefined }} />
          <span>
            {droidCamDetected
              ? "DroidCam virtual camera detected — select 'DroidCam Video' above to use your phone via MediaDevices."
              : "Using DroidCam? Start the DroidCam Windows Client and connect your phone so 'DroidCam Video' appears here."}
          </span>
        </div>

        {/* Camera Error Banner */}
        {cameraState.error && (
          <div className="alert warn" style={{ flexDirection: "column", gap: 8 }}>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{cameraState.error}</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onReconnectCamera}
                disabled={isConnecting}
              >
                <RefreshCw size={13} /> Retry Connection
              </button>
              {cameraState.devices.length >= 2 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onSwitchNextCamera}
                  disabled={isConnecting}
                >
                  <ArrowLeftRight size={13} /> Try Other Camera
                </button>
              )}
            </div>
          </div>
        )}

        {/* Presence Confidence Meter */}
        <div>
          <div className="row-between" style={{ fontSize: 12, marginBottom: 5 }}>
            <span style={{ color: "var(--text-muted)" }}>
              Presence Confidence (Threshold {thresholdPct}%)
            </span>
            <span className="mono">{confidencePct}%</span>
          </div>
          <div className="meter-track">
            <div
              className="meter-fill"
              style={{
                width: `${confidencePct}%`,
                background:
                  (vision?.confidence ?? 0) >= calibration.face_min_confidence
                    ? "var(--study)"
                    : "var(--away)",
              }}
            />
          </div>
        </div>

        <label className="row" style={{ fontSize: 13, cursor: "pointer", userSelect: "none" }}>
          <input
            type="checkbox"
            checked={autoDetect}
            onChange={(e) => onToggleAutoDetect(e.target.checked)}
          />
          <span>
            Auto-track Study / Away via MediaPipe (confirm {preferences.presence_confirm_ms}ms /{" "}
            {preferences.absence_confirm_ms}ms)
          </span>
        </label>
      </div>
    </div>
  );
}
