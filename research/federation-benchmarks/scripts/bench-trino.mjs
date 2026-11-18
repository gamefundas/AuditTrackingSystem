// Same scenarios as bench.mjs, run through Trino (PostgreSQL connector, one catalog per database).
// Phase 1: auto_explain on, one run each, to record what Postgres executed. Phase 2: auto_explain off, 1 warm-up + 5 runs, median.
import postgres from "postgres";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { trino } from "./trino.mjs";

const LOG = "/var/tmp/pgsim/pg.log";
const admin = postgres("postgres://postgres@127.0.0.1:55432/postgres", { max: 1, onnotice: () => {} });
const native = postgres("postgres://postgres@127.0.0.1:55432/single", { max: 1, onnotice: () => {} });

const SMALL = `e.service_line = 'Tax Services' AND e.country = 'ZA' AND e.level = 6`;
const q = (s) => s.replaceAll("'", "''");
const scenarios = [
  { id: "S1", sql: `SELECT e.id, e.email, en.course_code, en.status, en.progress FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.id = 123456` },
  { id: "S2", sql: `SELECT e.id, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE ${SMALL} GROUP BY e.id` },
  { id: "S3", sql: `SELECT e.id, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.hire_date >= DATE '2026-10-05' GROUP BY e.id` },
  { id: "S3b", sameAs: "S3", session: { "lms.domain_compaction_threshold": 2000 } },
  { id: "S4", sql: `SELECT en.status, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.service_line = 'Internal Operations' GROUP BY en.status` },
  { id: "S5", sql: `SELECT e.service_line, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id GROUP BY e.service_line` },
  { id: "S6", sql: `SELECT e.id, count(*) AS n FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id` },
  { id: "S6b", sameAs: "S6", trinoSql: `SELECT * FROM TABLE(compliance.system.query(query => '${q(`SELECT e.id, count(*) AS n FROM employee e JOIN compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`)}'))` },
  { id: "S7", sql: `SELECT i.status, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id
          JOIN {s}enrollment en ON en.employee_id = i.employee_id AND en.course_code = i.course_code WHERE ${SMALL} GROUP BY i.status` },
];
const byId = Object.fromEntries(scenarios.map((s) => [s.id, s]));
for (const s of scenarios) {
  const base = s.sameAs ? byId[s.sameAs] : s;
  s.nativeSql = base.sql.replaceAll("{c}", "").replaceAll("{s}", "");
  s.trinoSql ??= base.sql.replaceAll("{c}", "compliance.public.").replaceAll("{s}", "lms.public.");
}
const run = (s) => trino(s.trinoSql, { session: s.session ?? {} });

function plansSince(offset) {
  const out = [];
  for (const e of readFileSync(LOG, "utf8").slice(offset).split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/)) {
    const m = e.match(/duration: ([\d.]+) ms\s+plan:\s*([\s\S]*)$/);
    if (!m) continue;
    try { const j = JSON.parse(m[2].replace(/^\t/gm, "")); out.push({ ms: Number(m[1]), query: j["Query Text"], plan: j.Plan }); } catch {}
  }
  return out;
}
const walk = (n, a = []) => { a.push(n); for (const c of n.Plans ?? []) walk(c, a); return a; };
const scans = (plan) => walk(plan).filter((n) => /Scan/.test(n["Node Type"]) && n["Relation Name"]).map((n) => ({ table: n["Relation Name"], node: n["Node Type"], index: n["Index Name"] ?? null, removed: (n["Rows Removed by Filter"] ?? 0) }));
const setExplain = async (on) => { await admin.unsafe(`ALTER SYSTEM SET auto_explain.log_min_duration = ${on ? 0 : -1}`); await admin.unsafe("SELECT pg_reload_conf()"); await new Promise((r) => setTimeout(r, 700)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (rows) => JSON.stringify(rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(Number(v).toFixed(3)) : String(v)])))).sort());

// warm the JVM: run every scenario twice before measuring anything
for (let i = 0; i < 2; i++) for (const s of scenarios) await run(s);

const results = [];
await setExplain(true);
for (const s of scenarios) {
  const off = statSync(LOG).size;
  const rows = await run(s);
  await sleep(600);
  const ps = plansSince(off).filter((p) => /"public"\.|FROM employee e/.test(p.query ?? "") && !/pg_catalog|pg_stats|pg_class|information_schema/.test(p.query));
  const perTable = {};
  let pgMs = 0;
  for (const p of ps) {
    pgMs += p.ms;
    const sc = scans(p.plan), key = [...new Set(sc.map((x) => x.table))].join("+");
    const t = (perTable[key] ??= { statements: 0, nodes: new Set(), indexes: new Set(), rowsSent: 0, rowsRemoved: 0, sql: null });
    t.statements++; t.rowsSent += p.plan["Actual Rows"] * (p.plan["Actual Loops"] ?? 1);
    for (const x of sc) { t.nodes.add(x.node); if (x.index) t.indexes.add(x.index); t.rowsRemoved += x.removed; }
    t.sql ??= p.query.replace(/\s+/g, " ").slice(0, 300);
  }
  results.push({ id: s.id, resultRows: rows.length, pgExecMs: Math.round(pgMs),
    tables: Object.fromEntries(Object.entries(perTable).map(([k, v]) => [k, { ...v, nodes: [...v.nodes], indexes: [...v.indexes] }])) });
  console.log(`[explain] ${s.id}: ${rows.length} rows, ${ps.length} Postgres statements`);
}
await setExplain(false);

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
for (const r of results) {
  const s = byId[r.id];
  const tT = [], nT = [];
  let tRows, nRows;
  for (let i = 0; i < 6; i++) {
    let t = performance.now(); tRows = await run(s); if (i) tT.push(performance.now() - t);
    t = performance.now(); nRows = await native.unsafe(s.nativeSql); if (i) nT.push(performance.now() - t);
  }
  r.trinoMs = Math.round(median(tT)); r.nativeMs = Math.round(median(nT));
  r.sameResult = norm(tRows) === norm(nRows.map((x) => ({ ...x })));
  console.log(`[time] ${r.id} trino ${r.trinoMs} ms, native ${r.nativeMs} ms, same=${r.sameResult}`);
}
writeFileSync(new URL("./results-trino.json", import.meta.url), JSON.stringify(results, null, 2));
await admin.end(); await native.end();
