// What does DuckDB send to Postgres for cross-database joins? Runs each query, then prints the SQL
// that Postgres logged (log_statement=all) while it ran, plus timing and row counts.
import { DuckDBInstance } from "@duckdb/node-api";
import { readFileSync, statSync } from "node:fs";

const LOG = "/var/tmp/pgsim/pg.log";
const PG = "host=127.0.0.1 port=55432 user=postgres";
const inst = await DuckDBInstance.create(":memory:");
const con = await inst.connect();
const run = async (sql) => (await con.runAndReadAll(sql)).getRowObjectsJson();

await run("INSTALL postgres; LOAD postgres;");
for (const db of ["compliance", "lms"]) await run(`ATTACH '${PG} dbname=${db}' AS ${db} (TYPE postgres, READ_ONLY)`);
console.log("duckdb", (await run("SELECT version() AS v"))[0].v,
  "| filter pushdown:", JSON.stringify(await run("SELECT name, value FROM duckdb_settings() WHERE name LIKE 'pg_%pushdown%'")));

const sentToPg = (from) => readFileSync(LOG, "utf8").slice(from).split("\n")
  .filter((l) => /statement: |execute /.test(l) && /SELECT|COPY/i.test(l) && !/pg_catalog|information_schema|pg_settings|pg_export_snapshot|current_setting|version\(\)/i.test(l))
  .map((l) => l.replace(/^.*?(statement|execute [^:]*): /, "").replace(/\s+/g, " ").slice(0, 260));

async function scenario(name, sql) {
  await run(sql); // warm (catalog lookups) so the logged statements below are just the data scans
  const from = statSync(LOG).size;
  const t0 = performance.now();
  const rows = await run(sql);
  const ms = Math.round(performance.now() - t0);
  await new Promise((r) => setTimeout(r, 300)); // let the log flush
  console.log(`\n=== ${name}  (${ms} ms, ${rows.length} result rows)`);
  console.log("result:", JSON.stringify(rows.slice(0, 3)));
  for (const s of sentToPg(from)) console.log("  PG <-", s);
}

await scenario("A. one source, filter on indexed key",
  `SELECT id, country, level FROM compliance.public.employee WHERE id = 4242`);

await scenario("B. cross-database join, filter on the join key",
  `SELECT e.id, count(*) AS enrollments FROM compliance.public.employee e
     JOIN lms.public.enrollment en ON en.employee_id = e.id WHERE e.id = 4242 GROUP BY e.id`);

await scenario("C. cross-database join, selective non-key filter (10 employees)",
  `SELECT e.id, count(*) AS enrollments FROM compliance.public.employee e
     JOIN lms.public.enrollment en ON en.employee_id = e.id WHERE e.country = 'ZA' AND e.level = 5 GROUP BY e.id`);

await scenario("D. same-database join (both tables in compliance)",
  `SELECT e.id, count(*) AS items FROM compliance.public.employee e
     JOIN compliance.public.compliance_item i ON i.employee_id = e.id WHERE e.country = 'ZA' AND e.level = 5 GROUP BY e.id`);

await scenario("E. escape hatch: hand the same-database join to Postgres with postgres_query()",
  `SELECT * FROM postgres_query('compliance', $$SELECT e.id, count(*) AS items FROM employee e
     JOIN compliance_item i ON i.employee_id = e.id WHERE e.country = 'ZA' AND e.level = 5 GROUP BY e.id$$)`);

await scenario("F. manual dependent join: resolve the 10 keys first, then send them as an IN list",
  `SELECT employee_id, count(*) AS enrollments FROM lms.public.enrollment
     WHERE employee_id IN (SELECT id FROM compliance.public.employee WHERE country = 'ZA' AND level = 5) GROUP BY 1`);
