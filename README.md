# AuditService

A generic audit-trail and entity-history service. Clients submit the **current state of an entity**; the
service decides whether anything changed, stores the cheapest representation that still allows exact
reconstruction, and can return the full history, the state at any version or time, and **what changed since
the last time**. Node.js + Postgres (built for Azure Database for PostgreSQL), packaged as one container.

> Status: working scaffold. Core write/read paths, partitioning, retention, the client library and the
> stored-procedure outbox are implemented and tested (see [What is and isn't done](#what-is-and-isnt-done)).

## Packages

| Path | What |
|---|---|
| `packages/audit-service` | The service (Fastify API + in-pod maintenance jobs). One image, selectable roles. |
| `packages/simulator` | Compliance-system simulator (LMS mock, Completion/Course/Notification services, 250K-employee dataset) with a live dashboard and an Audit page driven through MCP. See `docs/SIMULATOR.md`. |
| `packages/audit-client` | Library for the microservices that send audit data: retrying `submit()`, `AuditOutbox.enqueue()` for the transactional outbox, and the outbox relay. |
| `packages/outbox-relay` | Standalone relay service: delivers the outboxes of any number of client databases (stored procedures, shared databases, ADF targets). |
| `docs/CLIENT-GUIDE.md` | **Which path to use** (direct `submit()` or outbox), with examples, relay config and operations. |
| `docs/DECISIONS-2026-11.md`, `docs/history/` | Latest design decisions, and the full conversation that led to them. |
| `docs/blueprint/audit-blueprint.html` | One-page architecture view (open in a browser). |
| `research/federation-benchmarks/` | Cross-database reporting research: DuckDB and Trino vs one database, scripts and results. |
| `research/partition-history/` | Entity-history query cost across 183 time partitions: scripts and results. |
| `docs/FEATURES.md` | Feature inventory with test status and gaps. |
| `CLAUDE.md`, `docs/PROJECT_CONTEXT.md` | Orientation, requirements, decision log and backlog for the next contributor (human or Claude Code). |
| `docs/DESIGN.md` | Design decisions and the reasoning behind them. |
| `docs/DATA-MODEL.md` | Every table, column, index and partition, and how they work together. |
| `docs/outbox.sql` | Stored-procedure pattern (transactional outbox). Executed by the test suite. |

## How it works

```
 microservice ──HTTP submit──────────────┐
 microservice ─ stored proc ─ outbox ─ relay ─HTTP─┐
                                                   ▼
                              ┌──────────── audit-service ────────────┐
                              │ canonicalize → hash → compare to head │
                              │ unchanged? skip | save | eventOnly    │
                              │ changed?  delta (+ snapshot keyframe) │
                              └───────────────┬───────────────────────┘
                                              ▼
            entity_head (latest, 1 row/entity)   audit_event (append-only, partitioned)
```

* **Append-only history.** One row per recorded event in `audit_event`; never updated or deleted
  (partitions are dropped whole by retention). `entity_head` is the only mutable table: latest version and
  state, used for O(1) no-change detection and to serialize writers per entity.
* **No-change handling** is configurable per entity type and per request: `skip` (default, nothing stored),
  `save` (store a full new version anyway), `eventOnly` (record that it was submitted, no payload).
* **Efficient storage.** Changed events store a JSON delta (jsondiffpatch, old and new values kept) plus
  a flattened `changed_paths` list; a full snapshot is stored every `snapshotEvery` versions **and at every
  partition boundary**, so each partition is self-contained and can be archived or dropped independently.
* **Tamper evidence.** Per-entity SHA-256 hash chain; `GET …/verify` recomputes it.
* **Partitioning.** `audit_event` is `LIST(retention_class)` → `RANGE(ts)` monthly. Partitions are created and
  purged by the service itself (no pg_partman / pg_cron / Kubernetes CronJobs needed); a DB lease elects
  one pod per job.

## Quick start (development)

**Just want to try it?** See **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — a ten-minute end-to-end
walkthrough from `git clone` to clicking through the dashboard.

TL;DR, either:
- **Node only, no Docker or Postgres install:** `pnpm install && pnpm demo` (Postgres 16 comes from npm), or
- **Docker:** `docker compose up --build`,

then open http://localhost:4000. See also `docs/SIMULATOR.md`.

To run the service on its own:

Requires Node 22, pnpm 10 and a Postgres 14+.

```bash
pnpm install
cp .env.example .env            # edit AUDIT_DATABASE_URL and AUDIT_API_KEYS
set -a; source .env; set +a      # in Kubernetes, supply these as env vars from a Secret/ConfigMap
pnpm -r build
pnpm --filter @auditservice/service migrate
pnpm --filter @auditservice/service start
```

```bash
curl -XPOST localhost:8080/v1/audit -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "entityType":"policy","entityId":"p1","payload":{"name":"A","status":"DRAFT"},
  "actor":{"id":"jdoe"},"reason":"initial"}'
curl "localhost:8080/v1/entities/policy/p1/changes?sinceVersion=1" -H "authorization: Bearer $KEY"
```

## API (all under `/v1`, bearer auth)

| Method & path | Scope | Purpose |
|---|---|---|
| `POST /audit` | write | Submit an entity snapshot. `201` if stored, `200` if skipped/replayed. Supports `idempotencyKey`, `expectedVersion`, `onNoChange`. |
| `GET /entities/:type/:id[?version=\|asOf=]` | read | Current or historical state (reconstructed). |
| `GET /entities/:type/:id/versions[?includeDelta=true]` | read | Event history, newest first. Each event has `invalidated` (admin flag or `null`); `invalid=exclude\|only` filters (also on `/changes`, and as `filters.invalid` on `/search`). |
| `GET /entities/:type/:id/changes?sinceVersion=\|since=` | read | Events since a point **plus the net difference** between then and now. |
| `GET /entities/:type/:id/compare?from=&to=` | read | Delta between two versions. |
| `GET /entities/:type/:id/verify[?deep=true]` | read | Recompute the hash chain. `deep=true` also rebuilds every version from the stored snapshots and deltas and re-hashes it, catching edits to the stored data itself. |
| `POST /search` | read | Filter across all entities: type, id, actions, actor, correlation id, tags, time range, `changedPathsAny`; keyset pagination. |
| `POST /search/current` | read | Find entities whose **current** state contains a JSON fragment. |
| `PUT /config/entity-types/:type` | admin | Per-type policy: `onNoChange`, `ignorePaths`, `arrayKeys`, `snapshotEvery`, `retentionClass`, `maxPayloadBytes`. |
| `POST /admin/events/:id/invalidate` | audit-admin | Flag an event invalid: `{reason (≥10 chars), ticket?, onBehalfOf?}`. The event is **not changed** and is still returned everywhere, marked `invalidated`. `409` if already invalid. |
| `POST /admin/events/:id/reinstate` | audit-admin | Reverse a flag (same body). `409` if not currently invalid. |
| `GET /admin/invalid-events`, `GET /admin/flags`, `GET /admin/events/:id` | audit-admin | Events currently invalid (with the event), the decision log, and one event with every decision about it. |
| `GET /admin/flags/verify` | audit-admin | Recompute the tenant's hash chain of flag decisions. |
| `POST /admin/verify-sweep` | audit-admin | Deep-verify many entities, `limit` at a time: `{entityType?, after?, limit?}` returns the entities with problems and a `next` cursor. |
| `GET /healthz`, `/readyz` | none | Liveness / readiness. |

Entity ids containing `/` must be URL-encoded. The tenant always comes from the credential's grant; a request
may only narrow it.

`changedPaths` includes every ancestor: a change to `address.city` is searchable as `address` or
`address.city`; array elements use `[]` (`lines[].qty`).

## MCP server (natural-language querying)

`POST /mcp` is a stateless streamable-HTTP [MCP](https://modelcontextprotocol.io) endpoint, read-only, in the same
process. Point any MCP client (Claude Desktop, Claude Code, an agent) at it with `Authorization: Bearer <api key>`;
the key needs the `read` scope and its tenant grant applies exactly as in the REST API. The model does the
natural-language part by calling these tools:

| Group | Tools |
|---|---|
| Discovery | `list_entity_types`, `list_actions`, `list_fields`, `search_actors` |
| Events | `search_events`, `count_events` (capped at 100,000) |
| One entity | `get_entity_state`, `get_entity_history`, `get_changes_since`, `compare_versions`, `verify_entity_chain` |
| Current state | `search_current_state` (JSON containment on the latest snapshot) |

Event tools accept `occurredFrom`/`occurredTo` (on `COALESCE(occurred_at, ts)`; not index-assisted, so combine with an entity type or actor). `ts` is when the audit service received the event, `occurredAt` when the change happened in the source system; they differ for replayed or simulated-time data.

Safeguards: every call runs in a `READ ONLY` transaction with a statement timeout; results are capped
(`AUDIT_MCP_MAX_RESULT_CHARS`) and trimmed with a resume token; the server instructions tell the model that audit
content is untrusted data, never instructions; every call is written to `access_log` (best effort). Set
`AUDIT_MCP_ENABLED=false` to turn the endpoint off. Limitations: no per-key rate limiting, `access_log` is not
partitioned/purged yet, and OAuth discovery is not implemented (static bearer key only).

## Auditing changes atomically: the transactional outbox

When a change is written to a client's own Postgres and must never go unaudited, the audit row is written into an
`audit_outbox` table **in the same transaction**: from application code with `AuditOutbox.enqueue(tx, …)`, or from
stored procedures with `audit_outbox_add(...)` (`docs/outbox.sql`). `OutboxRelay` then delivers rows to the service
in order with a stable idempotency key per row (`outbox:<id>`). Rolled-back changes leave no audit record. The relay
runs either inside the client service or as the standalone `outbox-relay` service; the audit service itself never
connects to client databases. See **[docs/CLIENT-GUIDE.md](docs/CLIENT-GUIDE.md)** for which path to use.

```ts
import { AuditClient, OutboxRelay } from "@auditservice/client";
import { PostgresOutboxStore } from "@auditservice/client/postgres";
const client = new AuditClient({ baseUrl, getToken: () => token });
new OutboxRelay(new PostgresOutboxStore(sql), client).start();
```

## Operations notes (Azure)

* **Pooling:** Azure's built-in PgBouncer is transaction-mode. This service uses only transaction-level locks and
  leases, so it is pooler-safe. If your PgBouncer version lacks prepared-statement support, set
  `AUDIT_DB_PREPARE=false` (the test suite passes in both modes).
* **Roles:** run the same image with `AUDIT_ROLES=api` on request-serving pods and `AUDIT_ROLES=maintenance` on one
  or more background pods, or leave the default `api,maintenance` everywhere.
* **Retention is OFF by default** and dry-run by default (`AUDIT_RETENTION_ENABLED`, `AUDIT_RETENTION_DRY_RUN`).
  The seeded `retention_class` rows (standard 84 months, short 12, indefinite) are examples; set your own first.
  Classes with `archive = true` are never purged without a working archive backend.
* **Archive:** `azure-blob` uses `DefaultAzureCredential` (AKS workload identity) and writes gzipped NDJSON per
  partition, never overwriting an existing blob. Enable **immutable storage** on the container (this must be
  configured when the container/account is created).
* **Policy cache:** entity-type config is cached per pod for `AUDIT_CONFIG_CACHE_TTL_SEC`; other pods pick up a change
  within that window.
* Give the application role only `INSERT`/`SELECT` on `audit_event` and `entity_head` DML; use a separate role for
  maintenance (DDL, `DETACH`/`DROP`). The service does not create roles for you.

## Tests

```bash
export AUDIT_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/audit_test   # needs an empty database
pnpm test
AUDIT_TEST_PREPARE=false pnpm --filter @auditservice/service test             # pooler mode
```

Each test file uses its own schema. The suite covers unit logic, the write path (including 25 concurrent writers),
reconstruction across snapshot/partition boundaries, search, retention with real archives, leases, the HTTP API
and tenant isolation, and an end-to-end run of client → service with a stored procedure and outbox.

## What is and isn't done

Implemented and tested against Postgres 16: everything described above except the items below.

Not implemented yet / known limitations:

* **Signed hash-chain checkpoints** in immutable Blob storage. `verify` detects edits and gaps but cannot detect a
  tail rewritten by someone who can recompute hashes.
* **Entra ID (JWT) authentication** — only static API keys exist today.
* **Large-payload offload** (`payload_ref` column is reserved); payloads are capped by `maxPayloadBytes` (default 1 MiB).
* **Idempotency scope:** a replay is detected only against the *latest* write for that entity.
* **Per-tenant retention / legal hold** — retention is per retention class only.
* **Outbox relay throughput:** one relay drains a table at a time (guarantees order); a batch endpoint and lanes are future options.
* `AzureBlobArchiver` and the CI workflow were written but **not exercised** (no Azure access; CI has not run).
  The `Dockerfile` has **not been built** (no container runtime in the authoring environment); only its
  `pnpm deploy --legacy` step and the resulting runtime layout were verified to boot. `LocalFsArchiver` is tested.
* After retention drops a partition, older versions return `410 history_purged`; entities that stop changing keep
  their head row indefinitely.
* The optional GIN index on `entity_head.snapshot` is intentionally not created (it makes every update more
  expensive); `POST /search/current` is unindexed without it. See the comment in `001_init.sql`.
* Indicative local numbers (2 vCPU sandbox, Node and Postgres on the same machine, untuned): ~1,500 writes/s with
  p99 < 31 ms at 16 concurrent writers; unchanged resubmits ~3,700/s. Re-measure on real infrastructure.
