# Run it locally, end to end

A ten-minute walkthrough that takes a fresh clone to a running stack you can click through.
Nothing here needs cloud access, an audit database or an API key.

## What you'll have at the end

A local Docker stack with three services:

| Service | Port | What it does |
|---|---|---|
| **Postgres 16** | `localhost:55432` | Three databases: `audit`, `compliance`, `lms`. Superuser `postgres` / `postgres`. |
| **Audit service** | `localhost:8080` | REST + MCP (`POST /mcp`). Keys: `sim-writer-key-0123456789` (write), `sim-reader-key-0123456789` (read). |
| **Simulator + dashboard** | **http://localhost:4000** | Fake compliance system generating audit traffic, plus the dashboard you'll use. |

All ports bind to `127.0.0.1` only — nothing is exposed on your network.

## 1. Install the prerequisites

| Tool | Version | Notes |
|---|---|---|
| **Git** | any recent | To clone the repo. |
| **Docker Desktop** | 4.30+ (Windows, macOS) or Docker Engine + Compose v2 (Linux) | Needs the daemon running before `docker compose` works. |
| **Disk** | ~3 GB free | Images (~900 MB) plus Postgres data (~1 GB at the default scale, up to 2.5 GB at full scale). |
| **RAM** | 4 GB free | Postgres is tuned for speed with `fsync=off` and `shared_buffers=512MB` (fine for dev — never use these for real data). |
| **Browser** | any modern | The dashboard is tested in Chrome, Edge, Firefox and Safari. |

That's it. You do **not** need Node, pnpm or Postgres installed locally — they all live inside the containers.

## 2. Clone and start

```bash
git clone https://github.com/gamefundas/AuditTrackingSystem.git
cd AuditTrackingSystem
docker compose up --build
```

The first build takes **3–6 minutes** (pulls Postgres 16, builds two Node images, installs pnpm deps). Subsequent starts are 20–30 seconds.

Leave that terminal open — it streams logs from all three containers. Open a second terminal (or browser tab) for the next steps.

When the simulator prints something like:

```
simulator-1  | seeded 25,000 employees, 350 courses, 741,701 items, 381,934 open LMS enrollments in 18.0s
simulator-1  | audit trail cleared to match the new seed
simulator-1  | simulation running: day 2026-10-19, speed 144x, dashboard http://localhost:4000
```

the stack is ready. Open **http://localhost:4000**.

## 3. Walk the dashboard

### Activity tab (default)

Live feed of simulated compliance activity:

- A 24-hour timeline with throughput of LMS events, completions, notifications and escalations
- Audit events stored vs. unchanged (skipped) — the core efficiency story of the service
- Live admin and audit streams at the bottom

Use the speed buttons in the top bar (1 day / 10 min / 2 min / 30 min) to change the simulated clock. **Pause** holds it.

### Audit trail tab

Click **Audit trail** in the top rail. This is where the audit service's own capabilities are demonstrated — every tile and search here goes through the MCP server using the read-only key.

Try it:

1. In the **Entity type** dropdown pick `notification_template`.
2. Leave the other filters empty (or type an id like `TPL-ESCALATION_3-en-US`), set **When** to `Any time`, click **Search**.
3. Click a row. The right panel fills with that entity's version history (timeline with actor, time, reason, diff).
4. Click **View** next to any version. The **Version viewer** panel opens below with three modes:
   - **View one version** — the full state rendered with the smart renderer (enum pills, date formatting, placeholder highlighting, nested arrays as tables, and a special email-preview layout for `notification_template` bodies).
   - **Compare — unified diff** — pick two versions; added/removed/changed rows are highlighted and unchanged rows collapse behind a "N unchanged rows" toggle. Array items are aligned by `id` when present.
   - **Compare — side by side** — both versions render in full in two columns; every changed field (and its ancestors) gets an amber border and a dot marker on both sides.

Also on this tab:

- **MCP tool console** (bottom): call any of the 12 MCP tools with raw JSON arguments and see the response.
- **Live audit stream**: every write the services make, as it happens.

### Ask box (natural language over MCP)

The Ask the audit trail section expects `ANTHROPIC_API_KEY` to be set. If you want to try it:

