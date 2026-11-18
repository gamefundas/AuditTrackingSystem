# Cross-database reporting: federation benchmarks (October 2026)

Research done while deciding how to report across several Postgres databases. **Outcome: don't build reporting
on live federation; replicate into a reporting Postgres with logical replication** (see
[`docs/DECISIONS-2026-11.md`](../../docs/DECISIONS-2026-11.md), decision D6). These scripts are not part of the build.

## Question

Can a federation engine join tables that live in different Postgres databases while using the sources' indexes
and pulling only the rows it needs, the way Red Hat's Teiid used to? How does it compare with the same query in
one database?

## Setup

- Data: the simulator at full scale (`SIM_SCALE=1`). `compliance` holds `employee` (250,000 rows) and
  `compliance_item` (7,420,035); `lms` holds `enrollment` (4,021,335). Real indexes, including
  `employee_pop_idx (service_line, country, level)`, `employee_hire_idx (hire_date)`, `item_employee_idx` and
  `enrollment (employee_id, course_code)` unique.
- Baseline: the same three tables and indexes copied into one database, `single` (`pg_dump -t … | psql single`),
  queried directly from Node with postgres.js.
- Engines: **DuckDB 1.5.5** (`@duckdb/node-api`, official signed `postgres_scanner` extension, 4 threads) and
  **Trino 484** (official Docker image, PostgreSQL connector, one catalog per database).
- Machine: one 4-core VM shared by Postgres 16 and the engine; localhost / Docker-bridge networking; warm caches.
- What Postgres received was captured server-side: `auto_explain` (`log_analyze`, JSON) for DuckDB; for Trino,
  `log_statement = all` plus bind parameters, each statement then replayed with `EXPLAIN ANALYZE` (Trino reads
  through a cursor it closes early, which `auto_explain` does not log). Note that Postgres logs every cursor
  fetch of a Trino query as another `execute` line; the trace counts those, so ignore statement counts and
  per-statement totals in `trino-statements.json` and read each distinct statement's plan instead.
- Timing: 1 warm-up and 5 measured runs per scenario, median. Every scenario returned identical results on every
  engine (checked).

## Scenarios

| | Query |
|---|---|
| S1 | One employee (by id) and their LMS enrollments |
| S2 | 26 employees (Tax Services, ZA, level 6) and their enrollments |
| S3 | 966 recent hires and their enrollments |
| S3b | S3 with the engine's key-list limit raised to 2,000 |
| S4 | One service line (22,688 employees): enrollment status counts |
| S5 | Firm-wide: open enrollments by service line (all rows of both tables) |
| S6 | Same-database join: the 26 employees' compliance items |
| S6b | S6 handed to Postgres as written (`postgres_query()` / Trino `system.query`) |
| S7 | Three-way join for the 26 employees (two databases) |

## Results (ms, median)

| | DuckDB | Trino | Single DB |
|---|---|---|---|
| S1 | 10 (4 with ctid slicing off) | 139 | 1 |
| S2 | 390 | **180** | 2 |
| S3 | 288 | 1,406 | 10 |
| S3b | 264 | **208** | 14 |
| S4 | **401** | 7,185 | 229 |
| S5 | **499** | 2,380 | 623 |
| S6 | 625 | **82** | 1 |
| S6b | **5** | 47 | 1 |
| S7 | 1,370 | **239** | 5 |
| S2 as a manual two-step (fetch keys, then `IN (…)`, DuckDB) | ≈ 40 (19 + 20) | | 2 |
| S3 as a manual two-step, ctid slicing off (DuckDB) | ≈ 42 (19 + 23) | | 9 |

## What each engine sent to Postgres

**DuckDB 1.5.5**
- Pushes projections and column-vs-constant filters (`=`, ranges, `IN (constants)`, `IS NULL`, AND/OR), and copies
  a constant across a join condition (S1's `id = 123456` reached `lms` as `employee_id = 123456`).
- **Does not push join keys found at run time.** S2 read all 4,021,335 enrollment rows to answer for 26 employees.
  DuckDB core does build IN-list and min/max join filters, but none reached the Postgres scans in this version.
- **Text filters lose the index:** it appends `COLLATE "C"` (`service_line = 'Tax Services' COLLATE "C"`), which
  stops Postgres using a btree built with the database's collation (confirmed with `EXPLAIN`).
- Default parallel scans split tables by `ctid` range; selective filters then become per-slice TID range scans.
  `SET pg_use_ctid_scan = false` restores index use for lookups.
- No join or aggregate pushdown within one database; `postgres_query()` sends SQL as written.

**Trino 484**
- Dynamic filtering sends the keys found first as `IN (…)` up to 256 keys by default
  (`domain_compaction_threshold`, per catalog), otherwise a min/max range (S3, S4 fell back to full scans).
- Pushes whole joins and aggregations to Postgres when all tables are in one catalog (S6: one query).
- Text filters keep their index (`"country" = CAST('ZA' AS text)`).
- Fixed overhead of roughly 50-150 ms per query, and large reads are one single-threaded JDBC stream per table.

## Re-running

Needs Postgres 16 at `127.0.0.1:55432` with the simulator seeded at `SIM_SCALE=1` and the `single` copy, and
`log_statement`/`auto_explain` configured as the scripts expect (they toggle them with `ALTER SYSTEM`; reset
afterwards). The scripts read the server log at `/var/tmp/pgsim/pg.log`; adjust `LOG` at the top of each.

```bash
cd research/federation-benchmarks/scripts && npm install
node load.mjs /path/to/postgres_scanner.duckdb_extension     # check the extension loads with signatures enforced
node bench.mjs  /path/to/postgres_scanner.duckdb_extension   # DuckDB main suite  -> results.json
node bench2.mjs /path/to/postgres_scanner.duckdb_extension   # DuckDB follow-ups  -> results-extra.json
node keystep.mjs /path/to/postgres_scanner.duckdb_extension  # key-fetch step timing
# Trino: docker run -d --name trino -p 127.0.0.1:8090:8080 -v $PWD/../trino-catalog:/etc/trino/catalog:ro trinodb/trino:484
node trino.mjs explain && node bench-trino.mjs && node trace-trino.mjs
```

Committed raw results: `results/duckdb-main.json` (`bench.mjs`), `results/duckdb-followups.json` (`bench2.mjs`),
`results/trino-timings.json` (`bench-trino.mjs`) and `results/trino-statements.json` (`trace-trino.mjs`).

`pushdown.mjs` is the first, smaller version of the DuckDB test. With internet access DuckDB installs the
extension itself (`INSTALL postgres`); the sandbox used for this study could not reach DuckDB's extension host, so
the signed binary came from a PyPI repackaging (`duckdb-extension-postgres-scanner`) and was loaded with
`allow_unsigned_extensions` left off, which verifies it is DuckDB's own build. The Trino catalogs point at
`172.17.0.1` (the Docker bridge); change the host for your setup.

## Naming

The simulator's learning-system database and service lines were renamed after these runs (database `lms`,
invented service-line names such as `Tax Services`). The data, row counts and timings are unchanged; the scripts and
recorded results use the new names.

## Caveats

Single machine, synthetic data, warm caches, localhost networking. On Azure, network transfer would widen the gap
in favour of engines that move less data (Trino on selective queries) and slow every full-table read.
