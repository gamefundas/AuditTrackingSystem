export const TEMPLATE_KINDS = ["LAUNCH", "REMINDER", "COMPLETION", "ESCALATION_1", "ESCALATION_2", "ESCALATION_3"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];
export const TEMPLATE_LOCALES = ["en-US", "en-GB", "de-DE", "fr-FR", "ja-JP", "pt-BR"] as const;

export interface TemplateBlock { id: string; type: "heading" | "paragraph" | "details" | "button" | "footer"; text: string }
export interface TemplateBody {
  subject: string;
  blocks: TemplateBlock[];
  placeholders: string[];
  recipients: { to: "EMPLOYEE" | "MANAGER" | "CAREER_MANAGER" | "SERVICE_LINE_LEADER"; cc: string[] };
  tone: "FRIENDLY" | "FORMAL" | "STRICT" | "FINAL_WARNING";
  channel: "EMAIL";
  translation: "N/A" | "PENDING" | "COMPLETE";
  lastRenderedAt?: string;
}

const SUBJECTS: Record<TemplateKind, Record<string, string>> = {
  LAUNCH: { "en-US": "Action required: {{course.name}} – due {{item.dueDate}}", "en-GB": "Action required: {{course.name}} – due {{item.dueDate}}", "de-DE": "Aktion erforderlich: {{course.name}} – fällig am {{item.dueDate}}", "fr-FR": "Action requise : {{course.name}} – à terminer avant le {{item.dueDate}}", "ja-JP": "【要対応】{{course.name}}（期限：{{item.dueDate}}）", "pt-BR": "Ação necessária: {{course.name}} – vencimento em {{item.dueDate}}" },
  REMINDER: { "en-US": "Reminder: {{course.name}} is due {{item.dueDate}}", "en-GB": "Reminder: {{course.name}} is due {{item.dueDate}}", "de-DE": "Erinnerung: {{course.name}} ist am {{item.dueDate}} fällig", "fr-FR": "Rappel : {{course.name}} à terminer avant le {{item.dueDate}}", "ja-JP": "リマインダー：{{course.name}}（期限：{{item.dueDate}}）", "pt-BR": "Lembrete: {{course.name}} vence em {{item.dueDate}}" },
  COMPLETION: { "en-US": "Thank you – {{course.name}} completed", "en-GB": "Thank you – {{course.name}} completed", "de-DE": "Vielen Dank – {{course.name}} abgeschlossen", "fr-FR": "Merci – {{course.name}} terminé", "ja-JP": "完了のお知らせ：{{course.name}}", "pt-BR": "Obrigado – {{course.name}} concluído" },
  ESCALATION_1: { "en-US": "Overdue: {{employee.name}} has not completed {{course.name}}", "en-GB": "Overdue: {{employee.name}} has not completed {{course.name}}", "de-DE": "Überfällig: {{employee.name}} hat {{course.name}} nicht abgeschlossen", "fr-FR": "En retard : {{employee.name}} n'a pas terminé {{course.name}}", "ja-JP": "未完了：{{employee.name}}さんが{{course.name}}を完了していません", "pt-BR": "Em atraso: {{employee.name}} não concluiu {{course.name}}" },
  ESCALATION_2: { "en-US": "Second notice: {{employee.name}} remains non-compliant – {{course.name}}", "en-GB": "Second notice: {{employee.name}} remains non-compliant – {{course.name}}", "de-DE": "Zweite Mitteilung: {{employee.name}} – {{course.name}} weiterhin offen", "fr-FR": "Deuxième avis : {{employee.name}} – {{course.name}} toujours non conforme", "ja-JP": "第2通知：{{employee.name}}さん – {{course.name}} 未対応", "pt-BR": "Segundo aviso: {{employee.name}} segue pendente – {{course.name}}" },
  ESCALATION_3: { "en-US": "FINAL NOTICE: {{employee.name}} – {{course.name}} – disciplinary action may follow", "en-GB": "FINAL NOTICE: {{employee.name}} – {{course.name}} – disciplinary action may follow", "de-DE": "LETZTE MITTEILUNG: {{employee.name}} – {{course.name}} – disziplinarische Maßnahmen möglich", "fr-FR": "AVIS FINAL : {{employee.name}} – {{course.name}} – mesures disciplinaires possibles", "ja-JP": "最終通知：{{employee.name}}さん – {{course.name}} – 懲戒措置の可能性", "pt-BR": "AVISO FINAL: {{employee.name}} – {{course.name}} – possíveis medidas disciplinares" },
};

const DETAILS = "Course: {{course.name}} ({{course.code}})\nAssigned: {{item.assignedDate}}\nDue: {{item.dueDate}}\nProgress: {{item.progress}}%";

