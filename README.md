# caprover-app-template

A batteries-included full-stack starter for shipping real web apps on a $10/year VPS. Click **Use this template** to get started.

## What's included

| Layer | Stack |
|-------|-------|
| Backend | Express 5, better-sqlite3 (WAL mode), Server-Sent Events |
| Frontend | Vite 6, React 18, TypeScript, DaisyUI v4, Tailwind CSS v3 |
| Auth | JWT (30-day), bcrypt, OAuth (GitHub / Google / Discord) |
| State | Zustand v5 with persist middleware |
| Routing | react-router-dom v7 |
| Icons | react-feather (Feather Icons) |
| Package manager | pnpm workspaces (root + `client/`) |
| Deployment | CapRover via GitHub Actions |
| Containers | Docker multi-stage build → GHCR |

## Why CapRover on a cheap VPS?

Netlify and Vercel are great for static sites and serverless functions. This template is a different shape — a persistent, always-on server with a local SQLite database and long-lived SSE connections. That shape fits self-hosting far better than serverless platforms:

- **SQLite works** — one file, no separate database bill, WAL mode handles concurrent reads
- **SSE works** — no function timeout kills the connection
- **Costs ~$0.83–1.25/month** — vs $19–20/month for comparable paid SaaS tiers
- **No vendor lock-in** — standard Docker image, moves to any host in minutes
- **Branch previews included** — `preview.yml` brings Vercel-style ephemeral environments to your self-hosted stack

