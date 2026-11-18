import type postgres from "postgres";
import type { SimClock } from "../clock.js";
import { dateOnly, opTime, withOpTime } from "../clock.js";
import type { Metrics } from "../metrics.js";
import type { AuditSink } from "../sink.js";
import { ITEM_SELECT, SYSTEM_ACTORS, auditItemChange, mapItemRow, type ItemCtx } from "../domain.js";
import { chooseTemplate, render, type TemplateBody } from "../templates.js";
import { empCode } from "../org.js";

interface Tpl { id: string; body: TemplateBody }
type Person = { id: number; name: string };

const ESC = [
  null,
  { level: 1, afterDueDays: 3, role: "MANAGER", label: "manager" },
  { level: 2, afterDueDays: 10, role: "CAREER_MANAGER", label: "career manager" },
  { level: 3, afterDueDays: 17, role: "SERVICE_LINE_LEADER", label: "service line leader" },
] as const;

/**
 * Sends launch notices, reminders, completion notices and level 1-3 escalations from published templates.
 * "Sending" is recorded in the notification table (no mail is actually sent).
 */
export class NotificationService {
  constructor(private sql: postgres.Sql, private clock: SimClock, private metrics: Metrics, private sink: AuditSink) {}

  private now(): Date { return opTime.getStore() ?? this.clock.now(); }

  private async templates(): Promise<Map<string, Tpl>> {
    const rows = await this.sql`SELECT id, kind, locale, body FROM notification_template WHERE status = 'PUBLISHED'`;
    return new Map(rows.map((r) => [`${r.kind}|${r.locale}`, { id: r.id as string, body: r.body as TemplateBody }]));
  }

  private ctxFor(c: ItemCtx): Record<string, string | number> {
    return {
      "employee.name": c.employeeName, "employee.firstName": c.employeeName.split(" ")[0]!, "course.name": c.courseName, "course.code": c.courseCode,
      "item.dueDate": c.dueDate, "item.assignedDate": c.assignedAt.toISOString().slice(0, 10), "item.progress": c.progress,
    };
  }

  private async people(ids: number[]): Promise<Map<number, Person>> {
    const rows = await this.sql`SELECT id, first_name, last_name FROM employee WHERE id = ANY(${[...new Set(ids)]})`;
    return new Map(rows.map((r) => [r.id as number, { id: r.id as number, name: `${r.first_name} ${r.last_name}` }]));
  }

  private async record(rows: { kind: string; level: number | null; employee_id: number; recipient_id: number; item_id: number; course_code: string; template_id: string; subject: string }[]): Promise<void> {
    const now = this.now();
    for (let i = 0; i < rows.length; i += 4000) {
      await this.sql`INSERT INTO notification ${this.sql(rows.slice(i, i + 4000).map((r) => ({ ...r, sent_at: now })), "sent_at", "kind", "level", "employee_id", "recipient_id", "item_id", "course_code", "template_id", "subject")}`;
    }
  }

  private count(kind: string, n: number) { if (n) this.metrics.inc(`notif.${kind}`, this.now(), n); }
  private sample(kind: string, text: string, meta: Record<string, unknown>) { this.metrics.feed("notifications", { t: this.now().toISOString(), kind, text, meta }, 60); }

  /** Items nobody has told yet (new launches, hires, re-additions). */
  async sendLaunchNotices(): Promise<void> {
    return withOpTime(this.clock.now(), async () => {
    const tpls = await this.templates();
    for (let round = 0; round < 20; round++) {
      const rows = await this.sql`SELECT ${ITEM_SELECT(this.sql)} FROM compliance_item i JOIN course c ON c.code = i.course_code AND c.status = 'ACTIVE' JOIN employee e ON e.id = i.employee_id
        WHERE i.launch_notified_at IS NULL AND i.status IN ('ASSIGNED','IN_PROGRESS') LIMIT 5000`;
      if (!rows.length) return;
      const items = rows.map(mapItemRow);
      const out = items.map((c) => {
        const t = chooseTemplate(tpls, "LAUNCH", c.locale) ?? chooseTemplate(tpls, "LAUNCH", "en-US")!;
        return { kind: "LAUNCH", level: null, employee_id: c.employeeId, recipient_id: c.employeeId, item_id: c.id, course_code: c.courseCode, template_id: t.id, subject: render(t.body.subject, this.ctxFor(c)) };
      });
      await this.record(out);
      await this.sql`UPDATE compliance_item SET launch_notified_at = ${this.now()} WHERE id = ANY(${items.map((i) => i.id)})`;
      this.count("LAUNCH", out.length);
      const byCourse = new Map<string, number>();
      for (const c of items) byCourse.set(c.courseName, (byCourse.get(c.courseName) ?? 0) + 1);
      for (const [name, n] of byCourse) this.sample("LAUNCH", `Launch notice: “${name}” → ${n.toLocaleString()} people`, { n });
      if (rows.length < 5000) return;
    }
    });
  }

