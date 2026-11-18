import type postgres from "postgres";
import type { SimClock } from "../clock.js";
import type { Metrics } from "../metrics.js";
import type { AuditSink } from "../sink.js";
import { ITEM_SELECT, SYSTEM_ACTORS, auditItemChange, mapItemRow, type ItemCtx } from "../domain.js";
import type { LmsEvent } from "./lms.js";
import { LMS_TOKEN } from "./lms.js";

export class CompletionService {
  private pollNo = 0;
  constructor(
    private sql: postgres.Sql, private clock: SimClock, private metrics: Metrics, private sink: AuditSink,
    private lmsBase: string,
  ) {}

  /** Every 20 simulated minutes: pull new LMS events and apply them to compliance items. */
  async poll(): Promise<void> {
    const started = Date.now();
    const simNow = this.clock.now();
    const pollId = `lms-poll-${simNow.toISOString().slice(0, 16)}-${++this.pollNo}`;
    const [{ last_seq }] = (await this.sql`SELECT last_seq FROM poll_state WHERE name = 'lms'`) as unknown as [{ last_seq: string }];
    let cursor = Number(last_seq);
    const tally = { events: 0, progress: 0, completed: 0, stale: 0, orphans: 0, pages: 0 };

    for (;;) {
      const res = await fetch(`${this.lmsBase}/api/v1/events?after=${cursor}&limit=2000`, { headers: { authorization: `Bearer ${LMS_TOKEN}` } });
      if (!res.ok) throw new Error(`LMS returned ${res.status}`);
      const page = (await res.json()) as { events: LmsEvent[]; nextSeq: number; more: boolean };
      if (!page.events.length) break;
      tally.pages++;
      await this.apply(page.events, pollId, simNow, tally);
      cursor = page.nextSeq;
      await this.sql`UPDATE poll_state SET last_seq = ${cursor}, updated_at = now() WHERE name = 'lms'`;
      if (!page.more) break;
    }

    const ms = Date.now() - started;
    this.metrics.inc("completion.polls", simNow);
    this.metrics.feed("polls", {
      t: simNow.toISOString(), kind: "poll",
      text: `Polled LMS: ${tally.events} events → ${tally.completed} completions, ${tally.progress} progress updates`,
      meta: { ...tally, cursor, ms },
    }, 40);
  }

  private async apply(events: LmsEvent[], pollId: string, simNow: Date, tally: { events: number; progress: number; completed: number; stale: number; orphans: number }): Promise<void> {
    const emps = events.map((e) => e.employeeId);
    const codes = events.map((e) => e.courseCode);
    const rows = await this.sql`SELECT ${ITEM_SELECT(this.sql)} FROM compliance_item i
      JOIN (SELECT DISTINCT * FROM unnest(${emps}::int[], ${codes}::text[]) AS t(employee_id, course_code)) k ON k.employee_id = i.employee_id AND k.course_code = i.course_code
      JOIN course c ON c.code = i.course_code JOIN employee e ON e.id = i.employee_id`;
    const items = new Map<string, ItemCtx>();
    for (const r of rows) items.set(`${r.employee_id}|${r.course_code}`, mapItemRow(r));

    const changed = new Map<number, ItemCtx>();
    const completions: { item_id: number; employee_id: number; course_code: string; completed_at: Date; score: number | null; lms_event_seq: number }[] = [];

    for (const ev of events) {
      tally.events++;
      const item = items.get(`${ev.employeeId}|${ev.courseCode}`);
      if (!item || ["COMPLETE", "OUT_OF_SCOPE", "WAIVED"].includes(item.status)) { if (!item) tally.orphans++; else tally.stale++; continue; }
      const before = { ...item };
      const stale = ev.progress <= item.progress && ev.type === "PROGRESS";
      if (stale) tally.stale++;
      else if (ev.type === "COMPLETED") {
        item.status = "COMPLETE"; item.progress = 100; item.completedAt = new Date(ev.occurredAt); item.score = ev.score;
        completions.push({ item_id: item.id, employee_id: item.employeeId, course_code: item.courseCode, completed_at: item.completedAt, score: ev.score, lms_event_seq: ev.seq });
        tally.completed++;
        this.metrics.inc("items.completed", simNow);
      } else {
        item.status = "IN_PROGRESS"; item.progress = ev.progress; tally.progress++;
        this.metrics.inc("items.progress", simNow);
      }
      item.lastEventSeq = ev.seq; item.polledAt = simNow.toISOString();
      changed.set(item.id, item);
      // A replayed or stale event is still submitted: the audit service recognises the snapshot is unchanged and stores nothing.
      await auditItemChange(this.sink, before, { ...item, audited: true }, {
        action: ev.type === "COMPLETED" ? "COURSE_COMPLETED" : "PROGRESS_UPDATED",
        actor: SYSTEM_ACTORS.completion, reason: `LMS event #${ev.seq} (${ev.type.toLowerCase()}, ${ev.progress}%)`,
        correlationId: pollId, tags: ["lms", "system"], occurredAt: new Date(ev.occurredAt), source: "completion-service",
      });
      item.audited = true;
    }

    if (changed.size) {
      const list = [...changed.values()];
      await this.sql`UPDATE compliance_item i SET status = u.status, progress = u.progress, completed_at = u.completed_at::timestamptz, score = u.score, audited = true
        FROM (SELECT * FROM unnest(${list.map((x) => x.id)}::bigint[], ${list.map((x) => x.status)}::text[], ${list.map((x) => x.progress)}::int[],
                                   ${list.map((x) => x.completedAt?.toISOString() ?? null)}::text[], ${list.map((x) => x.score)}::int[]) AS t(id, status, progress, completed_at, score)) u
        WHERE i.id = u.id`;
    }
    if (completions.length) await this.sql`INSERT INTO completion ${this.sql(completions, "item_id", "employee_id", "course_code", "completed_at", "score", "lms_event_seq")}`;
  }
}