[RackNerd](https://racknerd.com) regularly runs KVM VPS deals at $10–15/year (1 vCPU, 1 GB RAM, 20 GB SSD) — enough to run CapRover plus several small apps simultaneously.

## Project structure

```
.
├── client/                  # Vite + React frontend (pnpm workspace)
│   ├── src/
│   │   ├── components/      # Navbar, AuthWrapper (route guards)
│   │   ├── routes/          # Home, Dashboard, SignIn, SignUp, Settings, AuthCallback
│   │   ├── services/        # apiClient.ts — typed fetch wrapper
│   │   └── store/           # authStore.ts — Zustand auth + theme state
│   ├── vite.config.ts       # Proxies /api → :8080 in dev
│   └── tailwind.config.js
├── routes/
│   ├── auth.mjs             # Signup, signin, OAuth, /me, /profile
│   └── sse.mjs              # GET /api/sse/stream — per-user event stream
├── middlewares/
│   ├── requireAuth.mjs
│   └── requireAdmin.mjs
├── scripts/
│   ├── scaffold.sh          # One-time CapRover app setup
│   ├── deploy-tar.sh        # Manual deploy via tarball (no CI or registry needed)
│   ├── share/               # pnpm share: Cloudflare Tunnel sharing
│   ├── sync-secrets.sh      # Push .env.local → GitHub Secrets + CapRover
│   ├── env-crypt.sh         # GPG-encrypt .env.local for git storage
│   ├── bootstrap.sh         # Decrypt .env.local on a new machine
│   ├── localDev.mjs         # Seeds dev user, auto-generates JWT_SECRET
│   └── postinstall.mjs      # Rebuilds better-sqlite3 on Android/Termux
├── worker/gate.js           # Cloudflare Worker for magic links (pnpm share --link)
├── share.config.json        # Port and commands used by pnpm share
├── captain-definition       # Tells CapRover to build using ./Dockerfile (used by deploy-tar.sh)
├── config/
│   └── admins.json          # Static admin email allowlist
├── .github/workflows/
│   ├── deploy.yml           # Push to master with [deploy] in the commit message → build → deploy to CapRover
│   └── preview.yml          # Push to branch → ephemeral preview app
├── db.mjs                   # SQLite schema + connection singleton
├── events.mjs               # EventEmitter singleton for SSE
├── index.mjs                # Express server entry point
└── Dockerfile               # Multi-stage: client build → production server
```

## Getting started

### Prerequisites

- Node.js 20+, pnpm 9+
- [CapRover](https://caprover.com) instance (or just run locally)
- A GitHub account (for CI and GHCR)

### Local development

```bash
# 1. Clone and install
git clone https://github.com/asyncawaitpromise/caprover-app-template
cd caprover-app-template
pnpm install

# 2. Copy and fill in secrets
cp .env.example .env.local

# 3. Start backend + frontend concurrently
pnpm dev
# Backend:  http://localhost:8080
# Frontend: http://localhost:5173 (proxies /api to :8080)
```

The dev server listens on all interfaces (`host: true`), so it is reachable from outside a container or VM. To proxy `/api` somewhere other than `http://localhost:8080` (e.g. a container hostname or remote backend), set `API_PROXY_TARGET` before starting, e.g. `API_PROXY_TARGET=http://backend:8080 pnpm dev`.

The `dev` script uses `nodemon` for the backend and `vite` for the frontend via `concurrently`. A dev user (`dev@local`) is seeded automatically and a `JWT_SECRET` is generated if one is not set.

### First deploy

**Option A — CI deploy (recommended for ongoing use)**

Builds the Docker image in GitHub Actions, pushes to GHCR, and deploys when you push to `master` or `main` with `[deploy]` in the latest commit's message. Other pushes don't deploy. You can also run the Deploy workflow by hand from the Actions tab.

```bash
# 1. Create the CapRover app and set all env vars
bash scripts/scaffold.sh

# 2. Sync secrets to GitHub and CapRover
bash scripts/sync-secrets.sh

# 3. Push to master with [deploy] in the commit message — GitHub Actions does the rest
git push origin master
```

**Option B — Manual tar deploy (no CI or container registry needed)**

Packages the project source into a tar and uploads it to CapRover, which builds the Docker image on the server. Useful for one-off deploys, servers without GHCR access, or when you don't want to set up GitHub Actions.

```bash
# Requires the caprover CLI to be installed and logged in
npm install -g caprover
caprover login

# Deploy
bash scripts/deploy-tar.sh

# Preview what would happen without deploying
bash scripts/deploy-tar.sh --dry-run
```

The `captain-definition` file at the project root tells CapRover to build using the existing `Dockerfile`. The tar excludes `node_modules`, `.env*`, `data/`, and `.git` — the same as `.dockerignore`.

> **Note:** The tarball method builds the Docker image on your CapRover server, which is CPU and memory intensive during the build. On a small VPS the build may take several minutes.

### Encrypted secrets (optional)

```bash
# Encrypt .env.local so it can be committed
bash scripts/env-crypt.sh      # → .env.local.enc (committed)

# On a new machine, decrypt it
bash scripts/bootstrap.sh
```

## Environment variables

See `.env.example` for the full list. Key variables:

| Variable | Description |
|----------|-------------|
| `JWT_SECRET` | Random string, min 32 chars |
| `PORT` | Server port (default 8080) |
| `GOOGLE_CLIENT_ID` / `_SECRET` | Google OAuth app credentials |
| `GITHUB_CLIENT_ID` / `_SECRET` | GitHub OAuth app credentials |
| `DISCORD_CLIENT_ID` / `_SECRET` | Discord OAuth app credentials |
| `OAUTH_CALLBACK_BASE` | Public base URL (e.g. `https://myapp.example.com`) |
| `CAPROVER_URL` | CapRover dashboard URL |
| `CAPROVER_PASSWORD` | CapRover admin password |
| `CAPROVER_APP` | App name in CapRover |
| `CAPROVER_APP_DOMAIN` | Domain suffix for preview URLs |
| `ADMIN_USERS` | JSON array `[{"email":"you@example.com"}]` for runtime admin grants |

## GitHub Actions secrets

Set these in your repo → Settings → Secrets and variables → Actions:

| Secret | Used by |
|--------|---------|
| `JWT_SECRET` | Both workflows |
| `CAPROVER_URL` | Both workflows |
| `CAPROVER_PASSWORD` | Both workflows |
| `CAPROVER_APP_DOMAIN` | `preview.yml` (for preview URL output) |

GHCR access uses the built-in `GITHUB_TOKEN` — no extra secret needed.

## Auth

- **Email/password** — open registration by default; gate it behind `requireAdmin` middleware if you want invite-only
- **OAuth** — configure any combination of GitHub, Google, Discord via env vars; unconfigured providers return a 500 rather than silently failing
- **Admin** — set `config/admins.json` or `ADMIN_USERS` env var; admin flag is synced on every login
- **Dev login** — `POST /api/auth/dev-login` creates a passwordless admin user (`dev@local`); only available when `NODE_ENV !== 'production'`

## Real-time (SSE)

```js
// Server — push an event to a specific user
import appEvents from './events.mjs'
appEvents.emit(`update:${userId}`, { type: 'notification', data: { msg: 'Hello!' } })

// Client — already wired in Dashboard.tsx
const es = new EventSource(`/api/sse/stream?token=${token}`)
es.addEventListener('update', (e) => console.log(JSON.parse(e.data)))
```

## Share your local app

Optional and off until configured. `pnpm share` builds the app, starts it on `127.0.0.1` and exposes it at your own HTTPS hostname through a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/). No inbound port is opened, and access is enforced at Cloudflare's edge.

### Setup

You need a domain on Cloudflare and an API token (dashboard → My Profile → API Tokens → Create Custom Token) with:

| Scope | Permission | Needed for |
|---|---|---|
| Account | Cloudflare Tunnel: Edit | always |
| Account | Access: Apps and Policies: Edit | always |
| Account | Access: Organizations, Identity Providers, and Groups: Edit | always |
| Zone (that domain only) | DNS: Edit | always |
| Account | Workers Scripts: Edit | magic links |
| Zone (that domain only) | Workers Routes: Edit | magic links |

```bash
# in .env.local
CF_API_TOKEN=...
# a hostname with no DNS record yet
CF_TUNNEL_HOSTNAME=tun.example.com
CF_ACCESS_EMAILS=you@example.com
```

```bash
pnpm share:init    # safe to repeat
```

It creates the tunnel, the DNS record, a Zero Trust organization and One-time PIN login if you have none, and the Access app. It downloads `cloudflared` to `~/.local/bin` (checksum verified, no sudo) if it isn't installed. A brand new Cloudflare account may need one visit to the Zero Trust dashboard to pick a plan first.

### Use

| Command | Who gets in |
|---|---|
| `pnpm share` | people in `CF_ACCESS_EMAILS`, with an emailed one-time code |
| `pnpm share --link --for 30m` | anyone holding the printed magic link |
| `pnpm share --open --for 5m` | anyone who knows the hostname |

```bash
pnpm unshare                                   # stop everything, back to protected
pnpm share:status
pnpm tunnel protect on|off|link [--for 15m]    # switch while running
pnpm tunnel allow|revoke <email>               # and `pnpm tunnel who`
pnpm tunnel link                               # another magic link
```

`--for` accepts `90s`, `15m`, `2h`. Link sessions default to 30 minutes and open ones to 5. When time is up, or if the server exits, a background monitor stops the tunnel and the server and resets the hostname to protected. Protected sessions run until `pnpm unshare` unless you pass `--for`.

The port, build command and start command are in `share.config.json`, so other kinds of app work too. The start command must listen on `127.0.0.1` (this server does so when `BIND_HOST` is set).

### Know before sharing

- **Guests reach your local database and `.env.local` settings.** The app runs in production mode, so the passwordless dev login is off, but any account already in `data/app.db` still works. If you have run `pnpm dev:local`, that includes the admin `test@local` with a published password: delete it before using `--link` or `--open`.
- The `CF_*` values are blanked in the shared server's environment, but the server runs as you and could still read `.env.local`.
- A tunnel exposes whatever the server does, running as your user. Keep link and open sessions short.
- Magic links are bearer secrets and can't be revoked one at a time. `pnpm unshare` kills all of them.
- In link mode every request runs the Worker, so the free plan's 100,000 requests a day applies (beyond that you get errors, not a bill).
- Revoking someone ends all current logins; others sign in again.
- Cloudflare's terms don't allow serving video or other bulk non-HTML content through the proxy without their paid media products. Use a VPN for that.
- After a reboot nothing keeps running, but run `pnpm unshare` to put the hostname back to protected.
- One hostname serves one app at a time: sharing from another project closes the previous session.

## Performance and resource usage

### Memory footprint

At idle, the container uses roughly **50–80 MB** of RAM (Node process + Express + SQLite). CapRover's nginx layer adds another ~20 MB. On a 512 MB VPS you can comfortably run **2–3 of these apps simultaneously** alongside CapRover itself.

### The event loop is genuinely idle at low traffic

There is no busy-waiting. SSE connections use a 30-second `setInterval` heartbeat — the timer fires, writes one frame, then yields. The `EventEmitter` in `events.mjs` has zero cost when nothing is emitted. Node's event loop will sleep when there are no requests.

### bcryptjs blocks the event loop on login/signup

`bcryptjs` is pure JavaScript. Every `bcrypt.hash()` or `bcrypt.compare()` call (cost factor 12) takes **~200–400 ms of synchronous CPU time** on the main thread, blocking all other requests for that duration.

This is fine for apps with a handful of logins per minute. If you expect concurrent logins, consider:

- **Switching to native `bcrypt`** (uses libuv worker threads, non-blocking)
- **Lowering the cost factor to 10** (~4× faster, still acceptable security)
- **Switching to `argon2`** (modern standard, worker-thread-friendly)

### requireAuth hits the database on every request

`requireAuth` does a SQLite lookup by user ID on every authenticated endpoint, beyond just verifying the JWT. This catches deleted/disabled users but adds one synchronous read per request. With `better-sqlite3` and WAL mode this is ~0.1 ms — negligible at low traffic, but worth knowing.

### SQLite allows one writer at a time

WAL mode handles concurrent reads well. Concurrent writes are serialized — SQLite queues them. This is fine for small apps but becomes a bottleneck under high write concurrency.

### Rough traffic capacity

| Scenario | Capacity |
|---|---|
| Static file requests | Thousands/sec (served from disk) |
| Authenticated API calls | Hundreds/sec |
| Active SSE connections | Thousands (memory-bound, ~a few KB each) |
| Concurrent logins/signups | 2–5 before latency degrades (bcryptjs bottleneck) |

## License

MIT
