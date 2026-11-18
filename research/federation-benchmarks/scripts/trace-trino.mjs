// Capture the SQL + bind parameters Trino sends to Postgres (log_statement=all), then replay each data
// statement with EXPLAIN (ANALYZE) on its source database to get plan, index use and rows returned.
import postgres from "postgres";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { trino } from "./trino.mjs";

const LOG = "/var/tmp/pgsim/pg.log";
const admin = postgres("postgres://postgres@127.0.0.1:55432/postgres", { max: 1, onnotice: () => {} });
const dbs = { compliance: postgres("postgres://postgres@127.0.0.1:55432/compliance", { max: 1 }), lms: postgres("postgres://postgres@127.0.0.1:55432/lms", { max: 1 }) };
const dbOf = (sql) => (/"enrollment"/.test(sql) ? "lms" : "compliance");

const SMALL = `e.service_line = 'Tax Services' AND e.country = 'ZA' AND e.level = 6`;
const q = (s) => s.replaceAll("'", "''");
const P = (s) => s.replaceAll("{c}", "compliance.public.").replaceAll("{s}", "lms.public.");
const scenarios = [
  ["S1", P(`SELECT e.id, e.email, en.course_code, en.status, en.progress FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.id = 123456`)],
  ["S2", P(`SELECT e.id, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`)],
  ["S3", P(`SELECT e.id, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.hire_date >= DATE '2026-10-05' GROUP BY e.id`)],
  ["S3b", P(`SELECT e.id, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.hire_date >= DATE '2026-10-05' GROUP BY e.id`), { "lms.domain_compaction_threshold": 2000 }],
  ["S4", P(`SELECT en.status, count(*) AS n FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id WHERE e.service_line = 'Internal Operations' GROUP BY en.status`)],
  ["S5", P(`SELECT e.service_line, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {s}enrollment en ON en.employee_id = e.id GROUP BY e.service_line`)],
  ["S6", P(`SELECT e.id, count(*) AS n FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`)],
  ["S6b", `SELECT * FROM TABLE(compliance.system.query(query => '${q(`SELECT e.id, count(*) AS n FROM employee e JOIN compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`)}'))`],
  ["S7", P(`SELECT i.status, count(*) AS n, round(avg(en.progress), 4) AS p FROM {c}employee e JOIN {c}compliance_item i ON i.employee_id = e.id JOIN {s}enrollment en ON en.employee_id = i.employee_id AND en.course_code = i.course_code WHERE ${SMALL} GROUP BY i.status`)],
];

const setLog = async (v) => { await admin.unsafe(`ALTER SYSTEM SET log_statement = '${v}'`); await admin.unsafe("SELECT pg_reload_conf()"); await new Promise((r) => setTimeout(r, 700)); };
function captured(offset) {
  const es = readFileSync(LOG, "utf8").slice(offset).split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
  const out = [];
  for (let i = 0; i < es.length; i++) {
    const m = es[i].match(/LOG:\s+(?:execute [^:]*|statement): ([\s\S]*)$/);
    if (!m) continue;
    let sql = m[1].trim();
    if (!/"public"\.|FROM employee e/.test(sql) || /pg_catalog|pg_stats|pg_class|pg_namespace|information_schema/.test(sql)) continue;
    const d = (es[i + 1] ?? "").match(/DETAIL:\s+Parameters: ([\s\S]*)$/i);
    if (d) {
      const params = Object.fromEntries([...d[1].matchAll(/\$(\d+) = ('(?:[^']|'')*'|NULL)/g)].map((x) => [x[1], x[2]]));
      sql = sql.replace(/\$(\d+)\b/g, (_, n) => params[n] ?? `$${n}`);
    }
    out.push(sql);
  }
  return out;
}
const walk = (n, a = []) => { a.push(n); for (const c of n.Plans ?? []) walk(c, a); return a; };

const report = [];
for (const [id, sql, session] of scenarios) {
  await trino(sql, { session: session ?? {} }); // warm
  await setLog("all");
  const off = statSync(LOG).size;
  const rows = await trino(sql, { session: session ?? {} });
  await new Promise((r) => setTimeout(r, 600));
  await setLog("none");
  const stmts = captured(off);
  const sent = [];
  for (const s of stmts) {
    const [{ "QUERY PLAN": [plan] }] = await dbs[dbOf(s)].unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${s}`);
    const scans = walk(plan.Plan).filter((n) => n["Relation Name"]).map((n) => `${n["Relation Name"]}:${n["Node Type"]}${n["Index Name"] ? "(" + n["Index Name"] + ")" : ""}`);
    sent.push({ db: dbOf(s), rows: plan.Plan["Actual Rows"], ms: Math.round(plan["Execution Time"] * 10) / 10, scans, sql: s.replace(/\s+/g, " ").slice(0, 400) });
  }
  report.push({ id, resultRows: rows.length, statements: sent });
  console.log(`\n=== ${id}: ${rows.length} result rows, ${sent.length} Postgres statements`);
  for (const s of sent) console.log(`  [${s.db}] rows=${s.rows} ${s.ms}ms ${s.scans.join(", ")}\n      ${s.sql.slice(0, 300)}`);
}
writeFileSync(new URL("./trace-trino.json", import.meta.url), JSON.stringify(report, null, 2));
await admin.end(); for (const d of Object.values(dbs)) await d.end();
