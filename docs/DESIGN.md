# Design notes

Decisions made while scoping this service, and why. See the README for usage and
[`DATA-MODEL.md`](DATA-MODEL.md) for every table and column.

## Constraints
* Postgres on Azure; the only compute is a Node.js service on Kubernetes. No Kafka/Debezium/OpenSearch, no
  Kubernetes CronJobs, pg_partman / pg_cron not assumed.
* The audit store is separate from the services that send data; Azure Blob Storage is available.
* Requirements: generic events for arbitrary entities, complex nested payloads, search/filter on everything,
  "what changed since last time", skip storing unchanged submissions unless configured otherwise, natural-language
  querying (planned), fast writes and reads at large volume, retention by dropping old data cheaply, and capturing
  changes made inside stored procedures.

## Persistence and immutability
Each recorded event is a new row; rows are never updated. The app role should have INSERT/SELECT only.
`entity_head` (latest state per entity) is the single mutable table. Tamper evidence is a per-entity hash chain
(`row_hash = SHA256(prev_hash ‖ content_hash ‖ canonical(envelope))`), per entity so writers of different entities
never contend.

## Why a head table
* O(1) no-change detection (hash compare) with no history read.
* The row lock serializes concurrent writers of one entity and carries the optimistic version check.
* **Postgres requires unique constraints on a partitioned table to include the partition key**, so
  `(entity, version)` cannot be unique across time partitions; the head row replaces that guarantee.
* Current-state search hits the small head table instead of the full history.

## Storage representation
Changed events store a jsondiffpatch delta (keeps old and new values; array items matched by configured keys) and
`changed_paths` (all ancestor paths, GIN-indexed). Full snapshots are written (a) on first write, (b) every
`snapshotEvery` versions and (c) when the event lands in a different physical partition than the entity's previous
event. Rule (c) makes every partition self-contained: reconstructing a version needs only the nearest snapshot and
later deltas that live at or after it, so dropping or archiving an old partition never breaks newer versions.

## Partitioning and retention
`LIST(retention_class)` → monthly `RANGE(ts)`. Retention policy differs by entity type through the class, and
purging is `DETACH PARTITION CONCURRENTLY` + `DROP` (no DELETE, no vacuum bloat). There is deliberately no DEFAULT
partition (it blocks CONCURRENTLY detach); partitions are created ahead by the maintenance loop and on demand by
the write path if a month is missing. Time is the server receive time; client time is kept as `occurred_at`.

## No pg_partman / pg_cron / CronJobs
The maintenance role runs in the pods and elects a leader per job through a row lease (`job_lease`). A lease row
rather than a session advisory lock because the connection may go through a transaction-mode pooler. Jobs are
idempotent, so double execution after a lease expiry is harmless.

## Stored procedures
The service cannot see changes made inside the database, so each client database holds a transactional outbox that
the procedure writes in the same transaction. The relay runs in the client service or as the standalone
`outbox-relay` service (the audit service itself must not reach into client databases), delivers in id order with
a stable idempotency key, and parks poison messages.
Ordering per entity relies on the procedure writing the outbox row after updating the entity row (row lock).

## Client library choice
Postgres.js: pure JS (no native build in the image), query pipelining, built-in COPY and cursors, `prepare: false`
mode for poolers. pg-native was rejected (native toolchain in the image, fewer features, speed advantage small and
disputed). Keep data access behind the store modules so `pg` remains a drop-in fallback.

## Security
Tenant comes from the credential; every query is tenant-scoped. API keys are compared by constant-time digest.
Intended direction: Entra ID tokens mapped to the same principal model. MCP/natural-language access (`POST /mcp`) goes
through the same store read functions, auth and tenant rules as the REST API, never raw SQL; it adds a read-only
transaction, statement timeout, output caps and an access log.

## Payload schema evolution
The service is schema-agnostic. It stores whatever JSON it is sent; it doesn't detect, version or validate the
payload's shape, and `version` counts an entity's events, not schemas. **The producer owns its payload schema**:
only it knows whether `status` becoming `state` is a rename or a change of meaning, and rejecting writes that fail
a schema check would lose audit records. (Decision D9 in [`DECISIONS-2026-11.md`](DECISIONS-2026-11.md).)

What a schema change looks like in the trail:

| Change in the producer | What is recorded |
|---|---|
| Field added | The entity's next write is a `CHANGED` event listing the new field in `changed_paths`, even if no business data changed |
| Field renamed | Old path removed, new path added |
| Field's type changed | The field replaced |
| Older versions | Rebuild in the shape they had then; nothing is migrated |

