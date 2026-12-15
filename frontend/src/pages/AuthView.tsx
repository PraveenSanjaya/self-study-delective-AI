import { FormEvent, useState } from "react";
import { AlertCircle, Brain, ShieldCheck } from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { User } from "../types/api";

interface AuthViewProps {
  onAuthenticated: (user: User) => void;
}

export function AuthView({ onAuthenticated }: AuthViewProps) {
  const [mode, setMode] = useState<"login" | "register">("register");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === "register" && password.length < 10) {
      setError("Password must be at least 10 characters.");
      return;
    }
    setBusy(true);
    try {
      const user =
        mode === "register"
          ? await api.register(email.trim(), password, displayName.trim())
          : await api.login(email.trim(), password);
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
            <div className="brand-sub">Privacy-first focus tracking &amp; study planner</div>
          </div>
        </div>

        <div className="tabs">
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
        </div>

        {error && (
          <div className="alert error" style={{ marginBottom: 14 }}>
            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}

        <form className="stack" onSubmit={handleSubmit}>
          {mode === "register" && (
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
          )}

          <div className="field">
            <label htmlFor="auth-email">Email</label>
            <input
              id="auth-email"
              className="input"
              type="email"
              required
              placeholder="student@example.com"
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
                ? "Create Account & Enter Studio"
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
