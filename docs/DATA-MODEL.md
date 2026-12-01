# Data model

Every table the audit service and its clients use: what each column means, **why it exists** (which design need it
serves), who writes it, how it is indexed and partitioned, and how the tables work together. The schema is `packages/audit-service/migrations/001_init.sql`,
`002_access_log.sql` and `003_event_flag.sql`; partitions are created at run time by `src/maintenance/partitions.ts`. The outbox table lives
in each **client** database (`packages/audit-client/src/postgres-outbox.ts`, `docs/outbox.sql`).

The reasoning behind the bigger choices is in [`DESIGN.md`](DESIGN.md).

## Requirements and the parts of the model that meet them

| Requirement | Met by |
|---|---|
| Audit **any entity**, with complex nested data, without a schema per entity type | Identity is three text fields (`tenant_id`, `entity_type`, `entity_id`); the payload is `jsonb` (`snapshot`, `delta`); behaviour per type comes from `entity_type_config`, not from columns |
| **What changed since last time**, and the history of any entity | `version`, `delta` (old and new values), `changed_paths`; `entity_head.snapshot` as the base for the next delta; `audit_event_entity_idx` |
| **Don't store unchanged submissions** unless configured | `entity_head.content_hash` compared with each submission; `entity_type_config.on_no_change` and `ignore_paths`; `event_kind` records the configured exceptions |
| **Search and filter on everything** | One column per filterable fact (`actor_id`, `action`, `correlation_id`, `tags`, `changed_paths`, `event_kind`, `ts`, `occurred_at`) with the indexes in [Indexes](#indexes-on-audit_event); `entity_head.snapshot` for current-state search |
| **Rebuild any past version** cheaply | `payload_kind` with periodic full `snapshot` keyframes (`snapshot_every`, `last_bucket`, `versions_since_snap`) |
| **Tamper evidence** | `content_hash`, `prev_hash`, `row_hash` (per entity); `event_flag.prev_hash`/`row_hash` (admin decisions) |
| **Concurrent writers, retries and replays** are safe | `entity_head` row lock and `version` (optimistic `expectedVersion`); `last_idempotency_key`; outbox `id` as a stable key |
| **Retention by dropping old data cheaply** | `retention_class` and monthly `ts` partitions; `purge_log` |
| **Fast writes and reads at volume** | UUIDv7 `id`, small per-partition indexes, deltas instead of full copies, `entity_head` for "latest" reads, `first_ts` to skip partitions |
| **Separate audit store; atomic capture from stored procedures** | `audit_outbox` in each client database, delivered by the relay |
| **Multi-tenant** | `tenant_id` from the credential, first column of every search index and a condition in every read query |
| **Natural-language querying** | The same columns and indexes, read through the MCP tools; `access_log` records who asked what |
| **Correct bad records without rewriting history** | `event_flag` (admin invalid / reinstate decisions) |

## Overview

```
 CLIENT DATABASE (one per microservice)          AUDIT DATABASE
 ┌────────────────────┐   relay / submit()   ┌──────────────────────┐   1 row per entity
 │ audit_outbox       │ ───────────────────▶ │ entity_head          │◀─────────────┐ (mutable)
 │ pending→done/failed│      HTTP POST       │ latest state, version│              │
 └────────────────────┘     /v1/audit        └──────────────────────┘              │
                                                       │ same transaction          │
                                                       ▼                           │
                                             ┌──────────────────────┐              │
                                             │ audit_event          │ append-only  │
                                             │ LIST(retention_class)│ 1 row per    │
                                             │  └ RANGE(ts) monthly │ recorded event
                                             └──────────────────────┘
       config & operations:  entity_type_config ─▶ retention_class ◀─ purge_log
                             job_lease (maintenance leader election)    access_log (who read what, MCP)
```

| Table | Rows | Mutable? | Written by |
|---|---|---|---|
| `audit_event` | One per recorded event | **Never** updated or deleted; old months are dropped whole | Write path |
| `entity_head` | One per entity ever audited | Updated on every recorded event | Write path |
| `event_flag` | One per admin decision to invalidate or reinstate an event | **Never** updated or deleted | `/v1/admin/events/:id/invalidate` and `/reinstate` |
| `entity_type_config` | One per (tenant, entity type) with non-default policy | Admin API | `PUT /v1/config/entity-types/:type` |
| `retention_class` | One per retention class (3 seeded) | Rarely, by migration or DBA | Migration |
| `purge_log` | One per dropped partition | Append-only | Retention job |
| `job_lease` | One per maintenance job | Updated by the lease holder | Maintenance loop |
| `access_log` | One per MCP tool call | Append-only by convention | MCP server |
| `audit_outbox` (client DB) | One per pending or recent audit event | Status updated by the relay; purged | Client app / SQL function, relay |

There are no foreign keys between `audit_event` and `entity_head`: the head row is written in the same transaction
as the event, so they can't diverge, and foreign keys on partitioned tables would slow the write path.

## Identity of an entity

An entity is identified by **`(tenant_id, entity_type, entity_id)`**, all `text`.

- `tenant_id` comes from the caller's credential, never from the request body. Every read query starts with it.
- `entity_type` is the client's name for the kind of thing (`compliance_item`, `course`, `employee`). It selects
  the entity-type policy.
- `entity_id` is the client's own key, as text. Composite keys are joined by the client (for example
  `"EMP123:COURSE9"`).

