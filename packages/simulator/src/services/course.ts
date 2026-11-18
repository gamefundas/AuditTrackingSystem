import type postgres from "postgres";
import type { SimClock } from "../clock.js";
import { addDays, dateOnly, opTime, withOpTime } from "../clock.js";
import type { Metrics } from "../metrics.js";
import type { AuditSink } from "../sink.js";
import type { Rng } from "../rng.js";
import { ADMINS } from "../catalog.js";
import { ITEM_SELECT, SYSTEM_ACTORS, auditItemChange, itemEntityId, itemSnapshot, mapItemRow, type ChangeMeta, type ItemCtx } from "../domain.js";
import { describeRules, ruleWhere, type PopRules } from "../population.js";
import { GEOS, LEVELS, SERVICE_LINES, empCode, makePerson, titleFor, type ServiceLine } from "../org.js";
import { LMS_TOKEN, type EnrollmentIn } from "./lms.js";

export interface CourseRow {
  code: string; name: string; category: string; kind: string; status: string; rules: PopRules;
  rolling: boolean; rollingDays: number | null; launchDate: string | null; dueDate: string | null; warnDays: number;
  steps: number; durationMin: number; ownerId: string; description: string; ruleVersion: number; auditStarted: boolean;
}
export type Actor = { id: string; type: string; name: string };
export const adminActor = (id: string): Actor => {
  const a = ADMINS.find((x) => x.id === id) ?? ADMINS[0];
  return { id: a.id, type: "USER", name: `${a.name} (Compliance Admin)` };
};

const dateStr = (x: unknown) => (x instanceof Date ? x.toISOString().slice(0, 10) : x === null || x === undefined ? null : String(x));
const OPEN = ["ASSIGNED", "IN_PROGRESS"];

function mapCourse(r: postgres.Row): CourseRow {
  return {
    code: r.code, name: r.name, category: r.category, kind: r.kind, status: r.status, rules: r.rules, rolling: r.rolling,
    rollingDays: r.rolling_days, launchDate: dateStr(r.launch_date), dueDate: dateStr(r.due_date), warnDays: r.warn_days,
    steps: r.steps, durationMin: r.duration_min, ownerId: r.owner_id, description: r.description, ruleVersion: r.rule_version,
    auditStarted: r.audit_started,
  };
}

export interface CourseDeps { sql: postgres.Sql; clock: SimClock; metrics: Metrics; sink: AuditSink; lmsBase: string; rng: Rng }

const NEW_TOPICS: { name: string; category: string; rules: PopRules; minutes: number; desc: string }[] = [
  { name: "Updated Gifts & Hospitality Policy Acknowledgment", category: "Ethics", rules: {}, minutes: 15, desc: "Acknowledge the revised thresholds and pre-approval workflow." },
  { name: "Quarterly Sanctions Screening Update", category: "Trade Compliance", rules: { serviceLines: ["Advisory Services", "Assurance Services"], regions: ["EMEA"] }, minutes: 25, desc: "New designations and screening procedure changes." },
  { name: "Third-Party AI Tool Approval Process", category: "Technology Risk", rules: { serviceLines: ["Management Consulting", "Technology Services"], minLevel: 1 }, minutes: 20, desc: "How to request and register new AI tooling." },
  { name: "Cyber Incident Reporting Drill", category: "Security", rules: { serviceLines: ["Technology Services", "Internal Operations"] }, minutes: 45, desc: "Simulated incident with reporting timelines." },
  { name: "Conflict-of-Interest Disclosure – Public Sector Engagements", category: "Conflicts", rules: { countries: ["US", "CA", "GB"], minLevel: 3 }, minutes: 30, desc: "Disclose relationships with public-sector clients." },
  { name: "Regulatory Inspection Preparedness", category: "Audit Quality", rules: { serviceLines: ["Assurance Services"], minLevel: 3 }, minutes: 40, desc: "Preparing documentation for regulator review." },
  { name: "Whistleblower Hotline Procedure Update", category: "Ethics", rules: { minLevel: 4 }, minutes: 20, desc: "Updated intake, triage and non-retaliation steps." },
  { name: "Export Control Classification Refresher", category: "Trade Compliance", rules: { countries: ["US", "DE", "JP"], serviceLines: ["Technology Services", "Management Consulting"] }, minutes: 30, desc: "Classify technical data and software exports." },
  { name: "Records Management Migration Cut-over", category: "Records", rules: { regions: ["APAC"] }, minutes: 15, desc: "New repository, labels and retention triggers." },
  { name: "Supplier Code of Conduct Briefing", category: "Third Party", rules: { serviceLines: ["Internal Operations"], minLevel: 2 }, minutes: 25, desc: "Supplier expectations and escalation routes." },
  { name: "Client Money & Trust Account Handling", category: "Finance", rules: { countries: ["GB", "AU", "SG"], serviceLines: ["Tax Services"] }, minutes: 35, desc: "Segregation, reconciliation and reporting duties." },
  { name: "Insider Information – Deal Teams", category: "Securities", rules: { serviceLines: ["Advisory Services"], minLevel: 2 }, minutes: 30, desc: "Wall-crossing and watch-list procedures." },
];