```bash
# in the terminal where you ran docker compose up (stop with Ctrl-C first):
export ANTHROPIC_API_KEY=sk-ant-...
docker compose up
```

Then type a question like "Which compliance items were escalated to level 3 today?" or "What did Priya Raman change today?". The model is given the MCP tool set and runs multi-step queries against the audit service.

Without the key the Ask box still loads but returns an error if you submit — everything else works.

## 4. Verify from the command line (optional)

The audit API is a plain REST service. Pick any entity you saw in the dashboard:

```bash
# Health
curl http://localhost:8080/healthz

# All entity types with recent activity (via MCP)
curl -s -X POST http://localhost:8080/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer sim-reader-key-0123456789" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"list_entity_types","arguments":{}}}'

# Current state of a template
curl -s "http://localhost:8080/v1/entities/notification_template/TPL-ESCALATION_3-en-US" \
  -H "Authorization: Bearer sim-reader-key-0123456789"
```

## 5. Control the simulator

Environment variables you can set before `docker compose up`:

| Variable | Default | Effect |
|---|---|---|
| `SIM_SCALE` | `0.1` | Firm size multiplier. `0.1` = 25K employees (~15 s seed), `1` = 250K (~2 min, ~2 GB). |
| `SIM_SPEED` | `144` | Simulated seconds per real second. `144` = 1 sim-day per 10 real-minutes. |
| `SIM_RESEED` | `true` | Reseed firm and clear the audit trail on each start. Set to `false` to keep data across restarts. |
| `ANTHROPIC_API_KEY` | (unset) | Enables the Ask box. |

Example:

```bash
SIM_SCALE=0.2 SIM_SPEED=720 SIM_RESEED=false docker compose up
```

## 6. Stop, reset, start over

```bash
# Ctrl-C in the terminal, then:
docker compose down             # stop the containers, keep the Postgres data
docker compose down -v          # also delete the Postgres volume (full reset)
docker compose up --build       # rebuild images (only needed after code changes)
docker compose up               # fast restart
```

## Troubleshooting

**`failed to connect to the docker API … dockerDesktopLinuxEngine`** — Docker Desktop isn't running. Start it from the Start menu (Windows) / Applications (macOS) and wait until the whale icon says "Engine running."

**Port 4000, 8080 or 55432 already in use** — another process has it. Either stop that process, or edit the `ports:` section of `docker-compose.yml` to remap (e.g. `"127.0.0.1:14000:4000"` and visit http://localhost:14000).

**First build hangs on `pnpm install`** — pnpm is downloading dependencies. 2–3 minutes is normal; longer usually means a flaky npm registry. Retry.

**Dashboard shows `connection lost – retrying`** — the simulator container is restarting, usually because it couldn't reach Postgres on first boot. Wait 10 seconds; it reconnects automatically. If it persists, check `docker compose logs simulator`.

**"The browser pane is cramped"** — the side-by-side compare view wants at least ~900 px of browser width per column (about 1800 px total) to look its best. On narrower windows the content is still correct, just tightly wrapped.

**Simulator seed is slow** — expected at `SIM_SCALE=1` (full 250 K firm): ~2 minutes and ~2 GB of Postgres storage. Drop to `SIM_SCALE=0.1` (the default) for development.

**Simulator fails with `database "lms" does not exist`** — your Postgres volume was created before the simulated learning system was renamed from its earlier name to `lms`, and the init script only runs on a new volume. Run `docker compose down -v` once (it deletes the local data), then `docker compose up --build`.

**You want to see a fresh simulated day** — `docker compose down && docker compose up` reseeds.

**Everything is weird after a code change** — `docker compose up --build` rebuilds the images. If a dependency in `package.json` changed you may need `docker compose build --no-cache`.

## Where to look next

- `README.md` — service architecture, REST + MCP reference, Azure ops notes
- `docs/SIMULATOR.md` — what the simulator models and how
- `docs/CLIENT-GUIDE.md` — picking between direct `submit()` and the outbox for your own microservice
- `docs/FEATURES.md` — feature inventory with test status
- `docs/DESIGN.md` — why the audit service is shaped the way it is
- `CLAUDE.md` — orientation for Claude Code (also useful for humans dropping in)
