import postgres from "postgres";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SimConfig } from "./config.js";
import { COMPLIANCE_DDL, LMS_DDL } from "./schema.js";
import { generateEmployees } from "./org.js";
import { ADMINS, buildCatalog } from "./catalog.js";
import { ruleWhere } from "./population.js";
import { TEMPLATE_KINDS, TEMPLATE_LOCALES, defaultBody, templateId } from "./templates.js";
import { addDays } from "./clock.js";

export const SEED = 20261019;
export const FULL_FIRM = 250_000;

const tsv = (v: unknown) => (v === null || v === undefined ? "\\N" : String(v).replace(/[\t\n\r\\]/g, " "));

async function copyRows(sql: postgres.Sql, table: string, cols: string[], rows: Iterable<unknown[]>) {
  const w = await sql`COPY ${sql.unsafe(table)} (${sql.unsafe(cols.join(","))}) FROM STDIN`.writable();
  await pipeline(Readable.from((function* () { for (const r of rows) yield r.map(tsv).join("\t") + "\n"; })()), w);
}

export async function seedAll(cfg: SimConfig, log: (m: string) => void = console.log) {
  const sql = postgres(cfg.complianceUrl, { max: 4, onnotice: () => {} });
  const lms = postgres(cfg.lmsUrl, { max: 2, onnotice: () => {} });
  const S = cfg.simDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(S)) throw new Error("SIM_DATE must be YYYY-MM-DD");
  const t0 = Date.now();

  log("resetting schemas");
  await sql.unsafe("DROP TABLE IF EXISTS completion, notification, notification_template, compliance_item, course, employee, compliance_admin, poll_state CASCADE");
  await sql.unsafe(COMPLIANCE_DDL);
  await lms.unsafe("DROP TABLE IF EXISTS event, enrollment CASCADE");
  await lms.unsafe(LMS_DDL);

  const n = Math.max(500, Math.round(FULL_FIRM * cfg.scale));
  log(`generating ${n.toLocaleString()} employees`);
  const emps = generateEmployees(n, SEED, S);
  await copyRows(sql, "employee",
    ["id", "first_name", "last_name", "email", "service_line", "country", "region", "locale", "utc_offset_min", "level", "title", "hire_date", "manager_id", "career_manager_id", "sll_id", "is_cpa", "status"],
    (function* () { for (const e of emps) yield [e.id, e.firstName, e.lastName, e.email, e.serviceLine, e.country, e.region, e.locale, e.utcMin, e.level, e.title, e.hireDate, e.managerId, e.careerManagerId, e.sllId, e.isCpa, "ACTIVE"]; })());

  for (const a of ADMINS) await sql`INSERT INTO compliance_admin (id, name, region) VALUES (${a.id}, ${a.name}, ${a.region})`;

  const catalog = buildCatalog(SEED);
  log(`inserting ${catalog.length} courses`);
  for (const c of catalog) {
    const launch = addDays(S, c.launchOffset);
    const due = c.dueOffset === null ? null : addDays(S, c.dueOffset);
    await sql`INSERT INTO course (code, name, category, kind, status, rules, rolling, rolling_days, launch_date, due_date, warn_days, steps, duration_min, owner_id, description, audit_started)
      VALUES (${c.code}, ${c.name}, ${c.category}, ${c.kind}, 'ACTIVE', ${sql.json(c.rules as never)}, ${c.dueOffset === null}, ${c.rollingDays ?? null}, ${launch}, ${due}, ${c.warnDays}, ${c.steps}, ${c.durationMin}, ${c.ownerId}, ${c.description}, false)`;
  }

  log("seeding notification templates");
  for (const kind of TEMPLATE_KINDS) for (const locale of TEMPLATE_LOCALES) {
    await sql`INSERT INTO notification_template (id, kind, locale, name, status, version, body, updated_by)
      VALUES (${templateId(kind, locale)}, ${kind}, ${locale}, ${`${kind.replace("_", " ")} (${locale})`}, 'PUBLISHED', 1, ${sql.json(defaultBody(kind, locale) as never)}, 'ADM-001')`;
  }

  log("creating compliance items for each course population");
  let total = 0;
  for (const c of catalog) {
    const launch = addDays(S, c.launchOffset);
    const rolling = c.dueOffset === null;
    const due = rolling ? null : addDays(S, c.dueOffset!);
    // course-level completion target: how far along the population should be today
    let tgt: number;
    if (rolling) tgt = 0;
    else if (c.dueOffset! < 0) tgt = 1 - Math.max(0.0015, 0.045 * Math.exp(-Math.abs(c.dueOffset!) / 7)); // stragglers decay with days overdue
    else {
      const elapsed = Math.min(1, Math.max(0, -c.launchOffset / (c.dueOffset! - c.launchOffset)));
      tgt = Math.min(0.9, Math.pow(elapsed, 1.5)) * 0.95;
    }
    const where = ruleWhere(sql, c.rules);
    const dueX = rolling ? sql`(e.hire_date + ${c.rollingDays!}::int)` : sql`${due!}::date`;
    const assignedX = rolling ? sql`(e.hire_date::timestamptz + interval '9 hours')` : sql`${launch}::timestamptz`;
    const tgtX = rolling ? sql`LEAST(0.97, 0.12 + ((${S}::date - e.hire_date)::float / ${c.rollingDays!}) * 0.8)` : sql`${tgt}::float`;
    const hireFilter = rolling ? sql`AND e.hire_date < ${S}::date AND e.hire_date >= ${S}::date - 75` : sql``;
    const r = await sql`
      INSERT INTO compliance_item (course_code, employee_id, status, progress, assigned_at, due_date, warn_date, completed_at, score,
                                   escalation_level, escalated_at, reminded_at, launch_notified_at, completion_notified_at, audited)
      SELECT ${c.code}, e.id, x.status, x.progress, a.ts, d.due, d.due - ${c.warnDays}::int,
             CASE WHEN x.status = 'COMPLETE' THEN a.ts + q.r4 * GREATEST(interval '1 hour', ${S}::timestamptz - a.ts) END,
             CASE WHEN x.status = 'COMPLETE' THEN 70 + floor(q.r3 * 31)::int END,
             lv.level,
             CASE WHEN lv.level > 0 THEN (d.due + (CASE lv.level WHEN 1 THEN 3 WHEN 2 THEN 10 ELSE 17 END))::timestamptz + interval '10 hours' END,
             CASE WHEN x.status <> 'COMPLETE' AND d.due - ${c.warnDays}::int < ${S}::date THEN (d.due - ${c.warnDays}::int)::timestamptz + interval '10 hours' END,
             a.ts,
             CASE WHEN x.status = 'COMPLETE' THEN a.ts + q.r4 * GREATEST(interval '1 hour', ${S}::timestamptz - a.ts) END,
             false
      FROM employee e
      CROSS JOIN LATERAL (SELECT random() AS r1, random() AS r2, random() AS r3, random() AS r4) q
      CROSS JOIN LATERAL (SELECT ${assignedX} AS ts) a
      CROSS JOIN LATERAL (SELECT ${dueX} AS due) d
      CROSS JOIN LATERAL (SELECT CASE WHEN q.r1 < ${tgtX} THEN 'COMPLETE' WHEN ${c.steps}::int > 1 AND q.r2 < 0.3 THEN 'IN_PROGRESS' ELSE 'ASSIGNED' END AS status) s
      CROSS JOIN LATERAL (SELECT s.status,
             CASE s.status WHEN 'COMPLETE' THEN 100 WHEN 'IN_PROGRESS' THEN (100 * (1 + floor(q.r3 * (${c.steps}::int - 1)))::int / ${c.steps}::int) ELSE 0 END AS progress) x
      CROSS JOIN LATERAL (SELECT CASE WHEN x.status = 'COMPLETE' THEN 0
                                      WHEN ${S}::date - d.due > 17 THEN 3 WHEN ${S}::date - d.due > 10 THEN 2 WHEN ${S}::date - d.due > 3 THEN 1 ELSE 0 END AS level) lv
      WHERE ${where} ${hireFilter}`;
    total += r.count;
  }
  log(`${total.toLocaleString()} compliance items`);

  log("mirroring open enrollments into the LMS database");
  // postgres.js 3.4.x can leave a connection's socket paused after COPY ... TO STDOUT: CopyData pauses it when the
  // stream buffer is full and only read() resumes it, which never runs after end-of-stream. Any later query on that
  // pooled connection then hangs forever (timing-dependent; seen on every Windows reseed). So export on a throwaway
  // single-connection client and destroy it afterwards instead of using the shared pool.
  const exporter = postgres(cfg.complianceUrl, { max: 1, onnotice: () => {} });
  const open = exporter.unsafe(`
    COPY (
      SELECT i.employee_id, i.course_code, i.assigned_at, i.due_date, i.progress, i.status, c.steps, e.utc_offset_min,
        CASE WHEN random() < (CASE WHEN i.due_date < '${S}' THEN 0.45 ELSE 0.05 END) THEN NULL
             ELSE '${S}'::timestamptz + (-ln(1.0 - random()) * GREATEST(0.7, LEAST(60, CASE WHEN i.due_date < '${S}' THEN 5 ELSE ((i.due_date - '${S}'::date) * 0.55 + 0.7) END))) * interval '1 day' END
      FROM compliance_item i JOIN course c ON c.code = i.course_code JOIN employee e ON e.id = i.employee_id
      WHERE i.status IN ('ASSIGNED','IN_PROGRESS')) TO STDOUT`);
  open.catch(() => {}); // destroying the exporter may reject the finished query; the pipeline reports real errors
  try {
    const rd = await open.readable();
    const wr = await lms.unsafe("COPY enrollment (employee_id, course_code, assigned_at, due_date, progress, status, steps, utc_offset_min, next_activity_at) FROM STDIN").writable();
    await pipeline(rd, wr);
  } finally {
    await exporter.end({ timeout: 0 });
  }

  await sql`INSERT INTO poll_state (name, last_seq) VALUES ('lms', 0)`;
  await sql`ANALYZE`;
  await lms`ANALYZE`;
  const [{ c: enr }] = (await lms`SELECT count(*)::int AS c FROM enrollment`) as unknown as [{ c: number }];
  log(`seeded ${n.toLocaleString()} employees, ${catalog.length} courses, ${total.toLocaleString()} items, ${enr.toLocaleString()} open LMS enrollments in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await sql.end(); await lms.end();
  return { employees: n, courses: catalog.length, items: total, enrollments: enr };
}
