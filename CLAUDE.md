# CLAUDE.md

Orientation for Claude Code (and humans). Read this first; deeper material is in `docs/`.

## What this repo is
A generic **audit-trail / entity-history service** for a compliance
product, plus a **simulator** of that compliance system used to generate realistic audit traffic and to test the
service, its MCP server and natural-language querying.

| Package | Role |
|---|---|
| `packages/audit-service` (`@auditservice/service`) | Fastify API + MCP server (`POST /mcp`, read-only) + in-pod leased maintenance. Postgres.js. |
| `packages/audit-client` (`@auditservice/client`) | Retrying `submit()`, `AuditOutbox.enqueue()` and the outbox relay used by client microservices. |
| `packages/outbox-relay` (`@auditservice/outbox-relay`) | Standalone relay service for many client databases (`/status`, replicas, purge). |
| `packages/simulator` | Mock LMS, Completion/Course/Notification services, 250K-employee seed, live dashboard, Audit page over MCP. |
| `packages/demo` | `pnpm demo`: the whole stack with Node only (embedded PostgreSQL 16, no Docker). |

Docs: `docs/FEATURES.md` (**what exists and how well verified - start here**), `docs/LOCAL-SETUP.md` (end-to-end walkthrough from clone to clicking the dashboard), `docs/CLIENT-GUIDE.md` (direct submit vs outbox, relay ops), `README.md` (usage/API/MCP/ops), `docs/DESIGN.md` (why, incl. schema evolution, idempotency, partitions and scale), `docs/DATA-MODEL.md` (**every table, column, index and partition**), `docs/SIMULATOR.md` (running the sim),
`docs/PROJECT_CONTEXT.md` (**original requirements verbatim, decision log, status, backlog, lessons**),
`docs/DECISIONS-2026-11.md` (**latest design decisions: write paths, relay, integration patterns, reporting direction**),
`docs/history/` (full conversation of the session that made them), `docs/blueprint/audit-blueprint.html` (one-page
architecture view, open in a browser), `research/federation-benchmarks/` (DuckDB vs Trino vs one database, scripts + results), `research/partition-history/`
(entity-history cost across 183 time partitions).

## Hard constraints (do not violate without asking)
- Postgres on Azure; the only compute is Node.js on Kubernetes. **No** Kafka/Debezium/OpenSearch, **no** K8s CronJobs,
  do not assume pg_partman/pg_cron. Scheduled work runs inside the pods (row-lease leader election, `job_lease`).
- Audit store is separate from client microservices; Azure Blob is available (archiver written, never exercised).
- Prefer Postgres.js; keep data access in `store/` modules so `pg` stays a drop-in fallback.
- `audit_event` is append-only; only `entity_head` is mutable. App role = INSERT/SELECT on `audit_event`.
  Admin "invalid" flags never touch events: they are append-only rows in `event_flag` (see `store/flags.ts`).
- MCP/NL access goes through the same store read functions + auth + tenant scoping as REST. Never raw SQL, never
  write tools. Audit content returned to a model is untrusted data.
- Privacy/safety: the simulator is synthetic. Do not put real employee data in it.

