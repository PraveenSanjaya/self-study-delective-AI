# Self-Study Detective AI

A privacy-first focus tracking, study planning, and analytics web application built with **FastAPI**, **React + TypeScript (Vite)**, and **SQLAlchemy + Alembic**.

All webcam presence detection runs **100% locally in your browser** — no video frames or images are ever uploaded or stored on the server.

---

## Features

- **Focus Studio (Event-Sourced Study Timer)**
  - Camera-assisted and manual study session modes with strict server-side state validation (`READY`, `STUDYING`, `AWAY`, `BREAK`, `MANUAL_PAUSE`, `CAMERA_UNAVAILABLE`, `COMPLETED`).
  - Client-side webcam presence detection with configurable confidence, pitch, mirror, and debounce confirmation thresholds.
  - Multi-tab lease management with explicit takeover, periodic checkpointing, session notes, and recent session history.
- **Smart Study Planner & Subjects**
  - Automatic Pomodoro-style schedule generator that fits target study minutes and short/long breaks inside your availability window, with preview and one-click commit.
  - Custom single and weekly recurring schedule entries with overlap protection.
  - Color-coded subject management.
- **Analytics & Exports**
  - Daily and weekly KPIs (camera vs. manual focus split, daily target completion, streaks, planned vs. actual block completion).
  - Weekly study-vs-target chart, per-subject breakdown, and daily activity timeline.
  - One-click CSV export (`summary.csv` and `intervals.csv`) and full JSON account data export.
- **Integrations & Security**
  - Optional Google Calendar OAuth sync via Celery + Redis background jobs.
  - HttpOnly session cookies with Argon2 password hashing, double-submit `X-CSRF-Token` protection, same-origin checks, and rate limiting.
  - Optional OpenTelemetry / Azure Application Insights export.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Backend** | Python, FastAPI, Uvicorn, Pydantic v2, SQLAlchemy 2, Alembic, Argon2 |
| **Frontend** | React 19, TypeScript, Vite 6, Lucide Icons |
| **Database** | PostgreSQL (`psycopg` v3) in production; SQLite supported for local dev & tests |
| **Background Jobs** *(optional)* | Celery + Redis (Google Calendar sync & reminder scanning) |
| **Observability** *(optional)* | OpenTelemetry & Azure Monitor / Application Insights |

---

## Project Structure

```text
self-study-delective-AI/
├── backend/
│   ├── alembic/                 # Database migrations
│   ├── app/
│   │   ├── main.py              # FastAPI app entrypoint & middleware
│   │   ├── config.py            # Environment-backed settings
│   │   ├── db.py                # SQLAlchemy engine & session helpers
│   │   ├── models.py            # Portable PostgreSQL/SQLite ORM models
│   │   ├── security.py          # Argon2 hashing, Fernet encryption, rate limiter
│   │   ├── telemetry.py         # OpenTelemetry / Azure Monitor wiring
│   │   └── modules/
│   │       ├── auth/            # Cookie/CSRF auth + account export/delete
│   │       ├── planning/        # Preferences, subjects, schedule & plan generator
│   │       ├── tracking/        # Event-sourced sessions, leases & checkpoints
│   │       ├── analytics/       # Daily/weekly stats, streaks & CSV exports
│   │       └── integrations/    # Google Calendar OAuth, Celery tasks & reminders
│   ├── tests/                   # Pytest suite (76 tests)
│   └── requirements.txt
└── frontend/
    ├── src/
    │   ├── api/client.ts        # Cookie + CSRF typed API client
    │   ├── core/timer/          # Client-side state machine & formatting helpers
    │   ├── pages/               # AuthView, FocusStudio, PlannerView, AnalyticsView, SettingsView
    │   ├── styles/app.css       # Light/dark responsive design system
    │   └── types/api.ts         # TypeScript API contracts
    ├── vite.config.ts           # Dev server (:5173) with /api proxy to :8000
    └── package.json
```

---

## Local Development

### 1. Backend (Quick Start with SQLite)

From the repository root (PowerShell):

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt -r requirements-dev.txt

$env:DATABASE_URL="sqlite:///./study.db"
.\.venv\Scripts\alembic.exe upgrade head
.\.venv\Scripts\uvicorn.exe app.main:app --reload --port 8000
```

> **Using PostgreSQL instead?** Set `DATABASE_URL` in `backend/.env` (default: `postgresql+psycopg://study:study@localhost:5432/study`), run `alembic upgrade head`, and start `uvicorn`.

- API Swagger Docs: `http://127.0.0.1:8000/api/docs`
- Health / Readiness: `http://127.0.0.1:8000/api/health` and `http://127.0.0.1:8000/api/ready`

### 2. Frontend

In a second terminal:

```powershell
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173/`. Vite proxies `/api` requests to `http://127.0.0.1:8000` automatically.

### 3. Optional Celery Worker (Google Calendar Sync)

Requires a running Redis instance (`REDIS_URL`, default `redis://localhost:6379/0`):

```powershell
cd backend
.\.venv\Scripts\celery.exe -A app.modules.integrations.tasks:celery_app worker --beat --loglevel=info
```

### 4. Running Tests & Build Checks

```powershell
# Backend tests
cd backend
.\.venv\Scripts\pytest.exe

# Frontend TypeScript check & production build
cd frontend
npm run build
```

---

## Production Hosting & Environment Variables

Recommended hosting options:
- **Backend API & Worker:** Azure Container Apps / Azure App Service (pairs with built-in Azure Application Insights telemetry), Render, Railway, or Fly.io.
- **Frontend SPA:** Azure Static Web Apps, Vercel, Netlify, or Cloudflare Pages (`frontend/dist/`).
- **Database & Broker:** Azure Database for PostgreSQL, Neon, or Supabase (+ Azure Cache for Redis or Upstash Redis if using Celery).

Key environment variables (see `backend/app/config.py`):

| Variable | Description |
|---|---|
| `ENV` | `development`, `test`, or `production` |
| `DATABASE_URL` | SQLAlchemy connection string (PostgreSQL or SQLite) |
| `SECRET_KEY` | Required strong random secret when `ENV=production` |
| `CORS_ORIGINS` / `FRONTEND_URL` | Comma-separated allowed origins & frontend base URL |
| `COOKIE_SECURE` | Set `true` over HTTPS in production |
| `REDIS_URL` | Redis broker URL for Celery tasks |
| `ENCRYPTION_KEY` | Fernet key for encrypting Google OAuth refresh tokens |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | Optional Google Calendar OAuth credentials |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Optional Azure Application Insights telemetry |