export class CourseService {
  private nextEmpId = 0;
  constructor(private d: CourseDeps) {}

  private now() { return opTime.getStore() ?? this.d.clock.now(); }
  private today() { return dateOnly(this.now()); }

  async getCourse(code: string): Promise<CourseRow> {
    const [r] = await this.d.sql`SELECT * FROM course WHERE code = ${code}`;
    if (!r) throw new Error(`unknown course ${code}`);
    return mapCourse(r);
  }
  private async populationSize(code: string): Promise<number> {
    const [r] = await this.d.sql`SELECT count(*)::int AS n FROM compliance_item WHERE course_code = ${code} AND status <> 'OUT_OF_SCOPE'`;
    return r!.n;
  }

  private snapshot(c: CourseRow, size: number): Record<string, unknown> {
    const owner = ADMINS.find((a) => a.id === c.ownerId);
    return {
      code: c.code, name: c.name, category: c.category, kind: c.kind, status: c.status, description: c.description,
      schedule: { launchDate: c.launchDate, dueDate: c.dueDate, warnDays: c.warnDays, rolling: c.rolling, rollingDays: c.rollingDays },
      delivery: { steps: c.steps, durationMin: c.durationMin },
      population: { rules: c.rules, description: describeRules(c.rules), ruleVersion: c.ruleVersion, size },
      owner: { id: c.ownerId, name: owner?.name ?? null },
    };
  }

  /** Audit a course change; the first audit of a pre-existing course records its prior state as a BASELINE. */
  private async auditCourse(before: CourseRow | null, after: CourseRow, action: string, actor: Actor, reason: string, corr: string, tags: string[] = []): Promise<void> {
    const size = await this.populationSize(after.code);
    if (before && !before.auditStarted) {
      await this.d.sink.enqueue({
        entityType: "course", entityId: after.code, payload: this.snapshot(before, size), action: "BASELINE",
        actor: { id: "svc-baseline", type: "SYSTEM", name: "Baseline capture" }, reason: "State before the first recorded change",
        occurredAt: new Date(this.now().getTime() - 1000), tags: ["baseline"], source: "course-service", correlationId: corr,
      });
    }
    await this.d.sink.enqueue({
      entityType: "course", entityId: after.code, payload: this.snapshot(after, size), action, actor, reason, occurredAt: this.now(),
      tags: ["course", ...tags], source: "course-service", correlationId: corr,
    });
    await this.d.sql`UPDATE course SET audit_started = true WHERE code = ${after.code}`;
    this.d.metrics.inc("course.audited", this.now());
  }