No separate row hash is needed: `content_hash` already detects any content change and `row_hash` chains each
entity's history; neither can say *why* content changed. Things to watch:
* **Rolling deploys.** While old and new producer pods run side by side, an entity can alternate between two
  shapes on every write, and each alternation is recorded as a change. Put a new field in `ignorePaths` for the
  rollout, or deploy readers of the new field first.
* **Array identity.** If a change renames the `arrayKeys` field (default `id`), array diffs fall back to position
  and get noisy (still correct).
* **Entity-type config has no history.** Changing `ignorePaths` or `arrayKeys` changes the next comparison for
  every entity, and there's no record of which config applied to an older event.

A producer that wants schema changes visible can include its own `schemaVersion` inside the payload (the bump then
shows in `changed_paths`) or send a deliberate migration write with an `action` and `reason` of its choosing. The
`audit_event.schema_version` column is reserved and unused.

## Idempotency, duplicates and ordering
* **A retried request** with the same `idempotencyKey` as the entity's latest stored write stores nothing and
  answers `deduplicated: true`. Only the latest key per entity is kept (`entity_head.last_idempotency_key`): that
  covers client retries and relay redelivery (the relay sends rows in order and doesn't move on until a row is
  delivered), not a replay of an older request after newer writes.
* **The same content again** is decided by `onNoChange`: `skip` stores nothing, `save` stores an
  `UNCHANGED_RECORDED` snapshot, `eventOnly` stores a payload-less `EVENT_ONLY` row. Repeats are never stored and
  flagged as duplicates.
* **Events out of sequence are accepted** (D10). `version` and `ts` follow arrival order; the source's time is kept
  in `occurred_at`. An old event replayed after newer ones, with different content, is recorded as a new change.
  Callers that need protection send `expectedVersion` (409 on mismatch). A key table with a TTL and an
  "older than head" rejection were considered and not adopted.

## Entity history across time partitions
Partitioning by receive time means a request for one entity's history can't know which months hold its events.
Measured on 7.8M events in 183 partitions (7 years of monthly partitions for two classes, 1 year for a third;
[`research/partition-history/`](../research/partition-history/README.md)):

* **Execution stays small.** Each partition costs one probe of its small `(tenant, type, id, version)` index:
  newest 50 events of an entity spanning all 7 years took 1.2-3.8 ms warm (447 buffer pages). The cost grows with
  the number of months an entity's life spans, not with the size of the table.
* **The `ts >= entity_head.first_ts` bound** the read functions already add skips every partition from before the
  entity existed: an entity created last month probed 9 of 183 partitions in 0.16 ms.
* **Planning is the bigger cost when plans aren't cached**: about 15 ms per call on 183 partitions (and 40-60 ms
  for the first query on a new connection). With prepared statements on (`AUDIT_DB_PREPARE=true`, the default)
  Postgres switches to a cached generic plan after 5 calls per connection, then planning is about 0.05 ms and
  partitions are pruned at execution time. **Behind a pooler with prepared statements off, every history call pays
  the planning cost**, so prefer a PgBouncer version with prepared-statement support (1.21 or later) and keep
  prepare on.
* **Cold cache (estimated, not measured):** about 450 random page reads for a 7-year entity, roughly 0.2-0.5 s on
  Azure Premium SSD for the first read, then warm.

Improvements, in order of value, none built yet:
1. Add the entity type's `retention_class` to history queries: other classes' partitions are probed today for
   nothing (measured: 183 → 85 partitions, about half the time). Needs care if an entity type's class is ever
   changed, because older events stay in the old class; store the classes an entity has used on `entity_head`.
2. Page newest-first by time window (for example the last 12 months, widening only if fewer rows than requested
   come back), so the usual "latest changes" page touches a handful of partitions.
3. Keep partition counts modest: weekly or daily partitions multiply planning cost; move to them only when a month
   becomes unmanageably large.

Partitioning by entity instead (hash) was rejected: retention by dropping whole months is what keeps purging
cheap, and entity lookups are already index probes.

## Scale and volume
Indicative local numbers (2 vCPU, untuned, Node and Postgres on one machine): about 1,500 writes/s with p99 under
31 ms at 16 concurrent writers, 3,700/s for unchanged resubmits, 800-880 events/s from the simulator over HTTP.
**None of it has been measured on Azure.** What to plan for at high volume, most important first:

1. **Relay throughput per source database.** One relay drains an outbox table at a time (an advisory lock, to keep
   order) and sends rows one HTTP request at a time, so a single source delivers about 1 ÷ (time per submit):
   roughly 100 events/s at 10 ms. Many services drain in parallel; one busy service doesn't. Levers: a batch submit
   endpoint with batched relay delivery, then lanes (split an outbox by a hash of the entity, one lock per lane,
   keeping per-entity order).
