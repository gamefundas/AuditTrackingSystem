// Federated (DuckDB over two Postgres databases) vs native (same tables in one Postgres database).
// Phase 1: each scenario once with auto_explain on, to record exactly what Postgres executed for DuckDB.
// Phase 2: timing with auto_explain off: 1 warm-up + 5 runs, median.
import { DuckDBInstance } from "@duckdb/node-api";
import postgres from "postgres";
import { readFileSync, statSync, writeFileSync } from "node:fs";

const LOG = "/var/tmp/pgsim/pg.log";
const EXT = process.argv[2];
const PG = "host=127.0.0.1 port=55432 user=postgres";
const admin = postgres("postgres://postgres@127.0.0.1:55432/postgres", { max: 1, onnotice: () => {} });
const native = postgres("postgres://postgres@127.0.0.1:55432/single", { max: 1, onnotice: () => {} });

const inst = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false", autoload_known_extensions: "false" });
const con = await inst.connect();
const duck = async (s) => (await con.runAndReadAll(s)).getRowObjectsJson();
console.log("duckdb", (await duck("SELECT version() v, current_setting('allow_unsigned_extensions') unsigned"))[0]);
await duck(`LOAD '${EXT}'`);
for (const db of ["compliance", "lms"]) await duck(`ATTACH '${PG} dbname=${db}' AS ${db} (TYPE postgres, READ_ONLY)`);
console.log("threads", (await duck("SELECT current_setting('threads') t"))[0].t);

const SMALL = `e.service_line = 'Tax Services' AND e.country = 'ZA' AND e.level = 6`;
const scenarios = [
  { id: "S1", name: "One employee's LMS enrollments (point lookup)",
    sql: `SELECT e.id, e.email, en.course_code, en.status, en.progress FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.id = 123456` },
  { id: "S1b", name: "S1 with ctid slicing off", pre: "SET pg_use_ctid_scan = false", post: "RESET pg_use_ctid_scan", sameAs: "S1" },
  { id: "S2", name: "Small group (Tax Services, ZA, level 6) and their enrollments",
    sql: `SELECT e.id, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE ${SMALL} GROUP BY e.id` },
  { id: "S3", name: "966 recent hires and their enrollments (above the 50-key IN limit)",
    sql: `SELECT e.id, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.hire_date >= DATE '2026-10-05' GROUP BY e.id` },
  { id: "S3b", name: "S3 with dynamic_or_filter_threshold = 2000", pre: "SET dynamic_or_filter_threshold = 2000", post: "RESET dynamic_or_filter_threshold", sameAs: "S3" },
  { id: "S4", name: "One service line (22,688 employees): enrollment status counts",
    sql: `SELECT en.status, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.service_line = 'Internal Operations' GROUP BY en.status` },
  { id: "S5", name: "Firm-wide: open enrollments by service line (all 250K x 4.0M)",
    sql: `SELECT e.service_line, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id GROUP BY e.service_line` },
  { id: "S6", name: "Same-database join: small group's compliance items (both tables in compliance)",
    sql: `SELECT e.id, count(*) AS n FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id` },
  { id: "S6b", name: "S6 handed to Postgres with postgres_query()", sameAs: "S6",
    duckSql: `SELECT * FROM postgres_query('compliance', $$SELECT e.id, count(*) AS n FROM employee e JOIN compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id$$)` },
  { id: "S7", name: "Three-way: small group's items joined to LMS progress",
    sql: `SELECT i.status, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id
          JOIN {s}enrollment en ON en.employee_id = i.employee_id AND en.course_code = i.course_code WHERE ${SMALL} GROUP BY i.status` },
];
const byId = Object.fromEntries(scenarios.map((s) => [s.id, s]));
for (const s of scenarios) {
  const base = s.sameAs ? byId[s.sameAs] : s;
  s.nativeSql = base.sql.replaceAll("{c}", "").replaceAll("{s}", "");
  s.duckSql ??= base.sql.replaceAll("{c}", "compliance.public.").replaceAll("{s}", "lms.public.");
}

