import { FormEvent, useState } from "react";
import { AlertCircle, Brain, Shield, ShieldCheck, User as UserIcon } from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { User, UserRole } from "../types/api";

interface AuthViewProps {
  onAuthenticated: (user: User) => void;
}

export function AuthView({ onAuthenticated }: AuthViewProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<UserRole>("staff");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function doLogin(loginEmail: string, loginPass: string) {
    setError(null);
    setBusy(true);
    try {
      const user = await api.login(loginEmail.trim(), loginPass);
      onAuthenticated(user);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError("Could not reach the backend API. Make sure the backend server is running.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === "login") {
      await doLogin(email, password);
      return;
    }
    if (password.length < 10) {
      setError("Password must be at least 10 characters.");
      return;
    }
    setBusy(true);
    try {
      const user = await api.register(email.trim(), password, displayName.trim(), role);
      onAuthenticated(user);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError("Could not reach the backend API. Make sure the backend server is running.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand" style={{ padding: 0, marginBottom: 18 }}>
          <div className="brand-icon">
            <Brain size={20} />
          </div>
          <div>
            <div className="brand-title">Self-Study Detective AI</div>
            <div className="brand-sub">Staff &amp; Manager focus tracking studio</div>
          </div>
        </div>

        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${mode === "login" ? "active" : ""}`}
            onClick={() => {
              setMode("login");
              setError(null);
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === "register" ? "active" : ""}`}
            onClick={() => {
              setMode("register");
              setError(null);
            }}
          >
            Create Account
          </button>
        </div>

        {error && (
          <div className="alert error" style={{ marginBottom: 14 }}>
            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}

        {mode === "login" && (
          <div
            style={{
              marginBottom: 16,
              padding: 12,
              borderRadius: "var(--radius-sm)",
              background: "var(--surface-subtle)",
              border: "1px solid var(--border)",
            }}
          >
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-muted)",
                marginBottom: 8,
              }}
            >
              Quick Role Sign-In
            </div>
            <div className="grid-2" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() => {
                  setEmail("manager@studyai.com");
                  setPassword("manager-pass-2026");
                  void doLogin("manager@studyai.com", "manager-pass-2026");
                }}
              >
                <Shield size={14} /> Login as Manager
              </button>
              <button
                type="button"
                className="btn btn-sm btn-study"
                disabled={busy}
                onClick={() => {
                  setEmail("staff@studyai.com");
                  setPassword("staff-pass-2026");
                  void doLogin("staff@studyai.com", "staff-pass-2026");
                }}
              >
                <UserIcon size={14} /> Login as Staff
              </button>
            </div>
          </div>
        )}

        <form className="stack" onSubmit={handleSubmit}>
          {mode === "register" && (
            <>
              <div className="field">
                <label htmlFor="auth-name">Display Name</label>
                <input
                  id="auth-name"
                  className="input"
                  type="text"
                  placeholder="e.g. Praveen"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  autoComplete="name"
                />
              </div>

              <div className="field">
                <label htmlFor="auth-role">Account Role</label>
                <select
                  id="auth-role"
                  className="select"
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                >
                  <option value="staff">Staff (Focus Studio, Planner, Analytics)</option>
                  <option value="manager">Manager (All Staff features + Manager Console)</option>
                </select>
              </div>
            </>
          )}

          <div className="field">
            <label htmlFor="auth-email">Email</label>
            <input
              id="auth-email"
              className="input"
              type="email"
              required
              placeholder="manager@studyai.com or staff@studyai.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
          </div>

          <div className="field">
            <label htmlFor="auth-password">
              Password {mode === "register" && "(min. 10 characters)"}
            </label>
            <input
              id="auth-password"
              className="input"
              type="password"
              required
              minLength={mode === "register" ? 10 : 1}
              placeholder={mode === "register" ? "At least 10 characters" : "Your password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "register" ? "new-password" : "current-password"}
            />
          </div>

          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy
              ? "Please wait..."
              : mode === "register"
                ? `Create ${role === "manager" ? "Manager" : "Staff"} Account`
                : "Sign In"}
          </button>
        </form>

        <div
          className="row"
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: "1px solid var(--border)",
            fontSize: 12,
            color: "var(--text-muted)",
          }}
        >
          <ShieldCheck size={15} style={{ flexShrink: 0, color: "var(--study)" }} />
          <span>
            Camera presence runs 100% locally in your browser — no video frames ever leave your
            device.
          </span>
        </div>
      </div>
    </div>
  );
}