## Commands
```bash
pnpm install && pnpm -r build
pnpm typecheck
# audit-service + client tests need an EMPTY database (each test file uses its own schema):
export AUDIT_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/audit_test
pnpm test
AUDIT_TEST_PREPARE=false pnpm --filter @auditservice/service test     # pooler (no prepared statements) mode; run both
pnpm --filter simulator test      # units + e2e (e2e creates/drops its own databases; needs a Postgres superuser URL, see test/e2e.test.ts)
```
Portable demo with Node only: `pnpm demo` (`packages/demo/demo.mjs` starts PostgreSQL 16 from the `embedded-postgres`
npm package with data in `.demo/`, then the audit service and simulator; `pnpm demo:reset` wipes it).
On Windows (Docker Desktop, no bash needed): `docker compose up --build` runs the whole stack (dashboard on
http://localhost:4000, audit API :8080, Postgres :55432 user/password `postgres`). For tests, reuse that Postgres:
`docker compose up -d postgres`, `docker compose exec postgres psql -U postgres -c "CREATE DATABASE audit_test"`,
`set AUDIT_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/audit_test`, then `pnpm test`.
Throwaway local Postgres + sim helpers live in `packages/simulator/scripts/dev/` (`local-postgres.sh`, `restart.sh`,
`verify.sh`, `mcp-day-queries.mjs`, `shot.mjs`). Copy `audit.env.example` to `audit.env` there (git-ignored).
Baselines at last commit: audit-service 87 tests, client 11, outbox-relay 10, simulator 17 unit + 9 e2e, all passing (both prepared-statement modes for the service and the relay).

## Code map (where to look)
- `audit-service/src/store/write.ts` write path: canonicalize → hash → compare to head → delta/snapshot → chain.
  `read.ts` search/history/reconstruction (`filterConds` builds all filters); `discovery.ts` for MCP discovery tools;
  `flags.ts` admin invalid/reinstate flags; `validity.ts` the `invalid=exclude|only` filter (invalid events are returned, marked, by default).
- `core/` canonical JSON, jsondiffpatch wrapper, SHA-256 chain, per-entity-type policy (ignorePaths, arrayKeys, snapshotEvery, retentionClass, onNoChange).
- `maintenance/` partitions, retention (DETACH CONCURRENTLY + DROP), archiver (local-fs tested, azure-blob untested), lease, scheduler.
- `mcp/server.ts` 12 read-only tools + `MCP_INSTRUCTIONS`; `api/server.ts` REST (`/v1/audit`, `/v1/search`, `/v1/entities/...`, `/v1/config/entity-types/:type`).
- `audit-client/src/postgres-outbox.ts` outbox DDL, `PostgresOutboxStore` (relay side), `AuditOutbox.enqueue` (app side); `outbox.ts` the relay loop.
- `outbox-relay/src/` `config.ts` (zod, env-var secrets), `service.ts` (one relay per source, status, purge), `http.ts`, `main.ts`.
- `simulator/src/sim.ts` orchestrator + scheduler jobs; `services/*` the simulated microservices; `seed.ts` bulk SQL seed;
  `sink.ts` ordered audit queue with back-pressure; `domain.ts` item snapshot + audit helper; `dashboard/` server, MCP client, Ask loop; `public/index.html` the UI.

## Conventions and gotchas (learned the hard way)
- Time: audit `ts` = real receive time; `occurred_at` = source/simulated time. Simulated work must be stamped with the
  job's *start* time (`withOpTime` in `clock.ts`), otherwise a slow job stamps everything at its finish time.
  `occurredFrom/occurredTo` filter on `COALESCE(occurred_at, ts)` and are **not index-assisted**: combine with entityType/actor/action.
- Postgres partitioned-table unique constraints must include the partition key, hence `entity_head` provides the per-entity version guarantee.
- Duplicate LMS event replays must store nothing: `lmsSync` is an ignored path in the simulator's entity-type config.
- Baseline-first: the simulator sends a baseline (version 1) for items/courses/templates before the first change so history is complete.
- Shell: never `pkill -f "dist/main.js"` (kills the tool shell); kill by PID/cwd (see `restart.sh`) and start with `setsid nohup ... < /dev/null &`.
  Don't run two seeds at once. `postgres` OS user cannot read a data dir under `/root`.
- Env: JSON in env files must be single-quoted (`AUDIT_API_KEYS='[...]'`).
- pnpm in this sandbox: `pip --break-system-packages`; npm/pnpm registries reachable, most other hosts are not.

## Status
Done: audit service (write/read/partitioning/retention/lease/outbox/MCP), client lib, simulator + dashboard.
Known gaps and the prioritized backlog are in `docs/PROJECT_CONTEXT.md` ("Backlog") and README "What is and isn't done".
Highest-value next steps: Entra ID JWT auth; run Ask box against the live Anthropic API; exercise the Dockerfile, CI and
Azure Blob archiver on real infrastructure; signed hash-chain checkpoints; MCP per-key rate limiting.

## Working agreements with this user
- Technically grounded, accurate over aspirational; state limitations and what was NOT tested.
- Commit messages end with the attribution lines your harness specifies. Branches: `feature/*`; do not push to `main` without being asked.
