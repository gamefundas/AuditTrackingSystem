# Data model

Every table the audit service and its clients use: what each column means, who writes it, how it is indexed and
partitioned, and how the tables work together. The schema is `packages/audit-service/migrations/001_init.sql` and
`002_access_log.sql`; partitions are created at run time by `src/maintenance/partitions.ts`. The outbox table lives
in each **client** database (`packages/audit-client/src/postgres-outbox.ts`, `docs/outbox.sql`).

Why the model is shaped this way is in [`DESIGN.md`](DESIGN.md).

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

| Column | Type | Null | Meaning |
|---|---|---|---|
| `id` | uuid | no | UUIDv7: the first 48 bits are the receive time in ms, so ids sort by time and inserts go to the end of the index |
| `tenant_id` | text | no | Tenant, from the credential |
| `entity_type` | text | no | Entity type |
| `entity_id` | text | no | Entity id |
| `version` | integer | no | This entity's event number, starting at 1. Unique per entity, enforced through `entity_head` (below) |
| `ts` | timestamptz | no | **Server receive time.** The partition key. Monotonic per entity |
| `occurred_at` | timestamptz | yes | When the source says the change happened (client-supplied; the outbox's `occurred_at`). May be out of order; not indexed |
| `action` | text | no | Client's verb: `CREATE`, `UPDATE`, `DELETE`, `COMPLETE`, … Default `UPSERT` |
| `actor_id` | text | yes | Who made the change (user id, service id) |
| `actor_type` | text | yes | `user`, `service`, `system`, … (free text) |
| `actor_name` | text | yes | Display name **copied at write time**, so history shows the name as it was |
| `source` | text | yes | Sending system, e.g. `completion-service` or `outbox:<relay source name>` |
| `correlation_id` | text | yes | Ties events from one business operation or request together |
| `reason` | text | yes | Free-text justification |
| `tags` | text[] | no | Free labels for search, default `{}` |
| `event_kind` | text | no | `CHANGED`, `UNCHANGED_RECORDED` or `EVENT_ONLY` ([below](#event-kinds-and-payload-kinds)) |
| `payload_kind` | text | no | `SNAPSHOT`, `DELTA` or `NONE`: which payload column is filled |
| `snapshot` | jsonb | yes | The full payload (after `ignorePaths` are removed), when `payload_kind = SNAPSHOT` |
| `delta` | jsonb | yes | jsondiffpatch delta from the previous version (old and new values), when the content changed |
| `payload_ref` | text | yes | **Reserved**, not written: a future pointer to a large payload stored in Blob |
| `changed_paths` | text[] | no | Every path the delta touches, with all ancestors: changing `address.city` gives `{address, address.city}`; array elements use `[]` (`lines`, `lines[]`, `lines[].qty`) |
| `content_hash` | bytea | no | SHA-256 of the canonical JSON of the payload after `ignorePaths`. Equal hashes mean equal content |
| `prev_hash` | bytea | yes | The previous event's `row_hash` for this entity; null for version 1 |
| `row_hash` | bytea | no | Hash-chain link ([below](#hash-chain)) |
| `schema_version` | smallint | no | **Reserved**, always 1: the API doesn't set it |
| `retention_class` | smallint | no | Copied from the entity type's policy at write time. First partition key |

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
backlog). Actor name, source, correlation id, reason and tags aren't in the hash.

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

| Column | Type | Meaning |
|---|---|---|
| `tenant_id`, `entity_type`, `entity_id` | text | Primary key |
| `version` | integer | Current version (latest stored event) |
| `first_ts` | timestamptz | `ts` of version 1. History queries add `ts >= first_ts` so Postgres skips all earlier partitions |
| `last_ts` | timestamptz | `ts` of the latest event |
| `content_hash` | bytea | Hash of the current content: compared with each new submission to detect "no change" without reading history |
| `row_hash` | bytea | Latest chain link; becomes the next event's `prev_hash` |
| `snapshot` | jsonb | **Full current state.** Serves "current state" reads and is the base for the next delta |
| `last_bucket` | text | `<retention_class>:<YYYY-MM>` of the latest event: a different bucket on the next write forces a keyframe |
| `versions_since_snap` | integer | Events since the last keyframe |
| `last_idempotency_key` | text | Key of the latest stored write. Only the latest key is kept |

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

| Column | Default | Meaning |
|---|---|---|
| `tenant_id` | `'*'` | Tenant, or `'*'` for all |
| `entity_type` | — | Entity type |
| `on_no_change` | `skip` | `skip` / `save` / `eventOnly`, see the event-kind table. A request can override it |
| `ignore_paths` | `{}` | Paths removed before hashing and storing, e.g. `meta.updatedAt`, `lines[].etag`. A replay that differs only in these is "no change" |
| `array_keys` | `{id}` | Fields that identify array elements for diffs, so a reordered or inserted element isn't reported as every later element changing |
| `snapshot_every` | 50 | Keyframe interval in versions; bounds how many deltas a rebuild applies |
| `retention_class` | 1 | Which retention class (and therefore partitions) new events go to |
| `max_payload_bytes` | 1,048,576 | Larger payloads are rejected with 413 |
| `updated_at` | now() | Last change |

Changes are overwritten in place, with no history: there is no record of which `ignore_paths` applied to an event
written last year. Changing `ignore_paths` or `array_keys` changes how the next write of each entity compares, so
the first event after the change can show the newly kept or dropped fields as changed.

## `retention_class`

| `id` | `name` | `retain_months` | `archive` |
|---|---|---|---|
| 1 | `standard` | 84 (7 years) | true |
| 2 | `short` | 12 | true |
| 3 | `indefinite` | null (kept forever) | true |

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

| Column | Meaning |
|---|---|
| `id` bigserial PK | Delivery order. The relay sends `idempotencyKey = "outbox:<id>"` |
| `tenant_id` | Optional; the relay source's `tenantId` is used otherwise |
| `entity_type`, `entity_id`, `payload` jsonb | What to audit: the entity's full current state |
| `action`, `actor_id`, `actor_name`, `actor_type`, `reason`, `correlation_id`, `tags` | Sent as-is. `audit_outbox_add()` takes the actor from the session settings `app.audit_actor_*` |
| `occurred_at` | When the change committed in the client database; becomes `audit_event.occurred_at` |
| `status` | `pending` → `done`, or `failed` for a row the audit service rejected for its content (a 4xx other than 401, 403, 408, 425 and 429), which is parked and not retried. 401 and 403 mean the relay's own key is wrong: the relay pauses and retries, leaving rows `pending` |
| `attempts`, `last_error` | Delivery attempts and the last error |
| `created_at`, `done_at` | `done` rows older than `purgeDoneAfterHours` (24) are deleted |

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
  deliberate choice ([`DECISIONS-2026-11.md`](DECISIONS-2026-11.md), D9).

## Example

An `employee` entity updated twice, the second time changing only `address.city`:

| version | event_kind | payload_kind | changed_paths | snapshot | delta |
|---|---|---|---|---|---|
| 1 | CHANGED | SNAPSHOT | `{}` | `{"name":"A. Lee","address":{"city":"Leeds"},"level":4}` | — |
| 2 | CHANGED | DELTA | `{address,address.city}` | — | `{"address":{"city":["Leeds","York"]}}` |

and `entity_head` then holds `version = 2` and the full current `snapshot`.