  async sendCompletionNotices(): Promise<void> {
    return withOpTime(this.clock.now(), async () => {
    const tpls = await this.templates();
    for (let round = 0; round < 20; round++) {
      const rows = await this.sql`SELECT ${ITEM_SELECT(this.sql)} FROM compliance_item i JOIN course c ON c.code = i.course_code JOIN employee e ON e.id = i.employee_id
        WHERE i.status = 'COMPLETE' AND i.completion_notified_at IS NULL LIMIT 5000`;
      if (!rows.length) return;
      const items = rows.map(mapItemRow);
      const out = items.map((c) => {
        const t = chooseTemplate(tpls, "COMPLETION", c.locale) ?? chooseTemplate(tpls, "COMPLETION", "en-US")!;
        return { kind: "COMPLETION", level: null, employee_id: c.employeeId, recipient_id: c.employeeId, item_id: c.id, course_code: c.courseCode, template_id: t.id, subject: render(t.body.subject, this.ctxFor(c)) };
      });
      await this.record(out);
      await this.sql`UPDATE compliance_item SET completion_notified_at = ${this.now()} WHERE id = ANY(${items.map((i) => i.id)})`;
      this.count("COMPLETION", out.length);
      if (rows.length < 5000) return;
    }
    });
  }

  /** Daily: reminders at the warning date, then escalations at due + 3 / 10 / 17 days to the manager, career manager and service-line leader. */
  async dailyRun(): Promise<void> {
    return withOpTime(this.clock.now(), async () => {
    const today = dateOnly(this.now());
    const tpls = await this.templates();
    const corr = `daily-notifications-${today}`;

    // 1. reminders
    for (let round = 0; round < 40; round++) {
      const rows = await this.sql`SELECT ${ITEM_SELECT(this.sql)} FROM compliance_item i JOIN course c ON c.code = i.course_code AND c.status = 'ACTIVE' JOIN employee e ON e.id = i.employee_id
        WHERE i.status IN ('ASSIGNED','IN_PROGRESS') AND i.warn_date <= ${today}::date AND i.due_date >= ${today}::date AND i.reminded_at IS NULL LIMIT 2000`;
      if (!rows.length) break;
      const items = rows.map(mapItemRow);
      const now = this.now();
      const out = [];
      for (const c of items) {
        const before = { ...c };
        const t = chooseTemplate(tpls, "REMINDER", c.locale) ?? chooseTemplate(tpls, "REMINDER", "en-US")!;
        out.push({ kind: "REMINDER", level: null, employee_id: c.employeeId, recipient_id: c.employeeId, item_id: c.id, course_code: c.courseCode, template_id: t.id, subject: render(t.body.subject, this.ctxFor(c)) });
        c.remindedAt = now;
        await auditItemChange(this.sink, before, { ...c, audited: true }, {
          action: "REMINDER_SENT", actor: SYSTEM_ACTORS.notification, reason: `Warning date ${c.warnDate} reached; reminder sent to ${c.employeeName}`,
          correlationId: corr, tags: ["notification", "reminder", "system"], occurredAt: now, source: "notification-service",
        });
      }
      await this.record(out);
      await this.sql`UPDATE compliance_item SET reminded_at = ${now}, audited = true WHERE id = ANY(${items.map((i) => i.id)})`;
      this.count("REMINDER", out.length);
      const byCourse = new Map<string, number>();
      for (const c of items) byCourse.set(c.courseName, (byCourse.get(c.courseName) ?? 0) + 1);
      for (const [name, n] of [...byCourse].sort((a, b) => b[1] - a[1]).slice(0, 5)) this.sample("REMINDER", `Reminder: “${name}” → ${n.toLocaleString()} people`, { n });
      if (rows.length < 2000) break;
    }

    // 2. escalations (one notice per item: the highest level now reached)
    for (let round = 0; round < 40; round++) {
      const rows = await this.sql`SELECT ${ITEM_SELECT(this.sql)} FROM compliance_item i JOIN course c ON c.code = i.course_code AND c.status = 'ACTIVE' JOIN employee e ON e.id = i.employee_id
        WHERE i.status IN ('ASSIGNED','IN_PROGRESS') AND i.escalation_level < 3 AND (
          (i.escalation_level < 1 AND i.due_date + 3 <= ${today}::date) OR (i.escalation_level < 2 AND i.due_date + 10 <= ${today}::date) OR (i.escalation_level < 3 AND i.due_date + 17 <= ${today}::date))
        LIMIT 1500`;
      if (!rows.length) break;
      const items = rows.map(mapItemRow);
      const now = this.now();
      const todayMs = new Date(today + "T00:00:00Z").getTime();
      const recipientIds = items.flatMap((c) => [c.managerId, c.careerManagerId, c.sllId]).filter((x): x is number => x !== null);
      const people = await this.people(recipientIds);
      const out = [];
      const perLevel = [0, 0, 0, 0];
      for (const c of items) {
        const overdue = Math.round((todayMs - new Date(c.dueDate + "T00:00:00Z").getTime()) / 86_400_000);
        const target = overdue >= 17 ? 3 : overdue >= 10 ? 2 : 1;
        const def = ESC[target]!;
        const kind = `ESCALATION_${target}`;
        const t = chooseTemplate(tpls, kind, c.locale) ?? chooseTemplate(tpls, kind, "en-US")!;
        const chain = [c.managerId, c.careerManagerId, c.sllId];
        const toIdx = target - 1;
        const to = chain[toIdx] ?? chain.slice(toIdx + 1).find((x) => x) ?? chain.find((x) => x) ?? null;
        const ccIdx = [0, 1].filter((i) => i < toIdx).map((i) => chain[i]).filter((x): x is number => !!x);
        const subject = render(t.body.subject, this.ctxFor(c));
        if (to) out.push({ kind, level: target, employee_id: c.employeeId, recipient_id: to, item_id: c.id, course_code: c.courseCode, template_id: t.id, subject });
        for (const cc of ccIdx) out.push({ kind, level: target, employee_id: c.employeeId, recipient_id: cc, item_id: c.id, course_code: c.courseCode, template_id: t.id, subject });
        const before = { ...c };
        c.escalationLevel = target; c.escalatedAt = now;
        const rcpt = to ? people.get(to) : undefined;
        await auditItemChange(this.sink, before, { ...c, audited: true }, {
          action: `ESCALATED_LEVEL_${target}`, actor: SYSTEM_ACTORS.notification,
          reason: `${overdue} days past due. Level ${target} escalation sent to ${def.label}${rcpt ? ` ${rcpt.name} (${empCode(rcpt.id)})` : " (no recipient on file)"}`,
          correlationId: corr, tags: ["notification", "escalation", `level-${target}`, "system"], occurredAt: now, source: "notification-service",
        });
        perLevel[target]!++;
      }
      await this.record(out);
      const u = items;
      await this.sql`UPDATE compliance_item i SET escalation_level = t.lvl, escalated_at = ${now}, audited = true
        FROM (SELECT * FROM unnest(${u.map((x) => x.id)}::bigint[], ${u.map((x) => x.escalationLevel)}::int[]) AS t(id, lvl)) t WHERE i.id = t.id`;
      for (let l = 1; l <= 3; l++) {
        this.count(`ESCALATION_${l}`, out.filter((o) => o.level === l).length);
        if (perLevel[l]) this.metrics.inc(`escalated.L${l}`, now, perLevel[l]);
        if (perLevel[l]) this.sample(`ESCALATION_${l}`, `Level ${l} escalation to ${ESC[l]!.label}s: ${perLevel[l]} employees`, { n: perLevel[l] });
      }
      if (rows.length < 1500) break;
    }
    });
  }
}
