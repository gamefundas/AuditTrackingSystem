import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { createSql, migrate } from "../../audit-service/src/db.js";
import { ensurePartitions } from "../../audit-service/src/maintenance/partitions.js";
import { loadConfig } from "../../audit-service/src/config.js";
import { buildServer } from "../../audit-service/src/api/server.js";
import { loadSimConfig, type SimConfig } from "../src/config.js";
import { seedAll } from "../src/seed.js";
import { Simulation } from "../src/sim.js";

const BASE = process.env.AUDIT_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/postgres";
const admin = (db: string) => BASE.replace(/\/[^/]*$/, "/" + db);
const tag = randomBytes(3).toString("hex");
const dbs = { audit: `simt_a_${tag}`, compliance: `simt_c_${tag}`, lms: `simt_s_${tag}` };

let auditApp: FastifyInstance; let auditSql: ReturnType<typeof createSql>; let cfg: SimConfig; let sim: Simulation;
type AuditItem = { action: string; entityType: string; entityId: string; version: number; actorId: string; changedPaths: string[]; occurredAt: string };
// follows nextCursor so assertions see every matching event, not just the first page
const auditSearch = async (filters: Record<string, unknown>) => {
  const items: AuditItem[] = []; let cursor: string | undefined;
  do {
    const r = await fetch(`${cfg.auditUrl}/v1/search`, { method: "POST", headers: { authorization: `Bearer ${cfg.auditReadKey}`, "content-type": "application/json" }, body: JSON.stringify({ filters, limit: 500, tenantId: cfg.tenant, cursor }) });
    const page = (await r.json()) as { items: AuditItem[]; nextCursor?: string | null };
    items.push(...page.items); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return { items };
};

beforeAll(async () => {
  const a = postgres(admin("postgres"), { max: 1, onnotice: () => {} });
  for (const d of Object.values(dbs)) await a.unsafe(`CREATE DATABASE ${d}`);
  await a.end();
  auditSql = createSql(admin(dbs.audit));
  await migrate(auditSql);
  await ensurePartitions(auditSql, { monthsAhead: 2 });
  auditApp = buildServer({
    sql: auditSql,
    cfg: loadConfig({ AUDIT_DATABASE_URL: admin(dbs.audit), AUDIT_LOG_LEVEL: "silent", AUDIT_API_KEYS: JSON.stringify([
      { name: "sim", key: "sim-writer-key-0123456789", tenants: ["compliance"], scopes: ["write", "read", "admin"] },
      { name: "dash", key: "sim-reader-key-0123456789", tenants: ["compliance"], scopes: ["read"] },
      { name: "dash-admin", key: "sim-auditor-key-0123456789", tenants: ["compliance"], scopes: ["read", "audit-admin"] }]) }),
  });
  const url = await auditApp.listen({ port: 0, host: "127.0.0.1" });
  cfg = { ...loadSimConfig({}), scale: 0.01, speed: 1, simTime: "10:00", auditUrl: url, complianceUrl: admin(dbs.compliance), lmsUrl: admin(dbs.lms), lmsPort: 4300 + Math.floor(Math.random() * 600), auditConcurrency: 8 };
  await seedAll(cfg, () => {});
  sim = new Simulation(cfg);
  await sim.configureAudit();
  await sim.lms.start();
}, 120_000);

afterAll(async () => {
  await sim?.lms.stop().catch(() => {});
  await sim?.sql.end({ timeout: 2 }).catch(() => {});
  await sim?.lmsSql.end({ timeout: 2 }).catch(() => {});
  await auditApp?.close();
  await auditSql?.end({ timeout: 2 });
  const a = postgres(admin("postgres"), { max: 1, onnotice: () => {} });
  for (const d of Object.values(dbs)) await a.unsafe(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
  await a.end();
}, 60_000);

describe("seeded firm", () => {
  it("has the requested scale, 350 courses and items positioned on the escalation boundaries", async () => {
    const [e] = await sim.sql`SELECT count(*)::int AS n FROM employee`;
    const [c] = await sim.sql`SELECT count(*)::int AS n FROM course WHERE status = 'ACTIVE'`;
    expect(e!.n).toBe(2500); expect(c!.n).toBe(350);
    const [b] = await sim.sql`SELECT count(*) FILTER (WHERE due_date + 3 = ${cfg.simDate}::date AND escalation_level = 0 AND status IN ('ASSIGNED','IN_PROGRESS'))::int AS l1,
      count(*) FILTER (WHERE warn_date = ${cfg.simDate}::date AND reminded_at IS NULL AND status IN ('ASSIGNED','IN_PROGRESS'))::int AS warn FROM compliance_item`;
    expect(b!.l1).toBeGreaterThan(0); expect(b!.warn).toBeGreaterThan(0);
  });
});

describe("LMS → Completion Service → audit", () => {
  it("turns learner activity into compliance item changes with full audit history, and skips replayed events", async () => {
    sim.lms.duplicateRate = 0.3;
    await sim.lmsSql`UPDATE enrollment SET next_activity_at = ${new Date(sim.clock.now().getTime() - 3_600_000)}, utc_offset_min = 0 WHERE id IN (SELECT id FROM enrollment WHERE status <> 'COMPLETED' LIMIT 300)`;
    await sim.lms.tick();
    await sim.completion.poll();
    await sim.sink.flush();
    expect(sim.sink.snapshot().errors).toBe(0);

    const [done] = await sim.sql`SELECT count(*)::int AS n FROM completion`;
    expect(done!.n).toBeGreaterThan(0);
    const events = await auditSearch({ entityType: "compliance_item" });
    const completed = events.items.filter((x) => x.action === "COURSE_COMPLETED");
    expect(completed.length).toBe(done!.n);
    // each audited item starts with a BASELINE of its prior state, then the change
    const sample = completed[0]!;
    const hist = events.items.filter((x) => x.entityId === sample.entityId).sort((a, b) => a.version - b.version);
    expect(hist[0]!.action).toBe("BASELINE");
    expect(hist.at(-1)!.action).toBe("COURSE_COMPLETED");
    expect(hist.at(-1)!.changedPaths).toEqual(expect.arrayContaining(["status", "progress"]));
    expect(hist.at(-1)!.actorId).toBe("svc-completion");
    // replays were submitted but nothing new was stored for them
    expect(sim.sink.snapshot().unchanged).toBeGreaterThan(0);
    // bookkeeping-only differences (lmsSync) never create versions
    expect(events.items.every((x) => !x.changedPaths.some((p) => p.startsWith("lmsSync")))).toBe(true);
    // the poll cursor advanced, so a second poll is a no-op. LMS's background ticker keeps creating learner
    // activity, so pause the clock (stops new ticks), let an in-flight tick finish and drain it first.
    sim.clock.pause();
    try {
      await new Promise((r) => setTimeout(r, 1_000));
      await sim.completion.poll(); await sim.sink.flush();
      const before = sim.sink.snapshot().submitted;
      await sim.completion.poll(); await sim.sink.flush();
      expect(sim.sink.snapshot().submitted).toBe(before);
    } finally { sim.clock.resume(); }
  }, 60_000);
});

describe("LMS learner ticks", () => {
  it("reschedules learners who are due outside their working hours even when nobody in the batch acts", async () => {
    const now = sim.clock.now().getTime();
    // only our learners are due; their local time is 03:00, so each is rescheduled and no event is written
    const offH = (((3 - (now % 86_400_000) / 3_600_000) % 24) + 24) % 24;
    const offMin = Math.round((offH > 14 ? offH - 24 : offH) * 60);
    await sim.lmsSql`UPDATE enrollment SET next_activity_at = next_activity_at + interval '30 days' WHERE next_activity_at <= ${new Date(now)}`;
    const ids = (await sim.lmsSql`SELECT id FROM enrollment WHERE status NOT IN ('COMPLETED','WITHDRAWN') ORDER BY id LIMIT 5`).map((r) => r.id);
    await sim.lmsSql`UPDATE enrollment SET next_activity_at = ${new Date(now - 3_600_000)}, utc_offset_min = ${offMin} WHERE id = ANY(${ids})`;
    let due = ids.length;
    for (let i = 0; i < 50 && due > 0; i++) { // the background ticker may run this batch first; either way it must land
      await sim.lms.tick();
      [{ n: due }] = await sim.lmsSql`SELECT count(*)::int AS n FROM enrollment WHERE id = ANY(${ids}) AND next_activity_at <= ${new Date(now)}`;
      if (due) await new Promise((r) => setTimeout(r, 100));
    }
    expect(due).toBe(0);
  }, 20_000);
});

describe("Notification Service", () => {
  it("reminds at the warning date and escalates to manager, career manager and service line leader, auditing each", async () => {
    const t0 = sim.clock.now(); // seeded escalations are all stamped before the first sim day
    await sim.notifications.dailyRun();
    await sim.sink.flush();
    const k = await sim.sql`SELECT kind, count(*)::int AS n FROM notification GROUP BY 1`;
    const n = Object.fromEntries(k.map((r) => [r.kind, r.n]));
    expect(n.REMINDER).toBeGreaterThan(0); expect(n.ESCALATION_1).toBeGreaterThan(0);
    // cc rows: level 2 notifies the career manager and copies the manager; level 3 adds the leader on top
    const rec = await sim.sql`SELECT n.level, n.recipient_id, e.manager_id, e.career_manager_id, e.sll_id FROM notification n JOIN employee e ON e.id = n.employee_id WHERE n.level = 3 LIMIT 50`;
    if (rec.length) for (const r of rec) expect([r.manager_id, r.career_manager_id, r.sll_id]).toContain(r.recipient_id);
    const esc = await auditSearch({ actions: ["ESCALATED_LEVEL_1"] });
    // every item escalated by this run is audited; a service line head has nobody above them, so their
    // item is escalated and audited ("no recipient on file") without a notification row
    const [l1] = await sim.sql`SELECT count(*)::int AS n,
        count(*) FILTER (WHERE e.manager_id IS NULL AND e.career_manager_id IS NULL AND e.sll_id IS NULL)::int AS unrouted
      FROM compliance_item i JOIN employee e ON e.id = i.employee_id WHERE i.escalation_level = 1 AND i.escalated_at >= ${t0}`;
    expect(esc.items.length).toBe(l1!.n);
    expect(n.ESCALATION_1).toBe(l1!.n - l1!.unrouted);
    expect(esc.items[0]!.changedPaths).toEqual(expect.arrayContaining(["escalation.level"]));
    // idempotent: a second run the same day does nothing
    await sim.notifications.dailyRun(); await sim.sink.flush();
    const k2 = await sim.sql`SELECT count(*)::int AS n FROM notification WHERE kind LIKE 'ESCALATION%' OR kind = 'REMINDER'`;
    expect(k2[0]!.n).toBe(Object.entries(n).filter(([kk]) => kk.startsWith("ESC") || kk === "REMINDER").reduce((a, [, v]) => a + (v as number), 0));
  }, 60_000);

  it("announces new assignments and thanks people for completing", async () => {
    await sim.notifications.sendLaunchNotices(); await sim.notifications.sendCompletionNotices();
    const [open] = await sim.sql`SELECT count(*)::int AS n FROM compliance_item WHERE launch_notified_at IS NULL AND status IN ('ASSIGNED','IN_PROGRESS')`;
    expect(open!.n).toBe(0);
    const [c] = await sim.sql`SELECT count(*)::int AS n FROM notification WHERE kind = 'COMPLETION'`;
    expect(c!.n).toBeGreaterThan(0);
  });
});

describe("Course Service and template authoring", () => {
  it("audits a course from draft through edits and launch, then every population and due-date change", async () => {
    const owner = "ADM-001";
    await sim.courses.createDraft({ code: "NB-TEST-1", name: "Test Course", category: "Ethics", kind: "NEED_BASED", rules: { regions: ["EMEA"], minLevel: 2 }, dueInDays: 30, steps: 2, durationMin: 30, description: "d", ownerId: owner });
    await sim.courses.edit("NB-TEST-1", { description: "Revised" }, owner, "wording");
    const size = await sim.courses.launch("NB-TEST-1", owner);
    expect(size).toBeGreaterThan(0);
    const res = await sim.courses.changePopulation("NB-TEST-1", { regions: ["EMEA"], minLevel: 4 }, "ADM-003", "narrow to leaders");
    expect(res.removed).toBeGreaterThan(0);
    const ext = await sim.courses.extendDue("NB-TEST-1", 14, "ADM-003", "holiday");
    expect(ext).toBeGreaterThan(0);
    await sim.sink.flush();

    const course = (await auditSearch({ entityType: "course", entityId: "NB-TEST-1" })).items.sort((a, b) => a.version - b.version);
    expect(course.map((x) => x.action)).toEqual(["COURSE_CREATED", "COURSE_EDITED", "COURSE_LAUNCHED", "POPULATION_CHANGED", "DUE_DATE_EXTENDED"]);
    expect(course[3]!.changedPaths).toEqual(expect.arrayContaining(["population.rules"]));
    expect(course[4]!.changedPaths).toEqual(expect.arrayContaining(["schedule.dueDate"]));
    const assigned = await auditSearch({ actions: ["ASSIGNED"], correlationId: "launch-NB-TEST-1" });
    expect(assigned.items.length).toBe(size);
    const removed = await auditSearch({ actions: ["REMOVED_FROM_POPULATION"] });
    expect(removed.items.length).toBe(res.removed);
    const [oos] = await sim.sql`SELECT count(*)::int AS n FROM compliance_item WHERE course_code = 'NB-TEST-1' AND status = 'OUT_OF_SCOPE'`;
    expect(oos!.n).toBe(res.removed);
    // the people launched to are enrolled in LMS
    const [en] = await sim.lmsSql`SELECT count(*)::int AS n FROM enrollment WHERE course_code = 'NB-TEST-1'`;
    expect(en!.n).toBe(size);
  }, 60_000);

  it("onboards new hires into rolling new-hire requirements", async () => {
    const [before] = await sim.sql`SELECT count(*)::int AS n FROM employee`;
    await sim.courses.hire(6); await sim.sink.flush();
    const [after] = await sim.sql`SELECT count(*)::int AS n FROM employee`;
    expect(after!.n - before!.n).toBe(6);
    const items = await auditSearch({ actions: ["ASSIGNED"], actorId: "svc-hr-feed" });
    expect(items.items.length).toBeGreaterThan(0);
  });

  it("audits template authoring, structure edits, publishing and no-op saves", async () => {
    await sim.templates.edit("TPL-ESCALATION_3-en-US", (b) => { b.blocks.reverse(); b.recipients.cc.push("HRBP"); b.tone = "STRICT"; }, "ADM-002", "restructure", "structure");
    await sim.templates.edit("TPL-REMINDER-en-US", () => {}, "ADM-001", "review", "review"); // no change
    await sim.templates.createDraft("LAUNCH", "es-MX", "ADM-007");
    await sim.templates.setStatus("TPL-LAUNCH-es-MX", "PUBLISHED", "ADM-007", "approved");
    await sim.sink.flush();
    const t = await auditSearch({ entityType: "notification_template" });
    const forEsc = t.items.filter((x) => x.entityId === "TPL-ESCALATION_3-en-US").sort((a, b) => a.version - b.version);
    expect(forEsc.map((x) => x.action)).toEqual(["BASELINE", "TEMPLATE_EDITED"]);
    expect(forEsc[1]!.changedPaths).toEqual(expect.arrayContaining(["body.tone", "body.recipients"]));
    // saving without changes stored a baseline only; the second submit was recognised as unchanged
    expect(t.items.filter((x) => x.entityId === "TPL-REMINDER-en-US").map((x) => x.action)).toEqual(["BASELINE"]);
    expect(t.items.filter((x) => x.entityId === "TPL-LAUNCH-es-MX").map((x) => x.action).sort()).toEqual(["TEMPLATE_CREATED", "TEMPLATE_PUBLISHED"]);
  }, 30_000);

  it("keeps a verifiable hash chain for an audited item", async () => {
    const ev = (await auditSearch({ entityType: "compliance_item", actions: ["COURSE_COMPLETED"] })).items[0]!;
    const r = await fetch(`${cfg.auditUrl}/v1/entities/compliance_item/${encodeURIComponent(ev.entityId)}/verify?tenantId=${cfg.tenant}`, { headers: { authorization: `Bearer ${cfg.auditReadKey}` } });
    expect((await r.json()).ok).toBe(true);
  });
});
