import type postgres from "postgres";
import { opTime, withOpTime, type SimClock } from "../clock.js";
import type { Metrics } from "../metrics.js";
import type { AuditSink } from "../sink.js";
import { ADMINS } from "../catalog.js";
import { defaultBody, templateId, type TemplateBody, type TemplateKind } from "../templates.js";
import { adminActor } from "./course.js";

export interface TemplateRow { id: string; kind: string; locale: string; name: string; status: string; version: number; body: TemplateBody; updatedBy: string; auditStarted: boolean }

/** The Compliance Admin's template workbench: author, edit structure/content/attributes, publish, archive. All of it is audited. */
export class TemplateAdmin {
  constructor(private sql: postgres.Sql, private clock: SimClock, private metrics: Metrics, private sink: AuditSink) {}

  private now(): Date { return opTime.getStore() ?? this.clock.now(); }

  async get(id: string): Promise<TemplateRow> {
    const [r] = await this.sql`SELECT * FROM notification_template WHERE id = ${id}`;
    if (!r) throw new Error(`unknown template ${id}`);
    return { id: r.id, kind: r.kind, locale: r.locale, name: r.name, status: r.status, version: r.version, body: r.body, updatedBy: r.updated_by, auditStarted: r.audit_started };
  }
  private snapshot(t: TemplateRow): Record<string, unknown> {
    return { id: t.id, kind: t.kind, locale: t.locale, name: t.name, status: t.status, version: t.version, body: t.body, updatedBy: t.updatedBy };
  }
  private async audit(before: TemplateRow | null, after: TemplateRow, action: string, adminId: string, reason: string, tags: string[]): Promise<void> {
    const now = this.now();
    if (before && !before.auditStarted) {
      await this.sink.enqueue({ entityType: "notification_template", entityId: after.id, payload: this.snapshot(before), action: "BASELINE", actor: { id: "svc-baseline", type: "SYSTEM", name: "Baseline capture" },
        reason: "State before the first recorded change", occurredAt: new Date(now.getTime() - 1000), tags: ["baseline"], source: "template-admin" });
    }
    await this.sink.enqueue({ entityType: "notification_template", entityId: after.id, payload: this.snapshot(after), action, actor: adminActor(adminId), reason, occurredAt: now, tags: ["template", ...tags], source: "template-admin", correlationId: `template-${after.id}` });
    await this.sql`UPDATE notification_template SET audit_started = true WHERE id = ${after.id}`;
    this.metrics.inc("template.audited", now);
  }
  private note(text: string, id: string) { this.metrics.feed("admin", { t: this.now().toISOString(), kind: "template", text, meta: { id } }, 80); }

  async createDraft(kind: TemplateKind, locale: string, adminId: string): Promise<TemplateRow> {
    return withOpTime(this.clock.now(), async () => {
    const id = templateId(kind, locale);
    const body = defaultBody(kind, locale);
    await this.sql`INSERT INTO notification_template (id, kind, locale, name, status, version, body, updated_by, audit_started) VALUES (${id}, ${kind}, ${locale}, ${`${kind.replace("_", " ")} (${locale})`}, 'DRAFT', 1, ${this.sql.json(body as never)}, ${adminId}, true)`;
    const t = await this.get(id);
    await this.audit(null, t, "TEMPLATE_CREATED", adminId, `New ${locale} template authored`, ["draft"]);
    this.metrics.inc("template.edited", this.now());
    this.note(`${adminActor(adminId).name} created draft template ${id}`, id);
    return t;
    });
  }

  /** Edit a template's body/attributes. The mutator receives a deep copy. Saving without a real change is still recorded as an attempt (and the audit store skips it). */
  async edit(id: string, mutate: (b: TemplateBody) => void, adminId: string, reason: string, what: string): Promise<void> {
    return withOpTime(this.clock.now(), async () => {
    const before = await this.get(id);
    const body = structuredClone(before.body);
    mutate(body);
    const changed = JSON.stringify(body) !== JSON.stringify(before.body);
    const after: TemplateRow = { ...before, body, updatedBy: adminId, version: changed ? before.version + 1 : before.version };
    await this.sql`UPDATE notification_template SET body = ${this.sql.json(body as never)}, version = ${after.version}, updated_by = ${adminId}, updated_at = now() WHERE id = ${id}`;
    await this.audit(before, after, "TEMPLATE_EDITED", adminId, reason, [what]);
    this.metrics.inc("template.edited", this.now());
    this.note(`${adminActor(adminId).name} ${changed ? "edited" : "re-saved (no change)"} ${id}: ${what}`, id);
    });
  }

