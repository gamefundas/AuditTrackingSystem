# Design decisions, October-November 2026

Decisions reached in the Claude Code session of 2026-10-18 to 2026-11-06, and D9-D12 from its follow-up on
2026-11-18. The full conversation, with the
reasoning and the questions that led to each decision, is in
[`history/2026-10-18-to-2026-11-06-claude-session.md`](history/2026-10-18-to-2026-11-06-claude-session.md).
Earlier decisions are in [`DESIGN.md`](DESIGN.md) and [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md).

Status keys: **Built** (merged or in an open PR, with tests), **Agreed** (design settled, not built), **Parked**.

## D1. Two write paths: direct `submit()` and the transactional outbox — Built

**Context.** A proposal was made for a "sync" mode, where critical clients get an atomic audit write, and an
"async" mode, where the service replies at once and persists later.

**Decision.** A synchronous call to the audit service is **not atomic** with a client's business change: it is a
second write to a different database. The only atomic option without distributed transactions is to write the
audit row into the client's own database in the same transaction: the outbox. So:

- **Outbox** (`AuditOutbox.enqueue(tx, …)` from application code, `audit_outbox_add()` from SQL) for any change
  written to the client's own Postgres that must be audited. The relay delivers it, normally within about 500 ms
  (its idle poll interval).
- **Direct `submit()`** for changes that are not in the client's Postgres (external APIs, Blob, messages), or
  where a rare missed entry is acceptable. The entry is visible as soon as the call returns.
- **Never both for one change.** Mixing the two paths within one service is fine.

The rule table and examples are in [`CLIENT-GUIDE.md`](CLIENT-GUIDE.md).

## D2. Server-side async ("202 Accepted") mode — Parked

If it is ever built, the request must be stored durably before the 202 is returned: an `audit_inbox` table
(one quick insert), processed by leased workers in the pods, split by a hash of the entity id so per-entity order
holds, with a status endpoint and a dead-letter table. Never an in-memory queue in the pod, because a restart
would lose accepted events. Sync writes measured about 19 ms p50 / 33 ms p95 in the sandbox, so the gain is small
(roughly 10-20 ms per call, plus burst absorption) and callers lose read-your-writes. Revisit only for real
high-volume fire-and-forget callers that have no database of their own.

## D3. Standalone outbox relay service — Built (PR #3)

**Context.** Databases with stored procedures (and shared or legacy databases, and ADF targets) often have no
Node service of their own to run the relay.

**Decision.** Every client database that originates audited changes gets its own `audit_outbox` table (plus
`audit_outbox_add()` for SQL), because atomicity requires the outbox to be in the same database as the data.
`packages/outbox-relay` is one Node deployment that runs one relay loop per configured database:

- secrets are referenced by environment-variable name (Kubernetes Secrets), never put in the config file;
- run two or more replicas; the per-outbox advisory lock keeps delivery in order and each row sent once;
- `/status` reports the backlog and errors per database, and delivered rows are purged on a schedule;
- the relay's database role needs only `SELECT, UPDATE, DELETE` on the outbox.

A Node service that owns its database may still run the relay in-process. The audit service itself never connects
to client databases.

## D4. Integration patterns for procedures, Azure Functions and ADF — Agreed

- **Stored procedures and functions:** explicit `audit_outbox_add()` after the change, with the entity's full
  current state as one JSON document (an entity can span several tables). The actor, tenant and correlation id
  are set per transaction with `set_config(..., true)`.
  - **Planned:** a generic row-change trigger (`audit_row_change()`) for tables written outside procedures. Per
    table, choose either the trigger or explicit calls, to avoid double recording (or use an
    `app.audit_explicit` flag the trigger checks).
  - **Planned:** a delete convention: `action = 'DELETED'`, the last state, and a `deleted: true` marker.
- **Azure Functions:**
  - when the function writes to Postgres, use the outbox;
  - otherwise use direct `submit()` with an idempotency key derived from the trigger (Service Bus `MessageId`,
    Event Grid `id`, or Durable orchestration instance id plus activity name), so retries of the function are
    recognised;
  - actor `type: SERVICE` with the managed identity's object id;
  - needs Entra ID auth (backlog item 1), VNet integration to reach the service, and an OpenAPI spec for
    non-Node languages.