`version` counts the recorded events of one entity: 1, 2, 3… with no gaps. It is not a schema version.

## `audit_event`

The history. One row per recorded event; partitioned (see [Partitioning](#partitioning)).

| Column | Type | Meaning | Why it exists |
|---|---|---|---|
| `id` | uuid | UUIDv7: the first 48 bits are the receive time in ms | Globally unique without coordination between pods. Time-ordered, so inserts go to the end of the index (no random page splits), search pages by `(ts, id)`, and the service can find an event's partition from the id alone |
| `tenant_id` | text | Tenant, from the credential, never the request body | Tenant isolation: a condition in every read query and the first column of every search index (all except the primary key and the BRIN/GIN indexes), so one tenant can never read another's rows and lookups stay within that tenant's part of each index |
| `entity_type` | text | The client's name for the kind of thing (`course`, `employee`) | Makes the service generic: selects the entity-type policy (no-change handling, ignored fields, array keys, snapshot interval, retention) and scopes every lookup |
| `entity_id` | text | The client's own key | Identifies the entity without the service knowing the client's schema; text so any key type (or a composite) fits |
| `version` | integer | This entity's event number: 1, 2, 3… with no gaps | Orders an entity's history independently of clocks; the key for "changes since version N", rebuilds and comparisons; optimistic concurrency (`expectedVersion` → 409); gaps are detected by chain verification. Unique per entity, enforced through `entity_head` |
| `ts` | timestamptz | **Server receive time**; monotonic per entity | A trustworthy time the client can't set: the partition key (retention by month), the time filter that indexes support, and the pagination order |
| `occurred_at` | timestamptz, nullable | When the source says the change happened (the outbox's `occurred_at`) | Keeps business time separate from receive time, for replays, backfills, outbox delays and simulated clocks. Filterable (`occurredFrom/To`), but not indexed or used for ordering, because sources may be late or out of order |
| `action` | text | The client's verb: `CREATE`, `APPROVE`, `ESCALATED_LEVEL_1`… Default `UPSERT` | The business meaning of the change, which a diff alone doesn't carry; a search filter and what `list_actions` reports to the MCP client. The service doesn't interpret it |
| `actor_id` | text, nullable | Who made the change (user id, service id) | Answers "who did this?"; `audit_event_actor_idx` makes "everything this person did" fast. In the hash chain |
| `actor_type` | text, nullable | `user`, `service`, `system`… (free text) | Separates human from system activity when reading a history. Display only: not filterable today |
| `actor_name` | text, nullable | Display name **copied at write time** | History shows the name as it was then, even if the person is later renamed or removed from the client system; `search_actors` resolves a name to an id through it |
| `source` | text, nullable | Sending system; the relay uses `outbox:<source name>` | Provenance: tells apart direct `submit()` from each outbox and each service, for troubleshooting and lineage |
| `correlation_id` | text, nullable | Shared id for one business operation or request | Rebuilds one operation across several entities ("everything this approval touched"); indexed |
| `reason` | text, nullable | Free-text justification | Records *why* alongside *what*; shown in histories and read by the Ask box. Not filterable or hashed |
| `tags` | text[] | Free labels, default `{}` | Ad-hoc grouping the client chooses (release, batch, ticket) without schema changes; GIN-indexed, filter matches events carrying all given tags |
| `event_kind` | text | `CHANGED`, `UNCHANGED_RECORDED` or `EVENT_ONLY` | Separates real changes from the "record it anyway" cases that policy allows, so change histories aren't inflated by heartbeats or confirmations ([below](#event-kinds-and-payload-kinds)); filterable |
| `payload_kind` | text | `SNAPSHOT`, `DELTA` or `NONE`: which payload column is filled | Lets reads find the nearest keyframe directly (`payload_kind = 'SNAPSHOT'`) and know how to interpret the row without inspecting the JSON |
| `snapshot` | jsonb, nullable | The full payload (after `ignorePaths`) on keyframes | Bounds the cost of rebuilding a version (at most `snapshot_every − 1` deltas) and makes each partition self-contained, so dropping old months never breaks newer history |
| `delta` | jsonb, nullable | jsondiffpatch delta from the previous version, with old **and** new values | Storage: a change usually costs a few hundred bytes instead of a full copy. Answers "what changed" directly, including the previous value, without rebuilding two versions |
| `payload_ref` | text, nullable | **Reserved**, not written | Placeholder for offloading very large payloads to Blob storage |
| `changed_paths` | text[] | Every path the delta touches, with ancestors: `address.city` gives `{address, address.city}`; arrays use `[]` | "Which events changed field X?" answered from a GIN index without opening any delta; ancestors make a parent-level filter (`address`) match nested changes. Also feeds `list_fields` for MCP clients |
| `content_hash` | bytea | SHA-256 of the canonical JSON of the payload after `ignorePaths` | Equal content gives an equal hash. Chained into `row_hash`, so the content's fingerprint is tamper-evident; the copy on `entity_head` drives no-change detection |
| `prev_hash` | bytea, nullable | The previous event's `row_hash` for this entity; null for version 1 | Links each event to the one before, so a removed, reordered or inserted event breaks the chain |
| `row_hash` | bytea | Hash-chain link ([below](#hash-chain)) | Makes edits to the hashed envelope (version, action, actor, time, kind) and to `content_hash` detectable by `verify` |
| `schema_version` | smallint | **Reserved**, always 1 | Room for the row format itself to evolve. Not the client payload's schema, which the producer owns (D9) |
| `retention_class` | smallint | Copied from the entity type's policy at write time | First partition key: decides how long the event is kept, so expiry is dropping whole partitions. Copied rather than looked up, because policy can change later |

**Primary key** `(id, retention_class, ts)`: Postgres requires the partition keys in any unique constraint on a
partitioned table, so the natural `(tenant, type, id, version)` can't be unique here. `entity_head` provides that
guarantee instead (one row lock per entity, version read and incremented under it).

**Privileges.** The application role needs only `INSERT` and `SELECT` on `audit_event`. Partitions are dropped by
the maintenance role.

### Event kinds and payload kinds

What the write path stores, by situation (`src/store/write.ts`):

| Situation | `event_kind` | `payload_kind` | `snapshot` | `delta` |
|---|---|---|---|---|
| First event of an entity | `CHANGED` | `SNAPSHOT` | full | — |
| Content changed, ordinary event | `CHANGED` | `DELTA` | — | delta |
| Content changed, keyframe due* | `CHANGED` | `SNAPSHOT` | full | delta |
| Same content, policy `skip` (default) | *nothing stored* | | | |
| Same content, policy `save` | `UNCHANGED_RECORDED` | `SNAPSHOT` | full | — |
| Same content, policy `eventOnly` | `EVENT_ONLY` | `NONE` (or `SNAPSHOT` if keyframe due) | — | — |
| `idempotencyKey` equals the entity's last key | *nothing stored* (reply `deduplicated: true`) | | | |

\* A keyframe (full snapshot) is written when `snapshotEvery` (default 50) versions have passed since the last one,
or when the event lands in a different partition from the entity's previous event (a new month or a different
retention class). The second rule makes every partition self-contained: rebuilding any version needs only rows in
that version's partition or later, so dropping old months never breaks newer history.

### Hash chain

```
content_hash = SHA-256( canonical_json(payload minus ignorePaths) )
row_hash     = SHA-256( prev_hash ‖ content_hash ‖ canonical_json({tenant, type, id, version, action, actor, ts, kind}) )
```

Canonical JSON sorts object keys (RFC 8785 ordering) and uses ECMAScript number formatting
(`src/core/canonical.ts`). There is one chain **per entity**, so writers of different entities never contend.
`GET /v1/entities/:type/:id/verify` recomputes the chain. The chain shows tampering within an entity's history; it
doesn't detect deletion of an entity's whole history or of whole partitions (signed checkpoints are on the
backlog). Actor name, actor type, source, correlation id, reason and tags aren't in the hash.

**Two levels of verification.**
- **Chain** (`GET …/verify`, MCP `verify_entity_chain`): recomputes each `row_hash` from the *stored*
  `content_hash` and envelope fields. Catches edited envelopes and fingerprints, and removed, reordered or inserted
  events. On its own it can't see an edit to only the stored `snapshot` or `delta`.
- **Deep** (`GET …/verify?deep=true`, MCP `deep: true`, admin sweep `POST /v1/admin/verify-sweep`): also rebuilds
  every version from the stored snapshots and deltas and re-hashes it against `content_hash`, checks that each
  stored keyframe equals the previous version plus its delta, and checks `entity_head` against both its own hash
  and the rebuilt current state. An edited delta also makes the versions after it rebuild wrongly until the next
  keyframe, so the first version reported is where the edit is. Versions before the first remaining keyframe
  (possible only if rows were removed outside retention) are counted as `unverifiable`, not as problems.
  Measured on the simulator's database: 52,103 entities and 93,579 versions in 16.6 s, no false positives.

Neither level can catch someone who rewrites an entity's payloads **and** recomputes every hash after them: that
needs signed checkpoints (backlog).

### Rebuilding a past version

`stateAtVersion` (`src/store/read.ts`):

1. If the version is the current one, return `entity_head.snapshot`.
2. Otherwise find the newest `SNAPSHOT` row at or below the version, then apply the later deltas in version order.
   At most `snapshotEvery − 1` deltas are applied.
3. If no snapshot exists at or below the version (its partition was dropped by retention), return
   `410 history_purged`.

## `entity_head`

The latest state of every entity. Small and mutable; `fillfactor = 80` leaves room on each page so updates stay
on the same page (HOT updates, which don't touch the index, because no indexed column changes).

| Column | Type | Meaning | Why it exists |
|---|---|---|---|
| `tenant_id`, `entity_type`, `entity_id` | text | Primary key | One row per entity: the place where the per-entity guarantees live, since a partitioned `audit_event` can't hold a unique `(entity, version)` constraint |
| `version` | integer | Current version (latest stored event) | The next event gets `version + 1` under the row lock, so versions have no gaps or duplicates; checked against `expectedVersion` for optimistic concurrency |
| `first_ts` | timestamptz | `ts` of version 1 | History queries add `ts >= first_ts`, so Postgres skips every partition from before the entity existed (measured: 9 of 183 partitions for a recent entity) |
| `last_ts` | timestamptz | `ts` of the latest event | "Last activity" in discovery, and picks recent entities when sampling field paths for MCP clients |
| `content_hash` | bytea | Hash of the current content | No-change detection in one comparison, without reading history: the basis of "skip unchanged submissions" |
| `row_hash` | bytea | Latest chain link | Becomes the next event's `prev_hash` without reading `audit_event`, keeping the write path to one small row read |
| `snapshot` | jsonb | **Full current state** | Serves "current state" reads with no rebuild; the base the next delta is computed against; searched by `POST /v1/search/current` and sampled by `list_fields` |
| `last_bucket` | text | `<retention_class>:<YYYY-MM>` of the latest event | Detects when the next event lands in a different partition, which forces a keyframe so partitions stay self-contained |
| `versions_since_snap` | integer | Events since the last keyframe | Decides when the next keyframe is due (`snapshot_every`) without reading history |
| `last_idempotency_key` | text | Key of the latest stored write; only the latest is kept | A retried request (client timeout, relay redelivery) stores nothing the second time. Kept on the head row so the check costs nothing extra |

The write path locks this row `FOR UPDATE`, so concurrent writes to one entity are serialised and each gets the
next version. Writes to different entities run in parallel. `POST /v1/search/current` and the MCP current-state
tools search this table (one row per entity) instead of the history.

## Indexes on `audit_event`

Defined on the parent, so Postgres creates each one on every partition: each index is only as large as one month
of one retention class.

| Index | Columns | Used by |
|---|---|---|
| `audit_event_entity_idx` | `(tenant_id, entity_type, entity_id, version DESC)` | Entity history, version lookup, rebuilding a version, changes since a version, chain verification |
| `audit_event_actor_idx` | `(tenant_id, actor_id, ts DESC)` where `actor_id` is not null | "What did this person do?" |
| `audit_event_tenant_ts` | `(tenant_id, ts DESC, id DESC)` | The audit stream and `/v1/search` with a time range: newest first, keyset pagination on `(ts, id)` |
| `audit_event_corr_idx` | `(tenant_id, correlation_id)` where not null | Everything in one business operation |
| `audit_event_ts_brin` | BRIN `(ts)` | Wide time-range scans (tiny index; rows arrive in `ts` order) |
| `audit_event_paths_gin` | GIN `(changed_paths)` | "Which events changed `status`?" (`changedPathsAny`) |
| `audit_event_tags_gin` | GIN `(tags)` | Tag filters |

Not indexed: `occurred_at` (filters on it use `COALESCE(occurred_at, ts)`, so combine them with an indexed filter),
`action`, `event_kind`, `source` and payload contents. Every index costs write time on every event: the two GIN
indexes are the most expensive, and an installation that doesn't search by tags or changed paths can drop them.

## Partitioning

```
audit_event                      PARTITION BY LIST (retention_class)
├── audit_event_rc1              FOR VALUES IN (1)   PARTITION BY RANGE (ts)
│   ├── audit_event_rc1_2026_10  FROM ('2026-10-01') TO ('2026-11-01')
│   ├── audit_event_rc1_2026_11
│   └── …                        (created 3 months ahead)
├── audit_event_rc2              FOR VALUES IN (2)   …
└── audit_event_rc3              FOR VALUES IN (3)   …
```

- **First level: retention class.** Each entity type is assigned a class, and each class has its own retention.
  Expiry then means dropping whole partitions of one class.
- **Second level: calendar month of `ts`** (UTC). Monthly is fixed in the code today (`partitions.ts` and the
  keyframe bucket in `policy.ts`).
- **Creation:** the leased `partitions` job creates the current month plus `AUDIT_PARTITION_MONTHS_AHEAD`
  (default 3) for every class; a write whose month is missing creates it on the spot and retries. DDL is
  serialised across pods by a transaction-level advisory lock.
- **No DEFAULT partition**, on purpose: it would block `DETACH … CONCURRENTLY`.
- **Retention:** the leased `retention` job finds months older than `retain_months`, archives each to gzipped
  NDJSON (`<partition>.ndjson.gz`, local disk or Azure Blob, with row count and SHA-256 recorded),
  `DETACH PARTITION … CONCURRENTLY`, drops it and writes a `purge_log` row. Off by default
  (`AUDIT_RETENTION_ENABLED=false`, `AUDIT_RETENTION_DRY_RUN=true`). The Azure Blob archiver has not been run
  against real Azure.

How entity-history reads perform across these partitions is measured in
[`research/partition-history/`](../research/partition-history/README.md) and summarised in
[`DESIGN.md`](DESIGN.md#entity-history-across-time-partitions).

## `entity_type_config`

Per-entity-type policy. Lookup order: the tenant's row, then the `'*'` row (all tenants), then the built-in
defaults. Cached in each pod for `AUDIT_CONFIG_CACHE_TTL_SEC` (30 s), so a change takes up to that long to apply
everywhere.

| Column | Default | Meaning | Why it exists |
|---|---|---|---|
| `tenant_id` | `'*'` | Tenant, or `'*'` for all | One default for every tenant, with per-tenant overrides |
| `entity_type` | — | Entity type | Policy is per type, because types differ (a course vs a high-frequency progress record) |
| `on_no_change` | `skip` | `skip` / `save` / `eventOnly`; a request can override it | "Don't store unchanged unless configured": `save` for types where every confirmation matters, `eventOnly` to record that something happened without a payload |
| `ignore_paths` | `{}` | Paths removed before hashing and storing, e.g. `meta.updatedAt`, `lines[].etag` | Stops volatile fields (timestamps, ETags, sync counters) from making every resubmission look like a change, and keeps them out of storage |
| `array_keys` | `{id}` | Fields that identify array elements for diffs | Without them, inserting one array element looks like every later element changed; with them, diffs match elements by identity |
| `snapshot_every` | 50 | Keyframe interval in versions | The trade-off between storage (fewer snapshots) and rebuild cost (fewer deltas to apply) |
| `retention_class` | 1 | Retention class for new events | Different kinds of records have different legal retention periods |
| `max_payload_bytes` | 1,048,576 | Larger payloads are rejected with 413 | Protects the write path and storage from oversized payloads |
| `updated_at` | now() | Last change | When the policy last changed |

Changes are overwritten in place, with no history: there is no record of which `ignore_paths` applied to an event
written last year. Changing `ignore_paths` or `array_keys` changes how the next write of each entity compares, so
the first event after the change can show the newly kept or dropped fields as changed.

## `retention_class`

| `id` | `name` | `retain_months` | `archive` |
|---|---|---|---|
| 1 | `standard` | 84 (7 years) | true |
| 2 | `short` | 12 | true |
| 3 | `indefinite` | null (kept forever) | true |

## `event_flag`

Admin decisions about events: "this event is invalid" or "reinstate it". **The event itself is never changed.** The
latest flag for an event decides whether it is currently invalid. Why and how: [`DESIGN.md`](DESIGN.md#invalidating-events-admin-flags).

| Column | Type | Meaning | Why it exists |
|---|---|---|---|
| `id` | bigint identity | Primary key | Orders decisions unambiguously: the latest flag for an event decides its status |
| `tenant_id` | text | Tenant, from the admin's credential | Tenant isolation, as for events; each tenant's decisions form one hash chain |
| `event_id` | uuid | The `audit_event.id` the decision is about | Points at the event without changing it |
| `event_ts`, `retention_class` | timestamptz, smallint | Copied from the event | Pin the event to exactly one partition when it is read back for the admin views |
| `entity_type`, `entity_id`, `event_version` | text, text, integer | Copied from the event | The decision log reads without a join, and still names the event after retention has dropped it |
| `action` | text | `INVALIDATE` or `REINSTATE` | Decisions are reversible without deleting anything; both directions stay on record |
| `reason` | text | Required, at least 10 characters (API check and CHECK constraint) | Every decision must be explained: the point of auditing the auditors |
| `ticket` | text | Optional incident or change reference | Links the decision to the organisation's own process |
| `actor_id` | text | The authenticated principal | Who decided, from the credential, so it can't be claimed falsely |
| `on_behalf_of` | text | Optional person named by the caller; **not verified** | With API keys the principal is often a system (the dashboard); this records the human it acted for, until Entra ID identifies people directly |
| `ts` | timestamptz | When the decision was made (real time) | Shows when an event stopped (or started again) being trusted |
| `prev_hash`, `row_hash` | bytea | Per-tenant hash chain: `row_hash = SHA-256(prev_hash ‖ canonical_json({tenant, event, action, reason, ticket, actor, onBehalfOf, ts}))` | Makes an edited, removed or reordered decision detectable (`GET /v1/admin/flags/verify`) |

Indexes: `(tenant_id, event_id, id DESC)` for "is this event invalid?", `(tenant_id, id DESC)` for the decision log,
`(tenant_id, entity_type, entity_id, id DESC)` for one entity's decisions.

**How reads use it.** Invalid events are returned like any other. Search, history and changes-since results look up
the latest flag for the events on the page and attach it as `invalidated` (or `null`). With `invalid: "exclude"` or
`"only"` the query adds `NOT EXISTS` / `EXISTS (an INVALIDATE flag for this event with no later flag)`, which
Postgres runs as a hash (anti-)join (`src/store/validity.ts`). Current state and version rebuilds always use every
event.
**Privileges:** like `audit_event`, the app role needs only `INSERT` and `SELECT`.

## Operational tables

**`job_lease`** `(job PK, owner, expires_at)`: leader election for the in-pod jobs (`partitions`, `retention`).
A pod runs a job only while it holds an unexpired lease row. A row lease rather than a session advisory lock
because connections may go through a transaction-mode pooler.

**`purge_log`** `(id, partition_name, retention_class, range_from, range_to, row_count, archive_uri,
archive_sha256, purged_at)`: one row per dropped partition: the record that history was removed on purpose, and
where its archive is.

**`access_log`** `(id uuid PK, ts, principal, tenant_id, channel, operation, args jsonb, status, duration_ms,
result_rows, error)`: one row per MCP tool call (`channel = 'mcp'`, `operation` = tool name, `args` truncated to a
few KB). Indexed on `ts` and `(principal, ts)`. Not partitioned; partition it like `audit_event` if read volume
gets large.

## `audit_outbox` (in each client database)

Holds audit events written in the same transaction as the business change, until the relay delivers them. Created
by `outboxDdl()` or `docs/outbox.sql`; rows are added by `AuditOutbox.enqueue(tx, …)` or the SQL function
`audit_outbox_add()`.

| Column | Meaning | Why it exists |
|---|---|---|
| `id` bigserial PK | Delivery order; the relay sends `idempotencyKey = "outbox:<id>"` | Rows are delivered in `id` order, the order they were written (per-entity order holds because the business row is locked in the same transaction), and a redelivery after a crash is recognised as the same request |
| `tenant_id` | Optional; the relay source's `tenantId` is used otherwise | One database can serve several tenants |
| `entity_type`, `entity_id`, `payload` jsonb | What to audit: the entity's full current state | The same contract as `submit()`: send the state, and the audit service works out what changed |
| `action`, `actor_id`, `actor_name`, `actor_type`, `reason`, `correlation_id`, `tags` | Sent as-is; `audit_outbox_add()` takes the actor from the session settings `app.audit_actor_*` | Preserves who and why from inside a stored procedure, where there is no request object |
| `occurred_at` | When the change committed in the client database | Becomes `audit_event.occurred_at`, so a delivery delay doesn't distort business time |
| `status` | `pending` → `done`, or `failed` for a row rejected for its content (a 4xx other than 401, 403, 408, 425 and 429), parked and not retried. 401 and 403 mean the relay's key is wrong: the relay pauses and retries, leaving rows `pending` | A bad row can't block the queue; a bad key can't silently discard rows |
| `attempts`, `last_error` | Delivery attempts and the last error | Diagnosing parked or slow rows |
| `created_at`, `done_at` | When written and delivered; `done` rows older than `purgeDoneAfterHours` (24) are deleted | Delivery lag is measurable (`oldestPendingSeconds`), and delivered rows don't grow the client database |

Index: `(id) WHERE status = 'pending'`, so finding the next batch stays cheap however many delivered rows are
waiting to be purged. The relay takes `pg_advisory_xact_lock` per table, reads up to 50 pending rows in id order,
sends them one at a time, and stops the round at the first transient error so later rows never overtake an earlier
one.

## Idempotency, duplicates and ordering

- **Retry of the same request** (same `idempotencyKey` as the entity's latest stored write): nothing stored, reply
  `200` with `deduplicated: true`. Covers client retries after a timeout and relay redelivery after a crash.
- **Same content again** (equal `content_hash`): handled by `on_no_change`: nothing stored, an
  `UNCHANGED_RECORDED` snapshot, or an `EVENT_ONLY` row. Never stored as a "duplicate".
- **Out-of-order or late events** are accepted and recorded in receive order. `version` and `ts` follow arrival;
  `occurred_at` keeps the source's time. An old event replayed after a newer one, with different content, is
  recorded as a new change. Callers that must prevent that pass `expectedVersion` (409 on mismatch). This is a
  deliberate choice ([`DECISIONS-2026-11.md`](DECISIONS-2026-11.md), D10).

## Example

An `employee` entity updated twice, the second time changing only `address.city`:

| version | event_kind | payload_kind | changed_paths | snapshot | delta |
|---|---|---|---|---|---|
| 1 | CHANGED | SNAPSHOT | `{}` | `{"name":"A. Lee","address":{"city":"Leeds"},"level":4}` | — |
| 2 | CHANGED | DELTA | `{address,address.city}` | — | `{"address":{"city":["Leeds","York"]}}` |

and `entity_head` then holds `version = 2` and the full current `snapshot`.