  async setStatus(id: string, status: "PUBLISHED" | "ARCHIVED", adminId: string, reason: string): Promise<void> {
    return withOpTime(this.clock.now(), async () => {
    const before = await this.get(id);
    const after: TemplateRow = { ...before, status, version: before.version + 1, updatedBy: adminId };
    await this.sql`UPDATE notification_template SET status = ${status}, version = ${after.version}, updated_by = ${adminId}, updated_at = now() WHERE id = ${id}`;
    await this.audit(before, after, status === "PUBLISHED" ? "TEMPLATE_PUBLISHED" : "TEMPLATE_ARCHIVED", adminId, reason, [status.toLowerCase()]);
    this.metrics.inc("template.edited", this.now());
    this.note(`${adminActor(adminId).name} ${status.toLowerCase()} ${id}`, id);
    });
  }

  planDay(at: (name: string, when: Date, run: () => Promise<void>) => void, dayStart: Date, dayIndex: number): void {
    const t = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return new Date(dayStart.getTime() + (h! * 60 + m!) * 60_000); };
    const safe = (n: string, f: () => Promise<unknown>) => async () => { try { await f(); } catch (e) { this.metrics.feed("errors", { t: this.now().toISOString(), kind: "template", text: `${n}: ${(e as Error).message}` }); } };
    const who = ADMINS.map((a) => a.id);
    at("tpl: reword launch", t("08:45"), safe("reword", () => this.edit("TPL-LAUNCH-en-US", (b) => { b.blocks.find((x) => x.id === "b2")!.text = "Hello {{employee.firstName}}, you have been assigned {{course.name}}. Please complete it by {{item.dueDate}} – it takes about 30 minutes."; }, who[0]!, "Add time estimate to improve completion rates", "content")));
    at("tpl: translation", t("09:20"), safe("translation", () => this.edit("TPL-REMINDER-de-DE", (b) => { b.translation = "COMPLETE"; b.blocks[1]!.text = "{{employee.firstName}}, {{course.name}} ist noch offen und am {{item.dueDate}} fällig."; b.blocks[0]!.text = "Ihre Compliance-Aufgabe ist bald fällig"; }, who[2]!, "German translation reviewed by Legal", "translation")));
    at("tpl: restructure final notice", t("09:30"), safe("restructure", () => this.edit("TPL-ESCALATION_3-en-US", (b) => {
      const [b3, b4] = [b.blocks.find((x) => x.id === "b3")!, b.blocks.find((x) => x.id === "b4")!];
      b.blocks = b.blocks.map((x) => (x.id === "b3" ? b4 : x.id === "b4" ? b3 : x));
      b.blocks.push({ id: "b5", type: "paragraph", text: "Your HR Business Partner has been copied on this notice." });
      b.recipients.cc = [...b.recipients.cc, "HR_BUSINESS_PARTNER"];
    }, who[1]!, "Add HRBP visibility and move the action deadline before the details", "structure")));
    at("tpl: tone", t("11:00"), safe("tone", () => this.edit("TPL-ESCALATION_1-en-GB", (b) => { b.tone = "FRIENDLY"; b.blocks[1]!.text = "{{employee.name}} has not yet completed {{course.name}} (due {{item.dueDate}}). A quick nudge from you would help."; }, who[3]!, "UK works council feedback: softer first-level tone", "tone")));
    const locale = dayIndex % 2 === 0 ? "es-MX" : "nl-NL";
    at("tpl: new locale draft", t("13:10"), safe("draft", () => this.createDraft("LAUNCH", locale, who[6]!)));
    at("tpl: new locale edit", t("13:50"), safe("draft edit", () => this.edit(templateId("LAUNCH", locale), (b) => { b.subject = locale === "es-MX" ? "Acción requerida: {{course.name}} – vence el {{item.dueDate}}" : "Actie vereist: {{course.name}} – uiterlijk {{item.dueDate}}"; b.translation = "COMPLETE"; }, who[6]!, "Localised subject line", "translation")));
    at("tpl: new locale publish", t("14:30"), safe("publish", () => this.setStatus(templateId("LAUNCH", locale), "PUBLISHED", who[6]!, "Approved by regional Compliance lead")));
    at("tpl: resave", t("15:15"), safe("resave", () => this.edit("TPL-REMINDER-en-US", () => {}, who[0]!, "Reviewed – no changes needed", "review")));
  }
}
