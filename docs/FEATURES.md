# Feature inventory

One place that says what exists, where it lives, how it was verified, and what is NOT done. Status keys:
**Tested** = automated tests pass; **Run** = exercised manually/at scale in the authoring sandbox only; **Untested** = written, never executed.

## A. Audit service (`packages/audit-service`)
| Feature | Where | Status |
|---|---|---|
| Submit current state of any entity; hash compare to head; skip / save / eventOnly on no change (default, per entity type, per request) | `store/write.ts`, `core/policy.ts` | Tested |
| Delta storage (jsondiffpatch, old+new kept), `changed_paths` (GIN), array identity keys, ignorePaths | `core/diff.ts` | Tested |
| Snapshots: first write, every `snapshotEvery`, and at every partition boundary (partitions self-contained) | `store/write.ts` | Tested |
| Per-entity SHA-256 hash chain + `GET /v1/entities/:t/:id/verify` | `core/chain.ts` | Tested. Chain check: edits to the hashed envelope and `content_hash`, and gaps. **Deep check** (`?deep=true`, MCP `deep`, admin sweep): rebuilds and re-hashes every stored version, so payload-only edits are caught too (7 tests; 52K-entity sweep with no false positives). Neither catches a fully recomputed tail rewrite |
| Optimistic concurrency + idempotency keys (replay detected against latest write only) | `store/write.ts` | Tested incl. 25 concurrent writers |
| History, version/time reconstruction, changes-since, compare | `GET /v1/entities/:t/:id[/versions\|/changes\|/compare]` | Tested |
| Search: events (`POST /v1/search`) and current state (`POST /v1/search/current`), filters incl. actor, action, tags, changed paths, time, `occurredFrom/occurredTo` | `store/read.ts` | Tested (occurred filters not index-assisted) |
| Entity-type policy API `PUT /v1/config/entity-types/:type` (cached per pod, TTL `AUDIT_CONFIG_CACHE_TTL_SEC`) | `store/policy-store.ts` | Tested |
| Partitioning LIST(retention_class) -> monthly RANGE(ts), created ahead + on demand | `maintenance/partitions.ts` | Tested |
| Retention (DETACH CONCURRENTLY + DROP), dry-run default, archive before drop | `maintenance/retention.ts`, `archiver.ts` | Tested with local-fs; **Azure Blob archiver Untested** |
| In-pod maintenance with DB row leases (no CronJobs/pg_cron) | `maintenance/lease.ts`, `scheduler.ts` | Tested |
| Tenant from credential; API-key auth (constant-time) ; `/healthz`, `/readyz` | `api/auth.ts` | Tested. **Entra ID JWT not implemented** |
| MCP server `POST /mcp` (stateless streamable HTTP, read-only), 12 tools: `list_entity_types`, `list_actions`, `list_fields`, `search_actors`, `search_events`, `count_events`, `get_entity_state`, `get_entity_history`, `get_changes_since`, `compare_versions`, `verify_entity_chain`, `search_current_state` | `mcp/server.ts` | Tested; Run at ~400K events (<300 ms typical) |
| MCP safeguards: READ ONLY txn, statement timeout, output caps + resume token, untrusted-data instructions, `access_log` | `mcp/`, `store/access-log.ts` | Tested. No per-key rate limit; access_log not partitioned |
| Dockerfile | `Dockerfile` | Built and run via docker-compose (Docker Desktop, Windows); not yet in a CI/registry pipeline |
| GitHub Actions CI (build, typecheck, tests in both prepared-statement modes) | `.github/workflows/ci.yml` | Runs on PRs and `main`; green since PR #1 |
| Admin flags: mark an event invalid / reinstate it with a required reason, without changing `audit_event`; invalid events still returned everywhere with an `invalidated` marker, `invalid=exclude\|only` filter for any reader (REST and MCP); admin views and decision log; flags in their own hash chain; `audit-admin` scope | `store/flags.ts`, `store/validity.ts`, `/v1/admin/*` | Tested (11 tests incl. MCP and an unchanged-rows check); dashboard admin panel and filters Run in a browser |
| Signed hash-chain checkpoints, payload offload, per-tenant retention/legal hold | - | Not implemented |

## A2. Portable demo (`packages/demo`)
| Feature | Status |
|---|---|
| `pnpm demo`: PostgreSQL 16 from the `embedded-postgres` npm package (no Docker, no Postgres install), data in `.demo/`, then audit service + simulator; port checks, clean Ctrl+C shutdown, `SIM_RESEED=false` reuse, `pnpm demo:reset` | Run on Linux x64 (first run, restart with kept data, shutdown, reset) and Windows 11 x64 (first run with full reseed, restart with kept data, reset, simulator tests against its Postgres; Ctrl+C shutdown not tried on Windows). **macOS not yet run** (binaries for it are in the package) |

