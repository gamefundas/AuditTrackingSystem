import postgres from "postgres";
import { AuditClient } from "@auditservice/client";
import type { SimConfig } from "./config.js";
import { Scheduler, SimClock, dateOnly } from "./clock.js";
import { Metrics } from "./metrics.js";
import { AuditSink } from "./sink.js";
import { Rng } from "./rng.js";
import { LmsService } from "./services/lms.js";
import { CompletionService } from "./services/completion.js";
import { CourseService } from "./services/course.js";
import { NotificationService } from "./services/notification.js";
import { TemplateAdmin } from "./services/template-admin.js";

export class Simulation {
  readonly clock: SimClock;
  readonly metrics = new Metrics();
  readonly sql: postgres.Sql;
  readonly lmsSql: postgres.Sql;
  readonly audit: AuditClient;
  readonly sink: AuditSink;
  readonly lms: LmsService;
  readonly completion: CompletionService;
  readonly courses: CourseService;
  readonly templates: TemplateAdmin;
  readonly notifications: NotificationService;
  readonly scheduler: Scheduler;
  dayIndex = 0;
  finished = false;
  private statsTimer?: NodeJS.Timeout;

  constructor(readonly cfg: SimConfig) {
    this.clock = new SimClock(new Date(`${cfg.simDate}T${cfg.simTime}:00Z`), cfg.speed);
    this.sql = postgres(cfg.complianceUrl, { max: 10, onnotice: () => {} });
    this.lmsSql = postgres(cfg.lmsUrl, { max: 6, onnotice: () => {} });
    this.audit = new AuditClient({ baseUrl: cfg.auditUrl, getToken: () => cfg.auditWriteKey, tenantId: cfg.tenant, source: "compliance-simulator", maxRetries: 6, timeoutMs: 30_000 });
    this.sink = new AuditSink(this.audit, this.clock, this.metrics, { concurrency: cfg.auditConcurrency, maxPending: 20_000 });
    this.lms = new LmsService(this.lmsSql, this.clock, this.metrics);
    this.lms.baseUrl = `http://127.0.0.1:${cfg.lmsPort}`;
    const lmsBase = this.lms.baseUrl;
    this.completion = new CompletionService(this.sql, this.clock, this.metrics, this.sink, lmsBase);
    const rng = new Rng(777);
    this.courses = new CourseService({ sql: this.sql, clock: this.clock, metrics: this.metrics, sink: this.sink, lmsBase, rng });
    this.templates = new TemplateAdmin(this.sql, this.clock, this.metrics, this.sink);
    this.notifications = new NotificationService(this.sql, this.clock, this.metrics, this.sink);
    this.scheduler = new Scheduler(this.clock, (name, e) => {
      this.metrics.feed("errors", { t: this.clock.now().toISOString(), kind: "job", text: `${name}: ${(e as Error).message}` });
      console.error(`[job ${name}]`, e);
    });
  }

  /** Teach the audit service how to treat each entity type (idempotent). */
  async configureAudit(): Promise<void> {
    const put = async (type: string, body: Record<string, unknown>) => {
      const r = await fetch(`${this.cfg.auditUrl}/v1/config/entity-types/${type}`, {
        method: "PUT", headers: { authorization: `Bearer ${this.cfg.auditWriteKey}`, "content-type": "application/json" },
        body: JSON.stringify({ tenantId: this.cfg.tenant, ...body }),
      });
      if (!r.ok) throw new Error(`audit config for ${type} failed: ${r.status} ${await r.text()}`);
    };
    // lmsSync is poll bookkeeping (event cursor, poll time): it must not by itself create audit events.
    await put("compliance_item", { onNoChange: "skip", ignorePaths: ["lmsSync"], arrayKeys: ["id"], snapshotEvery: 40 });
    await put("course", { onNoChange: "skip", ignorePaths: [], arrayKeys: ["id"], snapshotEvery: 25 });
    await put("notification_template", { onNoChange: "skip", ignorePaths: ["body.lastRenderedAt"], arrayKeys: ["id"], snapshotEvery: 25 });
  }