2. **Work per event.** One transaction: lock the `entity_head` row, insert into `audit_event` (primary key plus 7
   indexes), rewrite `entity_head` including the **full current snapshot**. Large payloads make that rewrite most
   of the WAL volume. Drop indexes you won't query (the two GIN indexes cost most), keep payloads to what's worth
   auditing, put volatile fields in `ignorePaths`. Large-payload offload to Blob (`payload_ref`) is reserved, not
   built.
3. **Hot entities.** Writes to one entity are serialised by its head-row lock: fine at a few per second, a queue at
   hundreds.
4. **Outbox tables in client databases.** Delivered rows are updated to `done`, then deleted after 24 h: tune
   autovacuum on them, or delete on delivery. Alert on the relay's `oldestPendingSeconds`; during an audit outage the
   outbox (and the client database) grows. A wrong relay API key (401/403) pauses delivery rather than parking rows,
   so it also shows up as a growing `oldestPendingSeconds`.
5. **Connections.** Audit pods × pool size, plus relay replicas × sources × `poolMax`, must fit `max_connections`.
6. **Storage.** Illustration, not a measurement: 1M events/day at about 1.5 KB per event with indexes is about
   550 GB a year, about 3.8 TB at 7-year retention. Measure real bytes per event (`pg_total_relation_size` over
   `pg_partition_tree('audit_event')`) before sizing. Archive-and-drop keeps the live size bounded.
7. **Reads.** Send MCP and reporting queries to a read replica. Filters on `occurredFrom/To` are neither pruned
   nor indexed; combine them with an indexed filter.
8. **Maintenance.** Autovacuum's insert-triggered runs (Postgres 13+) keep the append-only partitions frozen and
   their visibility maps current; partitions are created 3 months ahead.

Before production: a load test on the target Azure SKU with real payload sizes and the real number of client
services; then the batch endpoint and relay batching.

## Invalidating events (admin flags)
An event that reached the store but is corrupt or wrong can be **flagged invalid** by an admin. Nothing in
`audit_event` changes: the event's row, its hash chain and its partition stay exactly as written. The decision is a
new append-only row in `event_flag`, so the audit store audits its own admins.

* **What a flag records:** the event, `INVALIDATE` or `REINSTATE`, a required reason (at least 10 characters), an
  optional ticket, the authenticated principal (`actor_id`), an optional `on_behalf_of` name supplied by the caller
  (not verified: with API keys the principal is a system, e.g. the dashboard), and the time. Each tenant's flags
  form their own hash chain (`GET /v1/admin/flags/verify`).
* **State is the latest decision.** Invalidating an already invalid event or reinstating a valid one is refused
  (409), so the log only holds decisions that changed something. Decisions for one tenant are serialised by a
  transaction-level advisory lock (pooler-safe).
* **Invalid events are still returned everywhere by default**: REST, every MCP tool, the dashboard. Each event in a
  search, history or changes-since result carries `invalidated` (who flagged it, when, why, ticket), or `null` when
  it is valid. **Consumers decide** whether to drop them: `invalid: "exclude"` leaves them out, `invalid: "only"`
  lists just them, `include` is the default. That works on search, count, version history and changes-since, for
  REST and MCP alike, with the ordinary `read` scope. Discovery counts (actions, fields, actors) count every event.
* **Who can flag.** Only the new `audit-admin` scope can invalidate, reinstate and read the decision log
  (`/v1/admin/*`). MCP stays read-only: no tool can flag anything.
* **What a flag doesn't change.** Current state (`entity_head`) and rebuilding any version still use every event,
  because each version is stored as a delta on the one before. If bad data is still in the current state, an
  invalidation is followed by a correcting submission. Retention still drops a flagged event's partition on
  schedule; its flags stay, showing the event as purged.
* **Finding the event.** Event ids are UUIDv7 built from the receive time, so the service derives `ts` from the id
  and reads exactly one partition; if that misses it falls back to a full lookup.
* **Cost.** Marking a page of results is one extra lookup on `event_flag` (about 0.3 ms for 50 events). The
  `exclude` / `only` filters are `NOT EXISTS` / `EXISTS` on `event_flag`, which Postgres hashes once per query.
  Measured on the 7.8M-event benchmark database with 1,000 flags, with `exclude`: newest-50 search 3.7 → 4.3 ms,
  entity history 3.5 → 3.2 ms (noise), a 100,000-row capped count 28 → 39 ms. (A per-row "latest flag" subquery was
  tried first: the same count took 3.2 s.)
* **Not built:** two-person approval (one admin requests, a second approves), and verified human identity, which
  arrives with Entra ID tokens.
