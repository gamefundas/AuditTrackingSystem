# Entity history across time partitions (November 2026)

**Question.** `audit_event` is partitioned by receive time (`ts`), monthly, under each retention class. A request
for one entity's history doesn't know which months hold its events. Does reading the history of a long-lived
entity become slow?

**Answer.** Not at the scale measured: reading the newest 50 events of an entity whose events span all
84 months of standard retention took about **1.2-3.8 ms** of execution. The cost to watch is **query planning**,
which is about 15 ms on every call when the plan isn't cached (pooler mode with prepared statements off) and
negligible once Postgres caches a generic plan. Details below; design consequences are in
[`docs/DESIGN.md`](../../docs/DESIGN.md#entity-history-across-time-partitions).

## Setup

- Postgres 16, local, 4 vCPU sandbox, `shared_buffers = 512MB`, warm cache, `fsync = off` (a dev setting; it
  doesn't affect reads).
- The real schema (`packages/audit-service/migrations/001_init.sql`, all 7 indexes) with **183 partitions**:
  85 monthly partitions for class 1 (standard, 84 months plus one ahead), 85 for class 3 (indefinite, the same
  span) and 13 for class 2 (short, 12 months plus one ahead).
- **7.8 million events, 3.8 GB** including indexes:
  - class 1: 200,000 long-lived `employee` entities × 25 versions spread evenly over 7 years (5M rows), plus
    20,000 recent `employee` entities × 10 versions, all in October 2026;
  - class 3: 100,000 `policy` entities over 7 years (2M); class 2: 300,000 `login` entities over 12 months (0.6M).
- Query shape: the one `listVersions` in `packages/audit-service/src/store/read.ts` uses, `WHERE tenant, type,
  id AND ts >= entity_head.first_ts ORDER BY version DESC LIMIT 50`.

## Results

`plan_ms` in the first table is the first query on a new connection, so it includes loading metadata for every
partition; the same plan takes about 15 ms on a warm connection (second table). Execution is the median of 5 runs.

| Query | Partitions scanned | Buffers | Planning (ms) | Execution (ms) |
|---|---|---|---|---|
| Long-lived entity, no `ts` bound | 183 | 447 | 61 | 3.8 |
| Long-lived entity, `ts >= first_ts` (as the code does) | 183 | 447 | 47 | 3.9 |
| Long-lived entity, `ts >= first_ts` and `retention_class = 1` | 85 | 121 | 30 | 1.6 |
| Recent entity, no `ts` bound | 183 | 432 | 42 | 3.2 |
| Recent entity, `ts >= first_ts` (as the code does) | **9** | 16 | 4.5 | **0.16** |

Same query as a prepared statement on one connection, 10 calls for different long-lived entities, default
`plan_cache_mode`:

| Calls | Planning (ms) | Execution (ms) |
|---|---|---|
| 1 (new connection) | 46 | 3.8 |
| 2-6 (custom plans) | 14-19 | 1.6-2.9 |
| 7-10 (generic plan cached, runtime partition pruning) | **0.03-0.07** | 1.2-1.5 |

A generic plan for a recent entity prunes at execution time (`Subplans Removed: 82` of 85 class-1 partitions)
and ran in 0.05-0.1 ms.

## What this shows

1. **Execution cost grows with the number of partitions an entity's life spans, not with table size.** Each
   partition costs one probe of the small per-partition index `(tenant_id, entity_type, entity_id, version DESC)`:
   2-3 pages. A 7-year entity touched 447 pages; a one-month entity touched 16.
2. **The `ts >= entity_head.first_ts` bound already in the code prunes everything before the entity existed**,
   which is most partitions for most entities (recent entity: 9 of 183).
3. **It doesn't prune other retention classes.** Partitions of classes the entity type doesn't use are probed
   too (they return nothing). Adding the class halved the work here (183 → 85 partitions).
4. **Planning dominates when plans aren't cached.** Without a cached plan, Postgres plans against every
   partition that survives plan-time pruning on every call: about 15 ms warm on 183 partitions. With the default
   `prepare: true` the plan is cached after 5 calls per connection; in pooler mode (`AUDIT_TEST_PREPARE=false`,
   `prepare: false` in production behind an old PgBouncer) it never is.
5. **Cold cache estimate (not measured):** 447 pages read from disk one after another. At roughly 0.5-1 ms per
   random read on Azure Premium SSD that is about 0.2-0.5 s for the first read of a 7-year entity's history, then
   warm.

## Re-running

```bash
cd research/partition-history
psql -h 127.0.0.1 -p 55432 -U postgres -f setup.sql      # creates database partbench (drops it if present)
psql -h 127.0.0.1 -p 55432 -U postgres -d partbench -f load.sql   # about 2 minutes
./history-queries.sh
```

Raw output of the run in the tables: `results.txt`.

Caveats: one machine, warm cache, synthetic narrow rows (small deltas, no snapshots), one tenant.