  // ---- admin actions ---------------------------------------------------------------------
  async createDraft(spec: { code: string; name: string; category: string; kind: string; rules: PopRules; dueInDays: number; steps: number; durationMin: number; description: string; ownerId: string; warnDays?: number }): Promise<CourseRow> {
    return withOpTime(this.d.clock.now(), async () => {
    const due = addDays(this.today(), spec.dueInDays);
    await this.d.sql`INSERT INTO course (code, name, category, kind, status, rules, rolling, launch_date, due_date, warn_days, steps, duration_min, owner_id, description, audit_started)
      VALUES (${spec.code}, ${spec.name}, ${spec.category}, ${spec.kind}, 'DRAFT', ${this.d.sql.json(spec.rules as never)}, false, NULL, ${due}, ${spec.warnDays ?? 14}, ${spec.steps}, ${spec.durationMin}, ${spec.ownerId}, ${spec.description}, true)`;
    const c = await this.getCourse(spec.code);
    await this.auditCourse(null, c, "COURSE_CREATED", adminActor(spec.ownerId), "New course drafted from firm requirement", `course-${spec.code}`, ["draft"]);
    this.d.metrics.inc("course.created", this.now());
    this.log("course", `${adminActor(spec.ownerId).name} drafted “${c.name}”`, { code: c.code });
    return c;
    });
  }

  async edit(code: string, patch: Partial<{ name: string; description: string; durationMin: number; steps: number; ownerId: string; warnDays: number; dueDate: string }>, adminId: string, reason: string): Promise<void> {
    return withOpTime(this.d.clock.now(), async () => {
    const before = await this.getCourse(code);
    const after = { ...before, ...patch };
    await this.d.sql`UPDATE course SET name = ${after.name}, description = ${after.description}, duration_min = ${after.durationMin}, steps = ${after.steps},
      owner_id = ${after.ownerId}, warn_days = ${after.warnDays}, due_date = ${after.dueDate}, updated_at = now() WHERE code = ${code}`;
    await this.auditCourse(before, after, "COURSE_EDITED", adminActor(adminId), reason, `course-${code}`, [before.status === "DRAFT" ? "draft" : "active"]);
    this.d.metrics.inc("course.edited", this.now());
    this.log("course", `${adminActor(adminId).name} edited ${code}: ${Object.keys(patch).join(", ")}`, { code });
    });
  }

  async launch(code: string, adminId: string, reason = "Launched for the defined population"): Promise<number> {
    return withOpTime(this.d.clock.now(), async () => {
    const before = await this.getCourse(code);
    if (before.status !== "DRAFT") throw new Error(`${code} is not a draft`);
    const launchDate = this.today();
    await this.d.sql`UPDATE course SET status = 'ACTIVE', launch_date = ${launchDate}, updated_at = now() WHERE code = ${code}`;
    const after = { ...before, status: "ACTIVE", launchDate };
    const ids = await this.assign(after, after.rules, after.ruleVersion);
    await this.auditCourse(before, after, "COURSE_LAUNCHED", adminActor(adminId), reason, `launch-${code}`, ["launch"]);
    await this.auditNewItems(ids, after, adminActor(adminId), `Assigned on launch of ${after.name}`, `launch-${code}`);
    this.d.metrics.inc("course.launched", this.now());
    this.d.metrics.inc("items.created", this.now(), ids.length);
    this.log("course", `${adminActor(adminId).name} launched “${after.name}” to ${ids.length.toLocaleString()} people (${describeRules(after.rules)})`, { code, size: ids.length });
    return ids.length;
    });
  }