  private planDay(dayStart: Date, idx: number): void {
    const at = (name: string, when: Date, run: () => Promise<void>) => this.scheduler.at(name, when, run);
    this.courses.planDay(at, dayStart, idx);
    this.templates.planDay(at, dayStart, idx);
  }

  async start(): Promise<void> {
    await this.configureAudit();
    await this.lms.start();
    const dayStart = new Date(dateOnly(this.clock.now()) + "T00:00:00Z");
    this.metrics.newDay(0);
    this.planDay(dayStart, 0);

    this.scheduler.every("lms poll", 20, () => this.completion.poll());
    this.scheduler.every("launch notices", 15, () => this.notifications.sendLaunchNotices());
    this.scheduler.every("completion notices", 15, () => this.notifications.sendCompletionNotices());
    this.scheduler.dailyAt("daily notifications", "10:00", () => this.notifications.dailyRun());
    this.scheduler.dailyAt("rollover", "00:00", async () => {
      if (this.cfg.days && this.dayIndex + 1 >= this.cfg.days) { this.finished = true; this.clock.pause(); this.metrics.feed("admin", { t: this.clock.now().toISOString(), kind: "system", text: `Simulation complete after ${this.cfg.days} day(s)` }); return; }
      this.dayIndex++;
      this.metrics.newDay(this.dayIndex);
      this.planDay(new Date(dateOnly(this.clock.now()) + "T00:00:00Z"), this.dayIndex);
    });
    this.scheduler.start();
    await this.refreshStats();
    this.statsTimer = setInterval(() => void this.refreshStats().catch(() => {}), 8000);
  }

  async stop(): Promise<void> {
    this.scheduler.stop();
    if (this.statsTimer) clearInterval(this.statsTimer);
    await this.sink.flush();
    await this.lms.stop();
    await this.sql.end({ timeout: 5 });
    await this.lmsSql.end({ timeout: 5 });
  }

  private statsBusy = false;
  async refreshStats(): Promise<void> {
    if (this.statsBusy) return;
    this.statsBusy = true;
    try {
      const today = dateOnly(this.clock.now());
      const [[o], statusRows, courses, escRows, [sab]] = await Promise.all([
        this.sql`SELECT (SELECT count(*)::int FROM employee) AS employees, (SELECT count(*)::int FROM course WHERE status = 'ACTIVE') AS active_courses,
                        (SELECT count(*)::int FROM course WHERE status = 'DRAFT') AS draft_courses, (SELECT count(*)::int FROM notification_template WHERE status = 'PUBLISHED') AS templates`,
        this.sql`SELECT status, count(*)::int AS n FROM compliance_item GROUP BY 1`,
        this.sql`SELECT c.kind, c.status, count(*)::int AS courses FROM course c GROUP BY 1, 2`,
        this.sql`SELECT escalation_level AS lvl, count(*)::int AS n FROM compliance_item WHERE status IN ('ASSIGNED','IN_PROGRESS') AND due_date < ${today}::date GROUP BY 1`,
        this.lmsSql`SELECT (SELECT count(*)::int FROM enrollment WHERE status NOT IN ('COMPLETED','WITHDRAWN')) AS open, (SELECT coalesce(max(seq), 0)::bigint FROM event) AS last_seq`,
      ]);
      const [od] = await this.sql`SELECT count(*)::int AS n FROM compliance_item WHERE status IN ('ASSIGNED','IN_PROGRESS') AND due_date < ${today}::date`;
      this.metrics.gauge("stats", {
        ...o, byStatus: Object.fromEntries(statusRows.map((r) => [r.status, r.n])), courseKinds: courses,
        overdueOpen: od!.n, overdueByLevel: Object.fromEntries(escRows.map((r) => [r.lvl, r.n])),
        lmsOpen: sab!.open, lmsLastSeq: Number(sab!.last_seq),
      });
    } finally { this.statsBusy = false; }
  }
}
