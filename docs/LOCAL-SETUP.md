# Run it locally, end to end

A ten-minute walkthrough that takes a fresh clone to a running stack you can click through. Nothing here needs
cloud access, an audit database or an API key.

## What you'll have at the end

| Service | Address | What it does |
|---|---|---|
| **Postgres 16** | `localhost:55433` (Node demo) or `localhost:55432` (Docker) | Three databases: `audit`, `compliance`, `lms`. User and password `postgres` / `postgres`. |
| **Audit service** | `localhost:8080` | REST API and MCP server (`POST /mcp`). |
| **Simulator + dashboard** | **http://localhost:4000** | A simulated compliance-training system that generates audit traffic, plus the dashboard you'll use. |

Development keys (throwaway values, tenant `compliance`):

| Key | Scopes | Used by |
|---|---|---|
| `sim-writer-key-0123456789` | write, read, admin | the simulator's services |
| `sim-reader-key-0123456789` | read | the dashboard's searches and the Ask box (via MCP) |
| `sim-auditor-key-0123456789` | read, audit-admin | the dashboard's admin panel (flag events invalid) |

Everything binds to `127.0.0.1` only, so nothing is exposed on your network. All data is synthetic.

## 1. Choose how to run it

| | **A. Node only: `pnpm demo`** | **B. Docker: `docker compose up`** |
|---|---|---|
| You install | Node 22+ (pnpm comes with it) | Docker Desktop |
| Postgres | Real PostgreSQL 16, downloaded as an npm package and started for you; data in `.demo/` inside the repo | A Postgres 16 container; data in a Docker volume |
| First start | About 1-2 minutes (install, build, seed) | 3-6 minutes (pulls and builds images) |
| Disk | About 1 GB at the default size | About 3 GB (images and data) |
| Good for | Laptops without Docker, quick demos, development | A setup closer to running in containers |
| Tested on | Windows 11 (x64, Node 24) and Linux x64. macOS not yet tried | Docker Desktop on Windows |

Both run the same code on the same ports, so **run one at a time**. Both need **Git** and a modern browser
(Chrome, Edge, Firefox or Safari).

## 2A. Start with Node only (no Docker)