  async changePopulation(code: string, rules: PopRules, adminId: string, reason: string): Promise<{ added: number; removed: number }> {
    return withOpTime(this.d.clock.now(), async () => {
    const before = await this.getCourse(code);
    const after = { ...before, rules, ruleVersion: before.ruleVersion + 1 };
    await this.d.sql`UPDATE course SET rules = ${this.d.sql.json(rules as never)}, rule_version = ${after.ruleVersion}, updated_at = now() WHERE code = ${code}`;
    const sql = this.d.sql;
    const gone = await sql`SELECT i.id FROM compliance_item i JOIN employee e ON e.id = i.employee_id
      WHERE i.course_code = ${code} AND i.status IN ${sql(OPEN)} AND NOT (${ruleWhere(sql, rules)})`;
    const actor = adminActor(adminId);
    const corr = `population-${code}-v${after.ruleVersion}`;
    const added = await this.assign(after, rules, after.ruleVersion);
    const removed = await this.massChange(gone.map((r) => Number(r.id)), (c) => { c.status = "OUT_OF_SCOPE"; c.ruleVersion = after.ruleVersion; }, {
      action: "REMOVED_FROM_POPULATION", actor, reason: `Population rules changed: ${describeRules(rules)}`, correlationId: corr, tags: ["population"], occurredAt: this.now(), source: "course-service",
    });
    await this.auditCourse(before, after, "POPULATION_CHANGED", actor, reason, corr, ["population"]);
    await this.auditNewItems(added, after, actor, `Added by population change on ${after.name}`, corr);
    this.d.metrics.inc("course.populationChanged", this.now());
    this.log("course", `${actor.name} changed the population of ${code}: +${added.length} / −${removed}`, { code });
    return { added: added.length, removed };
    });
  }

  async extendDue(code: string, days: number, adminId: string, reason: string): Promise<number> {
    return withOpTime(this.d.clock.now(), async () => {
    const before = await this.getCourse(code);
    const newDue = addDays(before.dueDate!, days);
    const after = { ...before, dueDate: newDue };
    await this.d.sql`UPDATE course SET due_date = ${newDue}, updated_at = now() WHERE code = ${code}`;
    const actor = adminActor(adminId);
    const open = await this.d.sql`SELECT id FROM compliance_item WHERE course_code = ${code} AND status IN ${this.d.sql(OPEN)}`;
    const today = this.today();
    const n = await this.massChange(open.map((r) => Number(r.id)), (c) => {
      c.dueDate = addDays(c.dueDate, days); c.warnDate = addDays(c.warnDate, days);
      if (c.dueDate >= today) { c.escalationLevel = 0; c.escalatedAt = null; }
      if (c.warnDate >= today) c.remindedAt = null;
    }, { action: "DUE_DATE_EXTENDED", actor, reason: `${reason} (+${days} days)`, correlationId: `extend-${code}-${newDue}`, tags: ["due-date"], occurredAt: this.now(), source: "course-service" });
    await this.auditCourse(before, after, "DUE_DATE_EXTENDED", actor, reason, `extend-${code}-${newDue}`, ["due-date"]);
    this.d.metrics.inc("course.dueExtended", this.now());
    this.log("course", `${actor.name} extended ${code} by ${days} days (${n} open items)`, { code });
    return n;
    });
  }

  async retire(code: string, adminId: string, reason: string): Promise<void> {
    return withOpTime(this.d.clock.now(), async () => {
    const before = await this.getCourse(code);
    await this.d.sql`UPDATE course SET status = 'RETIRED', updated_at = now() WHERE code = ${code}`;
    const actor = adminActor(adminId);
    const open = await this.d.sql`SELECT id FROM compliance_item WHERE course_code = ${code} AND status IN ${this.d.sql(OPEN)}`;
    await this.massChange(open.map((r) => Number(r.id)), (c) => { c.status = "OUT_OF_SCOPE"; }, {
      action: "COURSE_RETIRED", actor, reason, correlationId: `retire-${code}`, tags: ["retire"], occurredAt: this.now(), source: "course-service",
    });
    await this.auditCourse(before, { ...before, status: "RETIRED" }, "COURSE_RETIRED", actor, reason, `retire-${code}`, ["retire"]);
    this.d.metrics.inc("course.retired", this.now());
    this.log("course", `${actor.name} retired ${code}`, { code });
    });
  }