- **ADF pipelines:**
  - always one **`pipeline_run`** event per run (Web activity on the success and failure paths, entity id = run
    id, payload = parameters, row counts, status; the run id is also the correlation id);
  - per-entity events only for tables whose individual history matters, via **staging and merge**: a Copy
    activity loads a staging table, then a Stored Procedure activity merges into the real table and calls
    `audit_outbox_add()` only for rows that differ (`IS DISTINCT FROM`), with `action = 'BULK_LOAD'`;
  - bulk, reference or staging data gets one **`dataset_load`** event per load (counts, checksums, source file,
    watermark) instead of row-level events.
- **Batch submit endpoint** (`POST /v1/audit/batch`): used by the relay when draining a backlog, by one-off
  baseline loads, and by Functions processing message batches. It processes items in order with a result per
  item and keeps each item's idempotency key. Single interactive changes keep using `submit()`.

**Build order agreed:**
1. relay, `enqueue` and guide (done);
2. trigger and delete convention;
3. ADF merge template and the `pipeline_run` / `dataset_load` conventions;
4. batch endpoint and relay batching, benchmarked against the current one-at-a-time path;
5. Entra ID auth;
6. OpenAPI spec.

## D5. Local and test stack — Built (PRs #1, #2)

- `docker compose up --build` runs Postgres, the audit service and the simulator with its dashboard on
  `localhost:4000`.
  - Each simulator start reseeds the firm and clears the audit trail; `SIM_RESEED=false` keeps the data.
  - Verified with Docker Desktop on Windows.
- CI builds before it typechecks.
- The flaky simulator e2e tests were fixed at the root, with no tests skipped:
  - the search helper follows result pages;
  - the escalation count allows for employees with no manager chain;
  - the LMS "second poll" test pauses the clock.
- **Bug fixed:** an LMS tick stalled whenever a whole batch was outside working hours (an empty `INSERT`).
- **Ask box hardened before its first live run:** `max_tokens` raised to 16,000 because thinking counts against
  it, and truncated or refused answers now explain themselves instead of coming back empty.

## D6. Cross-database reporting — Parked, direction agreed

**Evaluated:** DuckDB inside a Node service, Trino, StarRocks (Apache 2.0, a Linux Foundation project), Fabric
mirroring and Teiid (effectively unmaintained since 2020). Benchmarks are in
[`../research/federation-benchmarks/`](../research/federation-benchmarks/).

**Findings:**
- No federation engine came close to a single database for selective queries.
  - DuckDB is fast for bulk reads, but doesn't push join keys and loses text-column indexes (`COLLATE "C"`).
  - Trino plans like Teiid (dynamic filters, whole-join pushdown), but adds 50-150 ms per query, reads large
    tables slowly, and is a JVM cluster, which conflicts with "Node only on Kubernetes".
- Every engine reads source tables in full once a query touches a large share of them.

**Direction:** don't build reporting on live federation.
- Replicate the reported tables into **one reporting Azure Postgres using native logical replication**
  (publications on the sources, subscriptions on the reporting server; schema per service; reporting-only indexes
  and views live on the reporting server).
  - Source impact is small if you avoid `REPLICA IDENTITY FULL`, cap slot WAL with `max_slot_wal_keep_size` and
    monitor lag.
  - It needs `wal_level = logical` and one restart per source.
- Fallbacks:
  - a scheduled incremental copy by `updated_at`, if logical replication isn't allowed;
  - Parquet in Blob plus DuckDB, for history and heavy analytics;
  - Fabric mirroring, if a managed service is preferred.

## D7. Natural-language access to reporting data — Agreed (not built)

Same pattern as the audit MCP. A **reporting MCP server** in Node over a curated `reporting` schema of documented
views. It has two tool tiers:
- curated, parameterized metric tools for frequent questions;
- a guarded `run_sql`: a single `SELECT`, only `reporting` views, checked by parsing.