## B. Client library (`packages/audit-client`)
| Feature | Status |
|---|---|
| Retrying `submit()` with stable idempotency keys | Tested |
| Stored-procedure outbox (SQL pattern `docs/outbox.sql`) + relay running in the client service, in-order delivery, poison-message parking (Postgres.js) | Tested (e2e with a real procedure) |
| `AuditOutbox.enqueue(tx, …)`: application code writes the outbox row in its own transaction (actor incl. type, correlation, reason, tags) | Tested (commit/rollback, delivery end to end) |

## B2. Standalone outbox relay (`packages/outbox-relay`)
| Feature | Status |
|---|---|
| One relay per configured database; JSON config with secrets by env-var reference; per-source table, tenant, source, batch and delay settings | Tested |
| Several replicas at once: each row delivered exactly once, in order per entity (advisory lock per outbox) | Tested (2 replicas, 200 rows) |
| Parked rows don't block the queue; an unreachable database doesn't hold up the others | Tested |
| `/healthz`, `/readyz`, `/status` (delivered, parked, errors, pending, failed, oldest pending age); purge of delivered rows; graceful SIGTERM | Tested; production layout (`pnpm deploy`) run against a live audit service |
| `docker/outbox-relay.Dockerfile` | Build steps reproduced without Docker; **image not built yet** |

## C. Simulator (`packages/simulator`)
| Feature | Where | Status |
|---|---|---|
| Deterministic org (25K at scale 0.1; 250K at 1.0): 6 service lines, 14 countries, 3 regions, 7 levels, manager / career manager / service-line-leader hierarchy | `org.ts`, `rng.ts` | Tested + Run |
| 350-course catalog (144 annual, 44 yearly commitment, 21 new-hire rolling, 141 need-based) with population rules (service line, country/region, level range, CPA-only) | `catalog.ts`, `population.ts` | Tested + Run |
| Bulk seed (COPY / INSERT..SELECT) incl. mirrored open LMS enrollments; full scale ~2 min / ~2 GB | `seed.ts`, `seed-cli.ts` | Run |
| Mock LMS (:4101): events pull API, enroll/withdraw, learner behavior (working hours, weekends, deadline delay, 5% never act, 1.5% duplicate events) | `services/lms.ts`, `behavior.ts` | Tested + Run |
| Completion Service: polls LMS every 20 sim-min, updates items, duplicate polls store nothing | `services/completion.ts` | Tested + Run |
| Course Service + Compliance Admin actions: draft, edit, launch, population change, due-date extension, retire, waive, new-hire | `services/course.ts` | Tested + Run |
| Template authoring: create draft, edit attributes/structure/body, status changes; 6 kinds x 6 locales | `services/template-admin.ts`, `templates.ts` | Tested + Run |
| Notification Service: launch notice, warning reminder, completion notice, escalation L1 manager / L2 career manager / L3 service-line leader (10:00 sim-time daily run) | `services/notification.ts` | Tested + Run |
| Audit emission: baseline-first, per-entity ordered queue with back-pressure, system actors + 8 admins, logical-time stamping | `sink.ts`, `domain.ts`, `clock.ts` | Tested + Run |
| Accelerated clock + scheduler (every / dailyAt / at, no self-overlap), `SIM_DAYS` stop | `clock.ts`, `sim.ts` | Tested + Run |
| Dashboard :4000: Activity page (24 h timeline, throughput, completions, notifications, escalations, feeds, speed control, population mix) | `dashboard/server.ts`, `public/index.html` | Run (screenshots) |
| Audit page: overview, entity explorer, MCP tool console - all via MCP client with the read key | `dashboard/mcp-client.ts` | Run |
| Ask box (natural language -> Anthropic Messages API tool loop over MCP tools; needs `ANTHROPIC_API_KEY`) | `dashboard/ask.ts` | Loop Tested with fake fetch; **never run against the live API** |
| Dev helpers (local Postgres, restart, verify, MCP queries, screenshots) | `scripts/dev/` | Written; not re-run after move |
| docker-compose local stack (Postgres + audit service + simulator/dashboard) | `docker-compose.yml`, `docker/`, `scripts/docker-start.mjs` | Run (`docker compose up --build` on Docker Desktop for Windows: both images built, seed and sim running) |
| Dashboard replay export | - | Not implemented |

## D. Where decisions and history live
`docs/DESIGN.md` (audit service reasoning), `docs/SIMULATOR.md` (running the sim), `docs/PROJECT_CONTEXT.md`
(verbatim requirements, decisions, defects, measurements, backlog), `CLAUDE.md` (entry point).