  async waive(code: string, employeeIds: number[], adminId: string, reason: string): Promise<number> {
    return withOpTime(this.d.clock.now(), async () => {
    const ids = await this.d.sql`SELECT id FROM compliance_item WHERE course_code = ${code} AND employee_id = ANY(${employeeIds}) AND status IN ${this.d.sql(OPEN)}`;
    const actor = adminActor(adminId);
    const n = await this.massChange(ids.map((r) => Number(r.id)), (c) => { c.status = "WAIVED"; }, {
      action: "REQUIREMENT_WAIVED", actor, reason, correlationId: `waive-${code}-${this.today()}`, tags: ["waiver"], occurredAt: this.now(), source: "course-service",
    });
    this.d.metrics.inc("items.waived", this.now(), n);
    if (n) this.log("course", `${actor.name} waived ${code} for ${n} people: ${reason}`, { code });
    return n;
    });
  }

  // ---- HR feed: new hires ----------------------------------------------------------------
  async hire(count: number): Promise<number> {
    return withOpTime(this.d.clock.now(), async () => {
    const { sql, rng } = this.d;
    if (!this.nextEmpId) this.nextEmpId = ((await sql`SELECT max(id)::int AS m FROM employee`)[0]!.m as number) + 1;
    const today = this.today();
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < count; i++) {
      const geo = rng.weighted(GEOS.map((g) => ({ v: g, w: g.w })));
      const sl = rng.weighted(SERVICE_LINES.map((s) => ({ v: s.v as ServiceLine, w: s.w })));
      const level = rng.weighted([{ v: 0, w: 45 }, { v: 1, w: 30 }, { v: 2, w: 10 }, { v: 3, w: 9 }, { v: 4, w: 4 }, { v: 5, w: 2 }]);
      const p = makePerson(rng, geo);
      const [mgr] = await sql`SELECT id, sll_id FROM employee WHERE service_line = ${sl} AND country = ${geo.code} AND level = ${Math.min(6, level + 1)} AND status = 'ACTIVE' ORDER BY random() LIMIT 1`;
      const [cm] = await sql`SELECT id FROM employee WHERE service_line = ${sl} AND country = ${geo.code} AND level >= ${Math.min(6, level + 2)} AND status = 'ACTIVE' ORDER BY random() LIMIT 1`;
      const id = this.nextEmpId++;
      rows.push({
        id, first_name: p.firstName, last_name: p.lastName, email: `${p.firstName}.${p.lastName}.${id}@firm.example`.toLowerCase().replace(/[^a-z0-9.@-]/g, ""),
        service_line: sl, country: geo.code, region: geo.region, locale: geo.locale, utc_offset_min: geo.utcMin, level, title: titleFor(sl, level),
        hire_date: today, manager_id: mgr?.id ?? null, career_manager_id: cm?.id ?? mgr?.id ?? null, sll_id: mgr?.sll_id ?? null, is_cpa: false,
      });
    }
    await sql`INSERT INTO employee ${sql(rows, "id", "first_name", "last_name", "email", "service_line", "country", "region", "locale", "utc_offset_min", "level", "title", "hire_date", "manager_id", "career_manager_id", "sll_id", "is_cpa")}`;
    const ids = rows.map((r) => r.id as number);
    const courses = (await sql`SELECT * FROM course WHERE rolling AND status = 'ACTIVE'`).map(mapCourse);
    const created: number[] = [];
    for (const c of courses) {
      const r = await sql`INSERT INTO compliance_item (course_code, employee_id, status, progress, assigned_at, due_date, warn_date, audited, rule_version)
        SELECT ${c.code}, e.id, 'ASSIGNED', 0, ${this.now()}, e.hire_date + ${c.rollingDays!}::int, e.hire_date + ${c.rollingDays!}::int - ${c.warnDays}::int, true, ${c.ruleVersion}
        FROM employee e WHERE e.id = ANY(${ids}) AND ${ruleWhere(sql, c.rules)}
        ON CONFLICT DO NOTHING RETURNING id, employee_id, due_date`;
      if (r.length) {
        await this.enrol(c, r.map((x) => ({ employeeId: x.employee_id as number, dueDate: dateStr(x.due_date)! })));
        created.push(...r.map((x) => Number(x.id)));
      }
    }
    await this.auditNewItems(created, null, SYSTEM_ACTORS.hr, "Assigned automatically on hire (new-hire requirement)", `hire-feed-${today}`);
    this.d.metrics.inc("hr.hires", this.now(), count);
    this.d.metrics.inc("items.created", this.now(), created.length);
    this.log("hr", `HR feed: ${count} new hires, ${created.length} onboarding requirements assigned`, { hires: count });
    return count;
    });
  }

  // ---- internals ------------------------------------------------------------------------
  /** Create items for everyone in the population who does not already hold an active one. Returns the ids created or re-activated. */
  private async assign(c: CourseRow, rules: PopRules, ruleVersion: number): Promise<number[]> {
    const sql = this.d.sql;
    const due = c.dueDate!;
    const rows = await sql`INSERT INTO compliance_item (course_code, employee_id, status, progress, assigned_at, due_date, warn_date, audited, rule_version)
      SELECT ${c.code}, e.id, 'ASSIGNED', 0, ${this.now()}, ${due}::date, ${due}::date - ${c.warnDays}::int, true, ${ruleVersion}
      FROM employee e WHERE ${ruleWhere(sql, rules)}
      ON CONFLICT (course_code, employee_id) DO UPDATE SET status = 'ASSIGNED', progress = 0, assigned_at = EXCLUDED.assigned_at, due_date = EXCLUDED.due_date,
        warn_date = EXCLUDED.warn_date, escalation_level = 0, escalated_at = NULL, reminded_at = NULL, completed_at = NULL, score = NULL,
        launch_notified_at = NULL, completion_notified_at = NULL, rule_version = EXCLUDED.rule_version, audited = true
        WHERE compliance_item.status = 'OUT_OF_SCOPE'
      RETURNING id, employee_id`;
    await this.enrol(c, rows.map((r) => ({ employeeId: r.employee_id as number, dueDate: due })));
    return rows.map((r) => Number(r.id));
  }

  private async enrol(c: CourseRow, who: { employeeId: number; dueDate: string }[]): Promise<void> {
    if (!who.length) return;
    const offsets = await this.d.sql`SELECT id, utc_offset_min FROM employee WHERE id = ANY(${who.map((w) => w.employeeId)})`;
    const off = new Map(offsets.map((o) => [o.id as number, o.utc_offset_min as number]));
    const items: EnrollmentIn[] = who.map((w) => ({ employeeId: w.employeeId, courseCode: c.code, assignedAt: this.now().toISOString(), dueDate: w.dueDate, steps: c.steps, utcOffsetMin: off.get(w.employeeId) ?? 0 }));
    for (let i = 0; i < items.length; i += 4000) {
      const res = await fetch(`${this.d.lmsBase}/api/v1/enrollments`, { method: "POST", headers: { authorization: `Bearer ${LMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ items: items.slice(i, i + 4000) }) });
      if (!res.ok) throw new Error(`LMS enroll failed: ${res.status}`);
    }
  }

  private async loadItems(ids: number[]): Promise<ItemCtx[]> {
    if (!ids.length) return [];
    const rows = await this.d.sql`SELECT ${ITEM_SELECT(this.d.sql)} FROM compliance_item i JOIN course c ON c.code = i.course_code JOIN employee e ON e.id = i.employee_id WHERE i.id = ANY(${ids})`;
    return rows.map(mapItemRow);
  }

  private async auditNewItems(ids: number[], _course: CourseRow | null, actor: Actor, reason: string, corr: string): Promise<void> {
    for (let i = 0; i < ids.length; i += 2000) {
      for (const c of await this.loadItems(ids.slice(i, i + 2000))) {
        await this.d.sink.enqueue({
          entityType: "compliance_item", entityId: itemEntityId(c.courseCode, c.employeeId), payload: itemSnapshot({ ...c, audited: true }),
          action: "ASSIGNED", actor, reason, correlationId: corr, tags: ["assignment"], occurredAt: this.now(), source: "course-service",
        });
      }
    }
  }

  /** Apply `mutate` to items, persist, and audit each change (with a baseline first if the item was never audited). */
  private async massChange(ids: number[], mutate: (c: ItemCtx) => void, meta: ChangeMeta): Promise<number> {
    let n = 0;
    for (let i = 0; i < ids.length; i += 1000) {
      const items = await this.loadItems(ids.slice(i, i + 1000));
      const befores = items.map((c) => ({ ...c }));
      items.forEach(mutate);
      const u = items;
      await this.d.sql`UPDATE compliance_item i SET status = t.status, due_date = t.due::date, warn_date = t.warn::date, escalation_level = t.esc, escalated_at = t.escalated_at::timestamptz,
          reminded_at = t.reminded_at::timestamptz, rule_version = t.rv, audited = true
        FROM (SELECT * FROM unnest(${u.map((x) => x.id)}::bigint[], ${u.map((x) => x.status)}::text[], ${u.map((x) => x.dueDate)}::text[], ${u.map((x) => x.warnDate)}::text[],
          ${u.map((x) => x.escalationLevel)}::int[], ${u.map((x) => x.escalatedAt?.toISOString() ?? null)}::text[], ${u.map((x) => x.remindedAt?.toISOString() ?? null)}::text[], ${u.map((x) => x.ruleVersion)}::int[])
          AS t(id, status, due, warn, esc, escalated_at, reminded_at, rv)) t WHERE i.id = t.id`;
      for (let k = 0; k < items.length; k++) await auditItemChange(this.d.sink, befores[k]!, { ...items[k]!, audited: true }, meta);
      n += items.length;
    }
    return n;
  }

  private log(kind: string, text: string, meta?: Record<string, unknown>) {
    this.d.metrics.feed("admin", { t: this.now().toISOString(), kind, text, meta }, 80);
  }

  // ---- the compliance team's working day ---------------------------------------------------
  /** Register this day's scripted admin activity on the scheduler. `dayStart` is 00:00 UTC of the sim day. */
  planDay(at: (name: string, when: Date, run: () => Promise<void>) => void, dayStart: Date, dayIndex: number): void {
    const { rng, sql } = this.d;
    const t = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return new Date(dayStart.getTime() + (h! * 60 + m!) * 60_000); };
    const safe = (name: string, f: () => Promise<unknown>) => async () => { try { await f(); } catch (e) { this.d.metrics.feed("errors", { t: this.now().toISOString(), kind: "course", text: `${name}: ${(e as Error).message}` }); } };
    const adminFor = (region: string) => { const pool = ADMINS.filter((a) => a.region === region); return pool[rng.int(0, pool.length - 1)]!.id; };

    // three new courses drafted, edited through the morning, two launched in the afternoon
    const picks = [0, 1, 2].map((k) => NEW_TOPICS[(dayIndex * 3 + k + rng.int(0, 3)) % NEW_TOPICS.length]!);
    picks.forEach((topic, k) => {
      const code = `NB-D${dayIndex + 1}-${k + 1}`;
      const owner = adminFor(["Americas", "EMEA", "APAC"][k]!);
      const base = 8 * 60 + k * 50;
      const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
      at(`draft ${code}`, t(hhmm(base)), safe("draft", () => this.createDraft({ code, name: topic.name, category: topic.category, kind: "NEED_BASED", rules: topic.rules, dueInDays: 30, steps: Math.max(1, Math.round(topic.minutes / 20)), durationMin: topic.minutes, description: topic.desc, ownerId: owner })));
      at(`edit1 ${code}`, t(hhmm(base + 75)), safe("edit", () => this.edit(code, { description: topic.desc + " Includes knowledge check." }, owner, "Clarify scope after legal review")));
      at(`edit2 ${code}`, t(hhmm(base + 165)), safe("edit", () => this.edit(code, { durationMin: topic.minutes + 10, dueDate: addDays(dateOnly(dayStart), 35) }, owner, "Align due date with quarter-end close")));
      if (k < 2) at(`launch ${code}`, t(hhmm(14 * 60 + k * 70)), safe("launch", () => this.launch(code, owner, "Approved by Compliance Committee")));
      else at(`edit3 ${code}`, t(hhmm(base + 330)), safe("edit", () => this.edit(code, { warnDays: 10 }, owner, "Tighten reminder window; still in draft")));
    });

    const pickActive = async (minN: number, maxN: number, kinds: string[], salt: number): Promise<string | null> => {
      const r = await sql`SELECT c.code FROM course c JOIN (SELECT course_code, count(*) n FROM compliance_item GROUP BY 1) i ON i.course_code = c.code
        WHERE c.status = 'ACTIVE' AND NOT c.rolling AND c.kind IN ${sql(kinds)} AND c.due_date > ${dateOnly(dayStart)}::date AND i.n BETWEEN ${minN} AND ${maxN}
        ORDER BY md5(c.code || ${String(dayIndex * 10 + salt)}) LIMIT 1`;
      return (r[0]?.code as string) ?? null;
    };
    at("edit active", t("08:30"), safe("edit active", async () => { const c = await pickActive(20, 600, ["ANNUAL", "NEED_BASED"], 1); if (c) await this.edit(c, { description: "Updated guidance reflecting the latest policy revision." }, "ADM-001", "Policy revision published"); }));
    at("population change", t("11:30"), safe("population", async () => {
      const code = await pickActive(300, 4000, ["ANNUAL", "YEARLY_COMMITMENT"], 2); if (!code) return;
      const c = await this.getCourse(code);
      const rules: PopRules = { ...c.rules };
      const missing = SERVICE_LINES.map((s) => s.v as string).filter((s) => !(c.rules.serviceLines ?? []).includes(s));
      if (c.rules.serviceLines?.length && missing.length) rules.serviceLines = [...c.rules.serviceLines, rng.pick(missing)];
      else rules.minLevel = Math.max(1, c.rules.minLevel ?? 0);
      await this.changePopulation(code, rules, adminFor("Americas"), "Scope revised after annual risk assessment");
    }));
    at("extend due", t("13:30"), safe("extend", async () => { const c = await pickActive(10, 800, ["NEED_BASED"], 3); if (c) await this.extendDue(c, 14, "ADM-003", "Regional holiday period – extension approved by Compliance"); }));
    at("waive leave", t("16:45"), safe("waive", async () => {
      const c = await pickActive(100, 5000, ["ANNUAL"], 4); if (!c) return;
      const emp = await sql`SELECT employee_id FROM compliance_item WHERE course_code = ${c} AND status IN ${sql(OPEN)} ORDER BY random() LIMIT 6`;
      await this.waive(c, emp.map((e) => e.employee_id as number), "ADM-005", "Approved leave of absence – requirement deferred");
    }));
    at("retire", t("15:30"), safe("retire", async () => { const c = await pickActive(10, 120, ["NEED_BASED"], 5); if (c) await this.retire(c, "ADM-002", "Superseded by an updated course"); }));
    const perDay = async () => { const [r] = await sql`SELECT count(*)::int AS n FROM employee`; return Math.max(4, Math.round((r!.n as number) * 0.00045)); };
    at("hires am", t("12:00"), safe("hires", async () => this.hire(Math.ceil((await perDay()) * 0.55))));
    at("hires pm", t("19:00"), safe("hires", async () => this.hire(Math.floor((await perDay()) * 0.45))));
  }
}