Guardrails: a read-only role, row-level security by user scope, timeouts, row caps, results treated as untrusted
data, and every question with its SQL written to the audit service. Show the SQL with each answer; keep a set of
50-100 questions with known answers to measure accuracy (and to choose between Claude Opus 5.5 and Sonnet 5.5).
Consider Cube as a semantic layer once shared metric definitions multiply.

## D8. Deployment and access — Open

The Claude Code cloud session is a temporary workspace with no public address. The project is not deployed
anywhere yet. Running it in Azure means images in ACR, Azure Database for PostgreSQL, AKS with Key Vault secrets,
and an ingress. **The dashboard has no login**: put it behind Entra ID sign-in, or keep it private, before
exposing it.

## D9. Payload schema versioning belongs to the producer — Agreed (2026-11-18)

The audit service stays schema-agnostic: no schema registry, no detection of shape changes, no automatic schema
versions, no validation that could reject an audit write. A schema change shows up as ordinary changed paths.
Producers that want schema changes visible carry their own version inside the payload or send a deliberate
migration write. Rationale and the effects of each kind of change: [`DESIGN.md`](DESIGN.md#payload-schema-evolution).

## D10. Out-of-sequence events are recorded as they arrive — Agreed (2026-11-18)

Events are recorded in receive order; `occurred_at` keeps the source's time. No idempotency-key table with a TTL
and no rejection of events older than the entity's head: these are not part of an audit trail's job. Retries and
relay redelivery are already covered by the latest-key check; callers that must not record a stale write use
`expectedVersion`.

## D11. Keep receive-time partitioning; entity history measured — Agreed (2026-11-18)

Question raised: does partitioning by time make an entity's full history slow? Measured on 7.8M events and 183
partitions ([`research/partition-history/`](../research/partition-history/README.md)): 1.2-3.8 ms execution for a
7-year entity, 0.16 ms for a recent one; planning (about 15 ms) dominates when plans aren't cached. Keep monthly
time partitions (they make retention cheap). Keep prepared statements on behind the pooler. Possible improvements,
not built: add the retention class to history queries, page newest-first by time window. Details:
[`DESIGN.md`](DESIGN.md#entity-history-across-time-partitions).

## D12. Scale priorities — Open (2026-11-18)

Main limit at high volume: relay delivery per source database (one row per HTTP call). Proposed order: load test on
the target Azure SKU, batch submit endpoint with batched relay delivery, then lanes. The full list of volume
concerns is in [`DESIGN.md`](DESIGN.md#scale-and-volume). Needs the expected peak events per second and number of
client services.

## D13. Admins can flag events invalid; events are never changed — Built (2026-11-18)

**Need.** Events that reached the store but are corrupt or wrong must stop showing up in histories and searches,
with a record of which admin decided and why. Editing or deleting the event would defeat the purpose of an audit
store.

**Decision.** An admin decision is a new append-only row in `event_flag` (INVALIDATE or REINSTATE, required reason,
optional ticket, the authenticated principal, an optional "on behalf of" name, time, and a per-tenant hash chain).
The latest decision for an event decides whether it is invalid. Invalid events are **still returned everywhere by
default** (REST, MCP, dashboard), each marked with who flagged it and why; any consumer can pass `invalid: exclude`
(or `only`) to filter. Flagging and the decision log need the new `audit-admin` scope. Entity state and version rebuilds still use every event, because later versions are
deltas built on earlier ones; correcting bad current data is a new submission. Not built: two-person approval.
Details: [`DESIGN.md`](DESIGN.md#invalidating-events-admin-flags).

## D14. Deep verification of stored payloads — Built (2026-11-19)

The chain check trusted the stored `content_hash`, so an edit to only a stored `snapshot` or `delta` went
unreported. Deep verification rebuilds every version from the stored data, re-hashes it, checks keyframes against
the version before plus its delta, and checks `entity_head`. Available per entity (REST `?deep=true`, MCP `deep`)
and as an admin sweep with a cursor; the dashboard's history badge uses it. Not built: a scheduled in-pod sweep that
records results, and signed checkpoints (which would also catch a fully recomputed rewrite).

## Not changed by this session

The hard constraints in `CLAUDE.md` still hold: Postgres on Azure, Node on Kubernetes only, no Kafka, Debezium or
CronJobs, and an append-only `audit_event`.