export function defaultBody(kind: TemplateKind, locale: string): TemplateBody {
  const english = locale.startsWith("en");
  const base = {
    channel: "EMAIL" as const,
    translation: english ? ("N/A" as const) : ("PENDING" as const),
    placeholders: ["employee.name", "employee.firstName", "course.name", "course.code", "item.dueDate", "item.assignedDate", "item.progress"],
  };
  const subject = SUBJECTS[kind][locale] ?? SUBJECTS[kind]["en-US"]!;
  switch (kind) {
    case "LAUNCH":
      return { ...base, subject, tone: "FRIENDLY", recipients: { to: "EMPLOYEE", cc: [] }, blocks: [
        { id: "b1", type: "heading", text: "A new compliance requirement has been assigned to you" },
        { id: "b2", type: "paragraph", text: "Hello {{employee.firstName}}, you have been assigned {{course.name}}. Please complete it by {{item.dueDate}}." },
        { id: "b3", type: "details", text: DETAILS },
        { id: "b4", type: "button", text: "Start now" },
        { id: "b5", type: "footer", text: "Questions? Contact your Compliance team." }] };
    case "REMINDER":
      return { ...base, subject, tone: "FORMAL", recipients: { to: "EMPLOYEE", cc: [] }, blocks: [
        { id: "b1", type: "heading", text: "Your compliance requirement is due soon" },
        { id: "b2", type: "paragraph", text: "{{employee.firstName}}, {{course.name}} is still open and is due on {{item.dueDate}}." },
        { id: "b3", type: "details", text: DETAILS },
        { id: "b4", type: "button", text: "Continue" },
        { id: "b5", type: "footer", text: "Failure to complete on time is escalated to your leadership." }] };
    case "COMPLETION":
      return { ...base, subject, tone: "FRIENDLY", recipients: { to: "EMPLOYEE", cc: [] }, blocks: [
        { id: "b1", type: "heading", text: "Thank you for completing your requirement" },
        { id: "b2", type: "paragraph", text: "{{employee.firstName}}, we have recorded your completion of {{course.name}}." },
        { id: "b3", type: "footer", text: "No further action is needed." }] };
    case "ESCALATION_1":
      return { ...base, subject, tone: "FORMAL", recipients: { to: "MANAGER", cc: [] }, blocks: [
        { id: "b1", type: "heading", text: "A member of your team is overdue" },
        { id: "b2", type: "paragraph", text: "{{employee.name}} has not completed {{course.name}}, which was due on {{item.dueDate}}. Please follow up this week." },
        { id: "b3", type: "details", text: DETAILS },
        { id: "b4", type: "footer", text: "This is a reminder to the immediate manager." }] };
    case "ESCALATION_2":
      return { ...base, subject, tone: "STRICT", recipients: { to: "CAREER_MANAGER", cc: ["MANAGER"] }, blocks: [
        { id: "b1", type: "heading", text: "Continued non-compliance" },
        { id: "b2", type: "paragraph", text: "Despite an earlier notice to their manager, {{employee.name}} has still not completed {{course.name}} (due {{item.dueDate}}). As career manager you are asked to resolve this now." },
        { id: "b3", type: "details", text: DETAILS },
        { id: "b4", type: "footer", text: "A further failure will be escalated to the Service Line Leader." }] };
    case "ESCALATION_3":
      return { ...base, subject, tone: "FINAL_WARNING", recipients: { to: "SERVICE_LINE_LEADER", cc: ["CAREER_MANAGER", "MANAGER"] }, blocks: [
        { id: "b1", type: "heading", text: "Final notice of non-compliance" },
        { id: "b2", type: "paragraph", text: "{{employee.name}} has not completed {{course.name}} (due {{item.dueDate}}) after two prior escalations. This may result in disciplinary action, up to and including termination of employment." },
        { id: "b3", type: "details", text: DETAILS },
        { id: "b4", type: "footer", text: "Compliance requires confirmation of the action taken within 5 business days." }] };
  }
}

export const templateId = (kind: string, locale: string) => `TPL-${kind}-${locale}`;

export function render(text: string, ctx: Record<string, string | number>): string {
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => String(ctx[k] ?? `{{${k}}}`));
}

/** Choose the best published template for an employee locale: exact, then same language (en-* prefers en-GB outside the Americas), then en-US. */
export function chooseTemplate<T>(avail: Map<string, T>, kind: string, locale: string): T | undefined {
  const get = (l: string) => avail.get(`${kind}|${l}`);
  const exact = get(locale);
  if (exact) return exact;
  const lang = locale.split("-")[0]!;
  const sameLang = [...avail.keys()].find((k) => k.startsWith(`${kind}|${lang}-`));
  if (lang === "en") {
    const preferGb = ["en-AU", "en-ZA", "en-IN", "en-SG", "en-AE"].includes(locale);
    return get(preferGb ? "en-GB" : "en-US") ?? get("en-US") ?? get("en-GB");
  }
  return (sameLang ? avail.get(sameLang) : undefined) ?? get("en-US");
}
