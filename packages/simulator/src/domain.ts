import type postgres from "postgres";
import type { SubmitRequest } from "@auditservice/client";
import type { AuditSink } from "./sink.js";
import { empCode } from "./org.js";

export interface ItemCtx {
  id: number; courseCode: string; courseName: string; kind: string; category: string; steps: number;
  employeeId: number; employeeName: string; serviceLine: string; country: string; level: number; title: string; locale: string;
  managerId: number | null; careerManagerId: number | null; sllId: number | null;
  status: string; progress: number; assignedAt: Date; dueDate: string; warnDate: string;
  completedAt: Date | null; score: number | null; escalationLevel: number; escalatedAt: Date | null; remindedAt: Date | null;
  audited: boolean; ruleVersion: number; lastEventSeq?: number; polledAt?: string;
}

export const SYSTEM_ACTORS = {
  completion: { id: "svc-completion", type: "SYSTEM", name: "Completion Service" },
  notification: { id: "svc-notification", type: "SYSTEM", name: "Notification Service" },
  course: { id: "svc-course", type: "SYSTEM", name: "Course Service" },
  hr: { id: "svc-hr-feed", type: "SYSTEM", name: "HR Feed Integration" },
} as const;

export const itemEntityId = (courseCode: string, employeeId: number) => `${courseCode}:${empCode(employeeId)}`;
const d = (x: Date | null) => (x ? x.toISOString() : null);
const dateStr = (x: unknown) => (x instanceof Date ? x.toISOString().slice(0, 10) : String(x));

/** The auditable state of a compliance item. `lmsSync` is bookkeeping and is excluded by the entity-type config. */
export function itemSnapshot(c: ItemCtx): Record<string, unknown> {
  return {
    course: { code: c.courseCode, name: c.courseName, kind: c.kind, category: c.category },
    employee: {
      id: empCode(c.employeeId), name: c.employeeName, serviceLine: c.serviceLine, country: c.country, level: c.level, title: c.title,
      managerId: c.managerId ? empCode(c.managerId) : null, careerManagerId: c.careerManagerId ? empCode(c.careerManagerId) : null,
      serviceLineLeaderId: c.sllId ? empCode(c.sllId) : null,
    },
    status: c.status, progress: c.progress, assignedAt: d(c.assignedAt), dueDate: c.dueDate, warnDate: c.warnDate,
    completedAt: d(c.completedAt), score: c.score,
    escalation: { level: c.escalationLevel, escalatedAt: d(c.escalatedAt) },
    reminders: { lastReminderAt: d(c.remindedAt) },
    population: { assignedUnderRuleVersion: c.ruleVersion },
    lmsSync: { lastEventSeq: c.lastEventSeq ?? null, polledAt: c.polledAt ?? null },
  };
}

export function mapItemRow(r: postgres.Row): ItemCtx {
  return {
    id: Number(r.id), courseCode: r.course_code, courseName: r.cname, kind: r.kind, category: r.category, steps: r.steps,
    employeeId: r.employee_id, employeeName: `${r.first_name} ${r.last_name}`, serviceLine: r.service_line, country: r.country,
    level: r.level, title: r.title, locale: r.locale, managerId: r.manager_id, careerManagerId: r.career_manager_id, sllId: r.sll_id,
    status: r.status, progress: r.progress, assignedAt: r.assigned_at, dueDate: dateStr(r.due_date), warnDate: dateStr(r.warn_date),
    completedAt: r.completed_at, score: r.score, escalationLevel: r.escalation_level, escalatedAt: r.escalated_at, remindedAt: r.reminded_at,
    audited: r.audited, ruleVersion: r.rule_version,
  };
}

export const ITEM_SELECT = (sql: postgres.Sql) => sql`
  i.id, i.course_code, i.employee_id, i.status, i.progress, i.assigned_at, i.due_date, i.warn_date, i.completed_at, i.score,
  i.escalation_level, i.escalated_at, i.reminded_at, i.audited, i.rule_version,
  c.name AS cname, c.kind, c.category, c.steps,
  e.first_name, e.last_name, e.service_line, e.country, e.level, e.title, e.locale, e.manager_id, e.career_manager_id, e.sll_id`;

export interface ChangeMeta {
  action: string;
  actor: { id: string; type: string; name: string };
  reason: string;
  correlationId: string;
  tags?: string[];
  occurredAt: Date;
  source: string;
}

/**
 * Audit a change to a compliance item. The first time an item is audited we first record its state *before*
 * the change as a BASELINE version, so history never starts in the middle of a story.
 * Pass the context as it was before the change, and the context after.
 */
export async function auditItemChange(sink: AuditSink, before: ItemCtx, after: ItemCtx, m: ChangeMeta): Promise<void> {
  const entityId = itemEntityId(after.courseCode, after.employeeId);
  const base = (payload: Record<string, unknown>, extra: Partial<SubmitRequest>): SubmitRequest => ({
    entityType: "compliance_item", entityId, payload, source: m.source, correlationId: m.correlationId, tags: m.tags, ...extra,
  });
  if (!before.audited) {
    await sink.enqueue(base(itemSnapshot(before), {
      action: "BASELINE", actor: { id: "svc-baseline", type: "SYSTEM", name: "Baseline capture" },
      reason: "State when the item was first tracked in the audit trail (before the change that follows)",
      occurredAt: new Date(m.occurredAt.getTime() - 1000), tags: ["baseline"],
    }));
  }
  await sink.enqueue(base(itemSnapshot(after), { action: m.action, actor: m.actor, reason: m.reason, occurredAt: m.occurredAt }));
}