// ---- auto_explain log parsing ----
function plansSince(offset) {
  const text = readFileSync(LOG, "utf8").slice(offset);
  const entries = text.split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
  const out = [];
  for (const e of entries) {
    const m = e.match(/duration: ([\d.]+) ms\s+plan:\s*([\s\S]*)$/);
    if (!m) continue;
    try {
      const j = JSON.parse(m[2].replace(/^\t/gm, ""));
      out.push({ ms: Number(m[1]), query: j["Query Text"], plan: j.Plan });
    } catch {}
  }
  return out;
}
function walk(node, acc = []) { acc.push(node); for (const c of node.Plans ?? []) walk(c, acc); return acc; }
function scanSummary(plan) {
  return walk(plan).filter((n) => /Scan/.test(n["Node Type"]) && n["Relation Name"]).map((n) => ({
    table: n["Relation Name"], node: n["Node Type"], index: n["Index Name"] ?? null,
    rows: n["Actual Rows"] * (n["Actual Loops"] ?? 1), removed: (n["Rows Removed by Filter"] ?? 0) + (n["Rows Removed by Index Recheck"] ?? 0),
  }));
}
const setExplain = async (on) => {
  await admin.unsafe(`ALTER SYSTEM SET auto_explain.log_min_duration = ${on ? 0 : -1}`);
  await admin.unsafe("SELECT pg_reload_conf()");
  await new Promise((r) => setTimeout(r, 700));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (rows) => JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" || /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(Number(v).toFixed(3)) : String(v)]))).map((r) => JSON.stringify(r)).sort());

const results = [];
// ---- phase 1: what did Postgres execute? ----
await setExplain(true);
for (const s of scenarios) {
  if (s.pre) await duck(s.pre);
  const off = statSync(LOG).size;
  const t0 = performance.now();
  const rows = await duck(s.duckSql);
  const ms = performance.now() - t0;
  await sleep(500);
  const all = plansSince(off).filter((p) => /^COPY|postgres_query|SELECT e\.id/.test(p.query ?? "") && !/pg_catalog|information_schema/.test(p.query));
  if (s.post) await duck(s.post);
  const perTable = {};
  let pgMs = 0;
  for (const p of all) {
    pgMs += p.ms;
    for (const sc of scanSummary(p.plan)) {
      const t = (perTable[sc.table] ??= { statements: 0, nodes: new Set(), indexes: new Set(), rowsSent: 0, rowsRemoved: 0, where: null });
      t.nodes.add(sc.node); if (sc.index) t.indexes.add(sc.index); t.rowsRemoved += sc.removed;
    }
    // rows the statement sent back = root node rows; attribute to the (first) scanned table
    const tables = [...new Set(scanSummary(p.plan).map((x) => x.table))];
    const key = tables.length === 1 ? tables[0] : tables.join("+");
    const t = (perTable[key] ??= { statements: 0, nodes: new Set(), indexes: new Set(), rowsSent: 0, rowsRemoved: 0, where: null });
    t.statements++; t.rowsSent += p.plan["Actual Rows"] * (p.plan["Actual Loops"] ?? 1);
    const w = (p.query.match(/WHERE ([\s\S]*?)\) TO STDOUT/) ?? [])[1];
    if (w && !t.where) t.where = w.replace(/ctid BETWEEN '\(\d+,0\)'::tid AND '\(\d+,0\)'::tid( AND )?/, "<ctid slice> ").replace(/\s+/g, " ").slice(0, 220);
  }
  results.push({ id: s.id, name: s.name, firstRunMs: Math.round(ms), resultRows: rows.length, pgExecMs: Math.round(pgMs),
    tables: Object.fromEntries(Object.entries(perTable).filter(([, v]) => v.statements).map(([k, v]) => [k, { ...v, nodes: [...v.nodes], indexes: [...v.indexes] }])) });
  console.log(`[explain] ${s.id} ${rows.length} rows, ${all.length} statements`);
}
// native plans (index use) from the same phase
const nativePlans = {};
for (const s of scenarios.filter((x) => !x.sameAs)) {
  const off = statSync(LOG).size;
  await native.unsafe(s.nativeSql);
  await sleep(500);
  const p = plansSince(off).find((x) => (x.query ?? "").includes("FROM employee e"));
  if (p) nativePlans[s.id] = { ms: Math.round(p.ms), scans: scanSummary(p.plan).map((x) => `${x.table}:${x.node}${x.index ? "(" + x.index + ")" : ""}`) };
}
await setExplain(false);

// ---- phase 2: timing ----
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
for (const r of results) {
  const s = byId[r.id];
  const dT = [], nT = [];
  let dRows, nRows;
  for (let i = 0; i < 6; i++) {
    if (s.pre) await duck(s.pre);
    let t = performance.now(); dRows = await duck(s.duckSql); if (i) dT.push(performance.now() - t);
    if (s.post) await duck(s.post);
    t = performance.now(); nRows = await native.unsafe(s.nativeSql); if (i) nT.push(performance.now() - t);
  }
  r.duckMs = Math.round(median(dT)); r.nativeMs = Math.round(median(nT));
  r.sameResult = norm(dRows) === norm(nRows.map((x) => ({ ...x })));
  r.native = nativePlans[s.sameAs ?? s.id];
  console.log(`[time] ${r.id} duck ${r.duckMs} ms, native ${r.nativeMs} ms, same=${r.sameResult}`);
}
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
await admin.end(); await native.end();
