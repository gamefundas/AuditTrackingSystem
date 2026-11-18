# Compliance simulator

Models the compliance-training system of a large, fictional professional-services firm and sends its audit trail to the audit service, so the service, the
MCP server and natural-language querying can be exercised on realistic data. Everything here is synthetic.

## What is simulated

- **Org**: ~250K employees at `SIM_SCALE=1` (default 0.1 = 25K). 6 service lines, 14 countries (US 36%, IN 22%, ...), 3 regions,
  7 levels, with manager / career manager / service-line-leader hierarchy.
- **Catalog**: 350 active courses: 144 annual, 44 yearly commitments (e.g. CPA), 21 new-hire (rolling, due hire+30 days),
  141 need-based. Population rules combine service line, country/region, level range and CPA-only.
- **LMS (mock)**: HTTP service on :4101. Learners act in local working hours Mon-Fri, slow down near deadlines, 5% never act,
  1.5% of events are delivered twice.
- **Completion Service**: polls LMS every 20 simulated minutes and updates compliance items.
- **Course Service / Compliance Admins**: create, edit, launch, change population, extend due date, retire, waive, hire.
- **Notification Service**: launch notice, warning reminder, completion notice, escalations L1 manager, L2 career manager,
  L3 service-line leader. Bodies come from admin-authored templates (6 kinds x 6 locales), which are also audited.
- **Audit**: items, courses and templates are baselined first, then every change is sent; replayed LMS events store nothing
  (`lmsSync` is an ignored path). System actors (`svc-*`) and 8 named admins (`ADM-001..008`).

## Run with Docker (whole stack, one command)

Needs only Docker (Docker Desktop on Windows/macOS). From the repo root:

```
docker compose up --build            # Postgres + audit service + simulator; first build takes a few minutes
```

Then open http://localhost:4000 (dashboard; the **Audit trail** tab is the audit view). The audit API is on
http://localhost:8080 (write key `sim-writer-key-0123456789`, read key `sim-reader-key-0123456789`) and Postgres on
`localhost:55432` (`postgres`/`postgres`; databases `audit`, `compliance`, `lms`). All ports bind to localhost only.

- Every simulator start reseeds the firm (scale 0.1 = 25K employees, ~15 s) and clears the audit trail so the two match.
  Keep data across restarts with `SIM_RESEED=false docker compose up`.
- `SIM_SCALE=1` for the full 250K firm (~2 min seed, ~2 GB), `SIM_SPEED` to change the clock, and
  `ANTHROPIC_API_KEY=... docker compose up` to enable the Ask box.
- `docker compose down` stops it; add `-v` to also delete the database volume.

Files: `docker-compose.yml`, `docker/simulator.Dockerfile`, `docker/postgres-init.sql`,
`packages/simulator/scripts/docker-start.mjs` (wait for audit service, seed, clear audit trail, start the sim).

## Run without Docker

```
# needs Postgres (databases compliance, lms, audit) and the audit service running with a write and a read key
export SIM_COMPLIANCE_DB_URL=... SIM_LMS_DB_URL=... SIM_AUDIT_URL=http://127.0.0.1:8080
export SIM_AUDIT_WRITE_KEY=... SIM_AUDIT_READ_KEY=...
pnpm --filter simulator build
SIM_SCALE=0.1 node packages/simulator/dist/seed-cli.js     # reset + seed (full scale ~2 min, ~2 GB)
SIM_SCALE=0.1 node packages/simulator/dist/main.js         # sim + dashboard on http://localhost:4000
SIM_DAYS=1 node packages/simulator/dist/headless.js        # no dashboard, prints a summary
```

Dashboard: **Activity** (24 h timeline, throughput, completions, notifications, escalations, feeds, speed control) and
**Audit** (overview, entity explorer, MCP tool console, and an **Ask** box). Ask needs `ANTHROPIC_API_KEY`
(`SIM_ANTHROPIC_MODEL` optional). The audit page talks to the audit service only through MCP.

Other env vars: `SIM_SPEED` (sim seconds per real second, default 144), `SIM_DATE`, `SIM_TIME`, `SIM_TENANT`,
`SIM_DASHBOARD_PORT`, `SIM_LMS_PORT`, `SIM_AUDIT_CONCURRENCY`.

## Measured (2-core sandbox, not a benchmark)

- Full scale, one simulated day: ~399K audit events stored, ~309K emails, 0 errors; ingest ~800-880 events/s over HTTP.
- MCP queries mostly <300 ms at ~400K events.
- Scale 0.1 day: ~42K events, escalations L1/L2/L3 = 820/262/126 notices.

## Time

Audit `ts` is real receive time; the simulation runs on accelerated simulated time carried in `occurredAt`. Work done by a
job is stamped with the simulated time the job started. Use `occurredFrom`/`occurredTo` to query "that simulated day".

## Limitations

- The Ask box is covered by a unit test with a faked API only; it has not been run against the live Anthropic API.
- Single audit tenant (`compliance`). LMS and all data are synthetic.
- At full scale the first simulated day is heavier than a steady-state day because of launch and escalation catch-up.
- The docker-compose stack has been run end to end, including `docker compose up --build` of both images on Docker Desktop
  for Windows. Not yet exercised on macOS or Linux hosts.