1. **Install Node 22 or later** from [nodejs.org](https://nodejs.org).
2. **Enable pnpm** once: `corepack enable`. On Windows this may need a terminal opened with "Run as administrator";
   if it fails, `npm install -g pnpm@10` works too.
3. **Get the code and start:**

   ```
   git clone https://github.com/gamefundas/AuditTrackingSystem.git
   cd AuditTrackingSystem
   pnpm install
   pnpm demo
   ```

   - `pnpm install` also downloads PostgreSQL 16 for your platform (Windows, macOS or Linux; Intel or ARM; about
     60 MB). Nothing is installed outside the repository folder.
   - `pnpm demo` builds the code, creates the local database in `.demo/pgdata` (first run only), starts Postgres,
     the audit service and the simulator, and seeds the simulated firm.
4. **It's ready** when the terminal shows:

   ```
   [demo] Postgres 16 running on 127.0.0.1:55433
   seeded 25,000 employees, 350 courses, 741,701 items, 385,245 open LMS enrollments in 17.5s
   audit trail cleared to match the new seed
   simulation running: day 2026-10-19, speed 144x, dashboard http://localhost:4000
   ```

   Open **http://localhost:4000** and go to [Walk the dashboard](#3-walk-the-dashboard).
5. **Ctrl+C** in that terminal stops everything, Postgres included. pnpm may add a harmless "Command failed with
   signal SIGINT" line.

## 2B. Start with Docker

1. **Install Docker Desktop** 4.30 or later (Windows, macOS), or Docker Engine with Compose v2 (Linux). On Windows
   it needs WSL 2. Start it and wait for **Engine running**.
2. **Get the code and start:**

   ```
   git clone https://github.com/gamefundas/AuditTrackingSystem.git
   cd AuditTrackingSystem
   docker compose up --build
   ```

   You don't need Node or Postgres on your machine; both run inside the containers. The Postgres container is
   tuned for speed (`fsync=off`), which is fine for a demo and never for real data.
3. **It's ready** when the log shows:

   ```
   simulator-1  | seeded 25,000 employees, 350 courses, 741,701 items, 381,934 open LMS enrollments in 18.0s
   simulator-1  | audit trail cleared to match the new seed
   simulator-1  | simulation running: day 2026-10-19, speed 144x, dashboard http://localhost:4000
   ```

   Open **http://localhost:4000**. Leave the terminal open: it streams the logs of all three containers.
4. **Ctrl+C** stops the containers.

## 3. Walk the dashboard

### Activity tab (default)

A live view of the simulated firm's day:

- a 24-hour timeline of LMS learner events, completions, notification emails and audit events stored;
- audit events stored versus unchanged (skipped), which shows the service not storing repeats;
- the escalation ladder, requirements, who is in scope, LMS polls, compliance-team edits and notifications.

The buttons in the top bar set the simulated speed (**1 day / 10 min**, **2 min**, **30 min**, **1 min**);
**Pause** holds the clock. Reminders and escalations start at 10:00 simulated time, about four minutes after
start at the default speed.

### Audit trail tab

Everything on this tab reads the audit service through its MCP server with the read-only key, except the admin
panel (below).

1. In **Entity type** pick `notification_template`, set **When** to `Any time`, and click **Search**. Templates
   get their first audit records when the compliance team starts editing at 09:30 simulated time, about 4 minutes
   after start; until then pick `compliance_item` instead.
2. Click a row. The **Entity history** panel shows each version with actor, time, reason and what changed.
   Its badge, **hash chain and stored data intact**, comes from a deep integrity check: every stored version is
   rebuilt and re-hashed. If anything had been edited in the database, it would say **integrity check failed** and
   name the first affected version.
3. Click **View** on a version to open the **Version viewer**:
   - **View one version**: the full state, rendered for reading (an email-preview layout for templates).
   - **Compare (unified diff)**: two versions, changed rows highlighted, unchanged rows collapsed.
   - **Compare (side by side)**: both versions in full, with every changed field marked on both sides.

Also on this tab:

- **Ask the audit trail**: natural-language questions answered through the MCP tools (needs a key, see below).
- **Audit admin: invalid events**: mark an event recorded wrongly as invalid. In the entity history, click
  **Flag invalid** on a version and give a reason (and optionally a ticket and your name). The event isn't changed
  or deleted: it stays in every view with a red **invalid** marker saying who flagged it, when and why. Filter with
  the **Invalid** search filter (show / hide / only) or the **hide invalid** box on the history. The admin panel
  lists the invalid events (with **Reinstate**) and a log of every decision, with its own hash-chain check. The
  dashboard has no login, so anyone who can open it can flag events: fine on your machine, not on a shared server.
- **Live audit stream**: every write the simulated services make, as it happens.
- **MCP tool console**: call any of the 12 MCP tools with raw JSON arguments.

### Ask box (natural language over MCP)

The **Ask the audit trail** box needs an Anthropic API key. Each question makes a few API calls, charged to your
key. Without a key everything else works and the box explains how to enable it.

Set the key in the same terminal, then start as usual:

| Shell | Node only | Docker |
|---|---|---|
| bash / zsh | `export ANTHROPIC_API_KEY=sk-ant-...` then `pnpm demo` | `export ANTHROPIC_API_KEY=sk-ant-...` then `docker compose up` |
| PowerShell | `$env:ANTHROPIC_API_KEY = "sk-ant-..."` then `pnpm demo` | same, then `docker compose up` |
| CMD | `set ANTHROPIC_API_KEY=sk-ant-...` then `pnpm demo` | same, then `docker compose up` |

If you saved the key as a Windows user environment variable, open a **new** terminal first: terminals that were
already open don't see it. Then try "Which compliance items were escalated to level 3 today?".

## 4. Check it from the command line (optional)

Health and a few REST calls (bash, macOS/Linux terminal, or Windows with `curl.exe`). The audit trail starts empty
after each reseed; the template examples work from about 4 minutes after start (09:30 simulated time).

```bash
curl http://localhost:8080/readyz

# The five most recent audit events
curl -s -X POST http://localhost:8080/v1/search \
  -H "Authorization: Bearer sim-reader-key-0123456789" -H "Content-Type: application/json" \
  -d '{"limit":5}'

# One template's current state, its history without invalid events, and a deep integrity check
curl -s "http://localhost:8080/v1/entities/notification_template/TPL-ESCALATION_3-en-US" \
  -H "Authorization: Bearer sim-reader-key-0123456789"
curl -s "http://localhost:8080/v1/entities/notification_template/TPL-ESCALATION_3-en-US/versions?invalid=exclude" \
  -H "Authorization: Bearer sim-reader-key-0123456789"
curl -s "http://localhost:8080/v1/entities/notification_template/TPL-ESCALATION_3-en-US/verify?deep=true" \
  -H "Authorization: Bearer sim-reader-key-0123456789"
```

In PowerShell, the search looks like this:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:8080/v1/search `
  -Headers @{ Authorization = "Bearer sim-reader-key-0123456789" } `
  -ContentType "application/json" -Body '{"limit":5}' | ConvertTo-Json -Depth 6
```

To look at the data directly, connect any Postgres client (psql, DBeaver, pgAdmin) to `localhost:55433` (Node
demo) or `localhost:55432` (Docker), user and password `postgres`. The full API is in the
[README](../README.md#api-all-under-v1-bearer-auth).

## 5. Options

Set these in the terminal before `pnpm demo` or `docker compose up`:

| Variable | Default | Effect | Applies to |
|---|---|---|---|
| `SIM_SCALE` | `0.1` | Firm size: `0.1` = 25,000 employees (seed about 15 s); `1` = 250,000 (about 2 min and 2 GB more disk) | both |
| `SIM_SPEED` | `144` | Simulated seconds per real second (144 = one simulated day per 10 minutes) | both |
| `SIM_RESEED` | `true` | `false` keeps the existing data across restarts instead of reseeding | both |
| `ANTHROPIC_API_KEY` | not set | Turns on the Ask box | both |
| `DEMO_PG_PORT`, `DEMO_AUDIT_PORT`, `DEMO_DASHBOARD_PORT`, `DEMO_LMS_PORT` | `55433`, `8080`, `4000`, `4101` | Change the ports | Node only |
| `DEMO_VERBOSE` | not set | `1` shows Postgres's own log | Node only |

Examples:

```
# bash / zsh
SIM_SCALE=1 pnpm demo
SIM_RESEED=false docker compose up

# PowerShell
$env:SIM_SCALE = "1"; pnpm demo

# CMD
set SIM_SCALE=1
pnpm demo
```

## 6. Stop, restart, reset

| To | Node only | Docker |
|---|---|---|
| Stop | `Ctrl+C` | `Ctrl+C`, or `docker compose stop` when started with `-d` |
| Start again (reseeds) | `pnpm demo` | `docker compose up` |
| Start again, keep the data | `SIM_RESEED=false pnpm demo` | `SIM_RESEED=false docker compose up` |
| Delete all data | `pnpm demo:reset` (deletes `.demo/`) | `docker compose down -v` |
| After changing code | `pnpm demo` (always rebuilds) | `docker compose up --build` |

## 7. Updating an existing copy

```
cd AuditTrackingSystem
git checkout main
git pull
```

Then:

- **Node only:** `pnpm install`, then `pnpm demo`.
- **Docker:** `docker compose up --build`. The `--build` matters: without it Docker keeps running the old images.

If the dashboard still shows old names or old behaviour after updating (for example learning-system events under
their name from before the simulated learning system was renamed to LMS), the old code or old data is still in use: with Docker
run `docker compose down -v` and then `docker compose up --build`; with the Node demo run `pnpm demo:reset` and
then `pnpm demo`. Both delete only local demo data.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `[demo] Port(s) already in use: …` | Something else uses that port, often the other way of running it (`docker compose down`) or an earlier demo still running. Stop it, or change the port with the `DEMO_*_PORT` variables |
| `[demo] Postgres didn't start` | Usually a previous run that didn't shut down cleanly: the message names a `postmaster.pid` file to delete if no other demo is running. `DEMO_VERBOSE=1 pnpm demo` shows Postgres's own error |
| Seeding fails with `22P05` / "has no equivalent in encoding WIN1252" (Windows) | Your `.demo/` database was created by an older copy, before the demo forced UTF-8. Run `pnpm demo:reset`, then `pnpm demo` |
| `corepack enable` fails on Windows | Run the terminal as administrator, or install pnpm with `npm install -g pnpm@10` |
| `pnpm install` warns "Ignored build scripts" | Your pnpm is older or newer than the one the repo pins (10.28). Run `pnpm install` again after `corepack enable`, or `pnpm approve-builds` and allow `@embedded-postgres/*` |
| `error during connect: … dockerDesktopLinuxEngine` | Docker Desktop's engine isn't running. Start Docker Desktop and wait for **Engine running** (Windows needs WSL 2 and virtualisation enabled) |
| Port 4000, 8080 or 55432 in use (Docker) | Stop the other process, or change the left-hand port in `docker-compose.yml`, e.g. `"127.0.0.1:14000:4000"` |
| `database "lms" does not exist` (Docker) | The Docker volume predates the rename to `lms`. Run `docker compose down -v`, then `docker compose up --build` |
| The dashboard shows old names, e.g. for the learning system before it was renamed to LMS | You're running an old copy: see [Updating an existing copy](#7-updating-an-existing-copy) |
| The dashboard shows no reminders or escalations | They start at 10:00 simulated time, about 4 minutes after start at the default speed |
| The Ask box says to set `ANTHROPIC_API_KEY` | The key isn't in the terminal that started the stack. Set it as in [Ask box](#ask-box-natural-language-over-mcp) and start again |
| Seeding at `SIM_SCALE=1` is slow or fails | Expected to take about 2 minutes and 2 GB. With Docker, raise Docker Desktop's memory and disk limits (Settings → Resources); otherwise use the default size |
| The side-by-side compare view is cramped | It wants about 1800 px of browser width; narrower windows still show everything, just wrapped |

## Where to look next

- `README.md`: architecture, the REST and MCP reference, operations notes
- `docs/SIMULATOR.md`: what the simulator models and how
- `docs/CLIENT-GUIDE.md`: direct `submit()` or the outbox, for your own services
- `docs/DATA-MODEL.md`: every table and column, and why it exists
- `docs/FEATURES.md`: what exists and how well it has been verified
- `docs/DESIGN.md`: why the audit service is shaped the way it is
- `CLAUDE.md`: orientation for Claude Code (and humans)
