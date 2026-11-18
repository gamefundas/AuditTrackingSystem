import Fastify, { type FastifyInstance } from "fastify";
import type postgres from "postgres";
import type { SimClock } from "../clock.js";
import type { Metrics } from "../metrics.js";
import { Rng } from "../rng.js";
import { activityDelayMs, nextWorkingTime } from "../behavior.js";

export interface LmsEvent { seq: number; enrollmentId: number; employeeId: number; courseCode: string; type: "PROGRESS" | "COMPLETED"; progress: number; score: number | null; occurredAt: string }
export interface EnrollmentIn { employeeId: number; courseCode: string; assignedAt: string; dueDate: string; steps: number; utcOffsetMin: number }

export const LMS_TOKEN = "lms-sim-token";

/**
 * Stand-in for the LMS LMS. It owns enrollments and learner activity; it exposes only a pull API
 * (events after a cursor) and an enrollment API, like the real integration would.
 */
export class LmsService {
  readonly app: FastifyInstance;
  private rng = new Rng(4242);
  private timer?: NodeJS.Timeout;
  private busy = false;
  duplicateRate = 0.015;
  maxPerTick = 3000;

  constructor(private sql: postgres.Sql, private clock: SimClock, private metrics: Metrics) {
    this.app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });
    this.app.addHook("onRequest", async (req, reply) => {
      if (req.headers.authorization !== `Bearer ${LMS_TOKEN}`) return reply.status(401).send({ error: "unauthorized" });
    });
    this.app.get("/api/v1/events", async (req) => {
      const q = req.query as { after?: string; limit?: string };
      const after = Number(q.after ?? 0);
      const limit = Math.min(Number(q.limit ?? 2000), 5000);
      const rows = await this.sql`SELECT seq, enrollment_id, employee_id, course_code, type, progress, score, occurred_at FROM event WHERE seq > ${after} ORDER BY seq LIMIT ${limit + 1}`;
      const more = rows.length > limit;
      const events: LmsEvent[] = rows.slice(0, limit).map((r) => ({
        seq: Number(r.seq), enrollmentId: Number(r.enrollment_id), employeeId: r.employee_id, courseCode: r.course_code,
        type: r.type, progress: r.progress, score: r.score, occurredAt: (r.occurred_at as Date).toISOString(),
      }));
      return { events, nextSeq: events.length ? events[events.length - 1]!.seq : after, more, serverTime: this.clock.now().toISOString() };
    });
    this.app.post("/api/v1/enrollments", async (req) => {
      const items = (req.body as { items: EnrollmentIn[] }).items;
      return { enrolled: await this.enroll(items) };
    });
    this.app.post("/api/v1/enrollments/withdraw", async (req) => {
      const items = (req.body as { items: { employeeId: number; courseCode: string }[] }).items;
      let n = 0;
      for (let i = 0; i < items.length; i += 2000) {
        const chunk = items.slice(i, i + 2000);
        const r = await this.sql`UPDATE enrollment e SET status = 'WITHDRAWN', next_activity_at = NULL
          FROM (SELECT * FROM unnest(${chunk.map((c) => c.employeeId)}::int[], ${chunk.map((c) => c.courseCode)}::text[]) AS t(employee_id, course_code)) t
          WHERE e.employee_id = t.employee_id AND e.course_code = t.course_code AND e.status <> 'COMPLETED'`;
        n += r.count;
      }
      return { withdrawn: n };
    });
    this.app.get("/api/v1/stats", async () => {
      const [r] = await this.sql`SELECT count(*) FILTER (WHERE status NOT IN ('COMPLETED','WITHDRAWN'))::int AS open, count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed, (SELECT max(seq) FROM event) AS last_seq FROM enrollment`;
      return r;
    });
  }

  async enroll(items: EnrollmentIn[]): Promise<number> {
    const now = this.clock.now().getTime();
    let n = 0;
    for (let i = 0; i < items.length; i += 4000) {
      const chunk = items.slice(i, i + 4000);
      const rows = chunk.map((x) => {
        const due = new Date(x.dueDate + "T00:00:00Z").getTime();
        const next = nextWorkingTime(now + activityDelayMs(this.rng, now, due), x.utcOffsetMin, this.rng);
        const never = this.rng.chance(0.05);
        return {
          employee_id: x.employeeId, course_code: x.courseCode, assigned_at: x.assignedAt, due_date: x.dueDate,
          steps: x.steps, utc_offset_min: x.utcOffsetMin, next_activity_at: never ? null : new Date(next).toISOString(),
        };
      });
      const r = await this.sql`INSERT INTO enrollment ${this.sql(rows, "employee_id", "course_code", "assigned_at", "due_date", "steps", "utc_offset_min", "next_activity_at")}
        ON CONFLICT (employee_id, course_code) DO NOTHING`;
      n += r.count;
    }
    return n;
  }

  async start(): Promise<void> {
    await this.app.listen({ port: Number(new URL(this.baseUrl).port), host: "127.0.0.1" });
    this.timer = setInterval(() => void this.tick(), 500);
  }
  baseUrl = "http://127.0.0.1:4101";
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); await this.app.close(); }

  /** Learners act: advance everyone whose next-activity time has arrived. */
  async tick(): Promise<void> {
    if (this.busy || this.clock.isPaused) return;
    this.busy = true;
    try {
      const nowD = this.clock.now();
      const now = nowD.getTime();
      const t0 = Date.now();
      while (Date.now() - t0 < 350) {
        const n = await this.sql.begin(async (tx) => {
          const rows = await tx`SELECT id, employee_id, course_code, progress, status, steps, due_date, utc_offset_min FROM enrollment
            WHERE next_activity_at <= ${nowD} AND status NOT IN ('COMPLETED','WITHDRAWN') AND next_activity_at IS NOT NULL
            ORDER BY next_activity_at LIMIT ${this.maxPerTick} FOR UPDATE SKIP LOCKED`;
          if (!rows.length) return 0;
          const upd: { id: number; progress: number; status: string; next: string | null }[] = [];
          const evs: { enrollment_id: number; employee_id: number; course_code: string; type: string; progress: number; score: number | null; occurred_at: Date }[] = [];
          for (const r of rows) {
            const due = (r.due_date as Date).getTime();
            const wt = nextWorkingTime(now, r.utc_offset_min, this.rng);
            if (wt - now > 1000) { // outside the learner's working hours: try again inside the window
              upd.push({ id: r.id, progress: r.progress, status: r.status, next: new Date(wt).toISOString() });
              continue;
            }
            const jitter = new Date(now - this.rng.int(0, 30_000));
            const step = Math.round(100 / r.steps);
            const progress = Math.min(100, r.progress + step);
            const done = progress >= 100 || r.steps === 1;
            if (done) {
              upd.push({ id: r.id, progress: 100, status: "COMPLETED", next: null });
              evs.push({ enrollment_id: r.id, employee_id: r.employee_id, course_code: r.course_code, type: "COMPLETED", progress: 100, score: 70 + this.rng.int(0, 30), occurred_at: jitter });
            } else {
              const delay = Math.min(activityDelayMs(this.rng, now, due), 6 * 86_400_000);
              upd.push({ id: r.id, progress, status: "IN_PROGRESS", next: new Date(nextWorkingTime(now + Math.max(delay / 6, 3_600_000), r.utc_offset_min, this.rng)).toISOString() });
              evs.push({ enrollment_id: r.id, employee_id: r.employee_id, course_code: r.course_code, type: "PROGRESS", progress, score: null, occurred_at: jitter });
            }
            if (this.rng.chance(this.duplicateRate)) evs.push({ ...evs[evs.length - 1]! }); // at-least-once delivery
          }
          await tx`UPDATE enrollment e SET progress = u.progress, status = u.status, next_activity_at = u.next::timestamptz
            FROM (SELECT * FROM unnest(${upd.map((u) => u.id)}::bigint[], ${upd.map((u) => u.progress)}::int[], ${upd.map((u) => u.status)}::text[], ${upd.map((u) => u.next)}::text[]) AS t(id, progress, status, next)) u
            WHERE e.id = u.id`;
          // a batch can be all reschedules (everyone outside working hours); an empty INSERT would fail and roll them back
          if (evs.length) await tx`INSERT INTO event ${tx(evs, "enrollment_id", "employee_id", "course_code", "type", "progress", "score", "occurred_at")}`;
          const comp = evs.filter((e) => e.type === "COMPLETED").length;
          this.metrics.inc("lms.events", nowD, evs.length);
          this.metrics.inc("lms.completed", nowD, comp);
          return rows.length;
        });
        if (n < this.maxPerTick) break;
      }
    } catch (e) {
      this.metrics.feed("errors", { t: this.clock.now().toISOString(), kind: "lms", text: (e as Error).message });
    } finally {
      this.busy = false;
    }
  }
}
