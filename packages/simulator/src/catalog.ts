import { GEOS, SERVICE_LINES } from "./org.js";
import type { PopRules } from "./population.js";
import { Rng } from "./rng.js";

export type CourseKind = "ANNUAL" | "NEED_BASED" | "NEW_HIRE" | "YEARLY_COMMITMENT";

export interface CourseDef {
  code: string;
  name: string;
  category: string;
  kind: CourseKind;
  rules: PopRules;
  durationMin: number;
  steps: number;
  warnDays: number;
  ownerId: string;
  description: string;
  /** Offsets from the first simulated day. */
  launchOffset: number;
  dueOffset: number | null; // null for rolling (new hire) courses
  rollingDays?: number;
}

export const ADMINS = [
  { id: "ADM-001", name: "Priya Raman", region: "Americas" },
  { id: "ADM-002", name: "Marcus Webb", region: "Americas" },
  { id: "ADM-003", name: "Elena Fischer", region: "EMEA" },
  { id: "ADM-004", name: "Tom Okafor", region: "EMEA" },
  { id: "ADM-005", name: "Hiroshi Tanabe", region: "APAC" },
  { id: "ADM-006", name: "Anjali Kulkarni", region: "APAC" },
  { id: "ADM-007", name: "Grace Lindqvist", region: "Americas" },
  { id: "ADM-008", name: "Samir Haddad", region: "EMEA" },
] as const;

const REGIONS = ["Americas", "EMEA", "APAC"] as const;
const SL = Object.fromEntries(SERVICE_LINES.map((s) => [s.prefix, s.v])) as Record<string, string>;
const PROFESSIONAL_SL = [SL.Audit!, SL.Consulting!, SL.Tax!, SL.Advisory!, SL.Technology!];
const COUNTRY_NAME: Record<string, string> = { US: "United States", IN: "India", GB: "United Kingdom", CA: "Canada", DE: "Germany", FR: "France", NL: "Netherlands", AE: "UAE", ZA: "South Africa", AU: "Australia", SG: "Singapore", JP: "Japan", BR: "Brazil", MX: "Mexico" };

interface Draft { slug: string; name: string; category: string; kind: CourseKind; rules: PopRules; minutes: number; desc: string; rollingDays?: number }

export function buildCatalog(seed: number, total = 350): CourseDef[] {
  const rng = new Rng(seed);
  const d: Draft[] = [];
  const add = (x: Draft) => d.push(x);
  const perRegion = (slug: string, name: string, category: string, kind: CourseKind, base: PopRules, minutes: number, desc: string, rollingDays?: number) => {
    for (const r of REGIONS) add({ slug: `${slug}-${r.slice(0, 2).toUpperCase()}`, name: `${name} – ${r}`, category, kind, rules: { ...base, regions: [r] }, minutes, desc, rollingDays });
  };
  const perCountry = (slug: string, name: string, category: string, kind: CourseKind, base: PopRules, minutes: number, desc: string, countries = GEOS.map((g) => g.code)) => {
    for (const c of countries) add({ slug: `${slug}-${c}`, name: `${name} – ${COUNTRY_NAME[c]}`, category, kind, rules: { ...base, countries: [c] }, minutes, desc });
  };

  // ---- firm-wide annual mandatory (regional variants) -------------------------------------
  const globalAnnual: [string, string, string, number, string][] = [
    ["COC", "Code of Conduct & Professional Ethics", "Ethics", 45, "Annual certification of the firm's code of conduct."],
    ["ISA", "Information Security Awareness", "Security", 35, "Phishing, device hygiene, handling client data."],
    ["ABC", "Anti-Bribery & Corruption", "Anti-Corruption", 40, "Gifts, hospitality, facilitation payments, reporting."],
    ["PRV", "Data Privacy Fundamentals", "Privacy", 30, "Personal data principles and incident reporting."],
    ["AIU", "Responsible Use of AI", "Technology Risk", 25, "Approved tools, client data in AI systems, review duties."],
    ["CCI", "Client Confidentiality & Information Barriers", "Confidentiality", 30, "Need-to-know, ethical walls, inadvertent disclosure."],
    ["RRL", "Records Retention & Legal Hold", "Records", 20, "Retention schedule and preservation obligations."],
    ["SPK", "Speak Up & Non-Retaliation", "Ethics", 20, "Raising concerns and protections for reporters."],
    ["BCP", "Business Continuity & Crisis Response", "Resilience", 20, "Your role in a disruption."],
    ["SEC", "Sanctions & Export Controls", "Trade Compliance", 30, "Screening, restricted parties, technology transfer."],
    ["INS", "Insider Trading & Securities Policy", "Securities", 30, "Material non-public information and trading windows."],
    ["SOC", "Social Media & Public Communications", "Communications", 15, "Representing the firm online."],
    ["HSE", "Workplace Health & Safety", "Health & Safety", 25, "Safe work practices on site and remote."],
  ];
  for (const [slug, name, cat, min, desc] of globalAnnual) perRegion(slug, name, cat, "ANNUAL", {}, min, desc);

  // ---- independence & attestations ---------------------------------------------------------
  perCountry("IND", "Annual Independence Confirmation", "Independence", "YEARLY_COMMITMENT", { serviceLines: [...PROFESSIONAL_SL] }, 25, "Confirm independence from audit and attest clients; list financial interests.");
  perRegion("PIA", "Partner & MD Independence Attestation", "Independence", "YEARLY_COMMITMENT", { minLevel: 5 }, 30, "Leadership independence attestation incl. family interests.");
  perRegion("PFI", "Personal Financial Interests Attestation", "Independence", "YEARLY_COMMITMENT", { serviceLines: [...PROFESSIONAL_SL] }, 20, "Securities, funds and accounts reporting.");
  perRegion("OBA", "Outside Business Activities Disclosure", "Conflicts", "YEARLY_COMMITMENT", {}, 15, "Disclose board seats, side businesses and external roles.");
  perCountry("ACC", "Annual Compliance Certification", "Ethics", "YEARLY_COMMITMENT", {}, 20, "Year-end certification of policy compliance.");

  // ---- country specific legal ---------------------------------------------------------------
  const privacy: Record<string, string> = { US: "US State Privacy (CCPA/CPRA)", GB: "UK GDPR & Data Protection Act", CA: "Canada PIPEDA", DE: "GDPR Essentials", FR: "GDPR Essentials", NL: "GDPR Essentials", IN: "India DPDP Act", BR: "Brazil LGPD", MX: "Mexico LFPDPPP", SG: "Singapore PDPA", JP: "Japan APPI", AU: "Australia Privacy Act", AE: "UAE PDPL", ZA: "South Africa POPIA" };
  for (const [c, n] of Object.entries(privacy)) add({ slug: `PRL-${c}`, name: `${n} – ${COUNTRY_NAME[c]}`, category: "Privacy", kind: "ANNUAL", rules: { countries: [c] }, minutes: 30, desc: "Local data protection law obligations." });
  perCountry("HAR", "Preventing Harassment & Discrimination", "Workplace Conduct", "ANNUAL", {}, 50, "Local law requirements for respectful workplaces.");
  perCountry("SUP", "Harassment Prevention for People Leaders", "Workplace Conduct", "ANNUAL", { minLevel: 3 }, 60, "Supervisor duties, investigations, non-retaliation.", ["US", "CA", "GB", "AU", "IN", "DE"]);
  const anti: Record<string, string> = { US: "FCPA", GB: "UK Bribery Act", IN: "Prevention of Corruption Act", FR: "Sapin II", BR: "Clean Company Act", DE: "German Anti-Corruption Rules", AU: "Australian Anti-Bribery", SG: "Singapore PCA" };
  for (const [c, n] of Object.entries(anti)) add({ slug: `ACL-${c}`, name: `${n} Compliance`, category: "Anti-Corruption", kind: "ANNUAL", rules: { countries: [c], serviceLines: [...PROFESSIONAL_SL] }, minutes: 35, desc: "Local anti-corruption law." });
  add({ slug: "MSL-GB", name: "Modern Slavery Awareness – United Kingdom", category: "Ethics", kind: "ANNUAL", rules: { countries: ["GB"] }, minutes: 20, desc: "Supply chain due diligence." });
  add({ slug: "MSL-AU", name: "Modern Slavery Awareness – Australia", category: "Ethics", kind: "ANNUAL", rules: { countries: ["AU"] }, minutes: 20, desc: "Supply chain due diligence." });

  // ---- service-line specific ----------------------------------------------------------------
  perRegion("AQM", "Audit Quality & Methodology Update", "Audit Quality", "ANNUAL", { serviceLines: [SL.Audit!] }, 60, "Methodology and inspection findings.");
  perRegion("PSK", "Professional Skepticism", "Audit Quality", "ANNUAL", { serviceLines: [SL.Audit!], maxLevel: 4 }, 40, "Challenging management assertions.");
  perRegion("EQR", "Engagement Quality Review Refresher", "Audit Quality", "ANNUAL", { serviceLines: [SL.Audit!], minLevel: 3 }, 45, "Reviewer responsibilities.");
  add({ slug: "PCA-US", name: "PCAOB Independence Rules – United States", category: "Independence", kind: "ANNUAL", rules: { countries: ["US"], serviceLines: [SL.Audit!] }, minutes: 40, desc: "Rule 3520 series." });
  add({ slug: "C230-US", name: "Circular 230 Practice Standards – United States", category: "Tax Regulation", kind: "ANNUAL", rules: { countries: ["US"], serviceLines: [SL.Tax!] }, minutes: 40, desc: "Treasury practice before the IRS." });
  add({ slug: "S7216-US", name: "Tax Return Information Confidentiality (§7216)", category: "Tax Regulation", kind: "ANNUAL", rules: { countries: ["US"], serviceLines: [SL.Tax!] }, minutes: 25, desc: "Disclosure and use of tax return information." });
  perRegion("TPD", "Transfer Pricing Documentation & BEPS Update", "Tax Regulation", "ANNUAL", { serviceLines: [SL.Tax!] }, 45, "Global documentation standards.");
  perRegion("RCU", "Regulatory Change Update – Financial Services", "Regulatory", "ANNUAL", { serviceLines: [SL.Advisory!] }, 45, "New rules affecting financial-services clients.");
  perRegion("AML", "AML / KYC for Advisors", "Financial Crime", "ANNUAL", { serviceLines: [SL.Advisory!, SL.Consulting!] }, 40, "Know-your-customer and suspicious activity.");
  add({ slug: "FEH-GL", name: "Forensic Evidence Handling", category: "Forensics", kind: "ANNUAL", rules: { serviceLines: [SL.Advisory!] }, minutes: 30, desc: "Chain of custody." });
  perRegion("ERM", "Engagement Risk Management & Contracting", "Engagement Risk", "ANNUAL", { serviceLines: [SL.Consulting!], minLevel: 2 }, 40, "Scoping, liability and acceptance.");
  perRegion("CDH", "Client Data Handling in Consulting", "Privacy", "ANNUAL", { serviceLines: [SL.Consulting!] }, 30, "Environments, transfers, deletion.");
  perRegion("TPR", "Subcontractor & Third-Party Risk", "Third Party", "ANNUAL", { serviceLines: [SL.Consulting!, SL.Technology!], minLevel: 3 }, 30, "Onboarding and monitoring third parties.");
  perRegion("SSD", "Secure Software Development", "Technology Risk", "ANNUAL", { serviceLines: [SL.Technology!] }, 45, "SDLC controls and vulnerability handling.");
  perRegion("CSR", "Cloud Security Responsibilities", "Technology Risk", "ANNUAL", { serviceLines: [SL.Technology!] }, 35, "Shared responsibility and configuration.");
  perRegion("PAM", "Privileged Access & Change Control", "Technology Risk", "ANNUAL", { serviceLines: [SL.Technology!, SL.Operations!] }, 25, "Elevated access hygiene.");
  perRegion("PVE", "Procurement & Vendor Ethics", "Third Party", "ANNUAL", { serviceLines: [SL.Operations!] }, 25, "Fair sourcing and conflicts.");
  perRegion("EXP", "Expense & Corporate Card Policy", "Finance", "ANNUAL", { minLevel: 1 }, 15, "Allowable expenses and substantiation.");
  perRegion("FCR", "Financial Controls Refresher", "Finance", "ANNUAL", { serviceLines: [SL.Operations!], minLevel: 2 }, 35, "Segregation of duties and approvals.");

  // ---- leadership ---------------------------------------------------------------------------
  perRegion("MEL", "Managerial Responsibilities & Ethical Leadership", "Leadership", "ANNUAL", { minLevel: 3 }, 50, "People-leader duties.");
  perRegion("PRF", "Fair Performance Reviews", "Leadership", "ANNUAL", { minLevel: 3 }, 30, "Bias and documentation.");
  perRegion("PER", "Partner Ethics & Risk Leadership", "Leadership", "ANNUAL", { minLevel: 6 }, 45, "Tone at the top.");
  perRegion("INV", "Investigations & Escalations for People Leaders", "Leadership", "ANNUAL", { minLevel: 3 }, 35, "Handling reports.");

  // ---- credentials (yearly commitments) -----------------------------------------------------
  for (const [i, sl] of [SL.Audit!, SL.Tax!, SL.Advisory!].entries())
    add({ slug: `CPA-${i}`, name: `CPA License Renewal & CPE Attestation – ${sl}`, category: "Professional Credentials", kind: "YEARLY_COMMITMENT", rules: { countries: ["US"], serviceLines: [sl], cpaOnly: true }, minutes: 20, desc: "Report CPE hours and renewal status." });
  add({ slug: "CPE-US", name: "CPE Minimum Hours Reporting – United States", category: "Professional Credentials", kind: "YEARLY_COMMITMENT", rules: { countries: ["US"], cpaOnly: true }, minutes: 15, desc: "120-hour rolling requirement." });
  perRegion("CRD", "Professional Credentials Verification (CA/ACCA/CFA)", "Professional Credentials", "YEARLY_COMMITMENT", { serviceLines: [SL.Audit!, SL.Tax!, SL.Advisory!], minLevel: 1 }, 15, "Confirm professional memberships.");

  // ---- new hire (rolling, due 30 days after hire) ------------------------------------------
  perRegion("NHE", "New Hire Ethics Orientation", "Ethics", "NEW_HIRE", {}, 60, "Foundations of professional conduct.", 30);
  perRegion("NHI", "New Hire Independence Onboarding", "Independence", "NEW_HIRE", { serviceLines: [...PROFESSIONAL_SL] }, 45, "Independence basics and initial confirmation.", 30);
  perRegion("NHS", "New Hire Information Security Onboarding", "Security", "NEW_HIRE", {}, 40, "Laptop, identity, data handling.", 30);
  perRegion("NHC", "Code of Conduct Acknowledgment (New Hire)", "Ethics", "NEW_HIRE", {}, 20, "Acknowledge the code on joining.", 30);
  perRegion("NHP", "New Hire Data Privacy Onboarding", "Privacy", "NEW_HIRE", {}, 30, "Privacy principles for new joiners.", 30);
  perRegion("NHH", "New Hire Anti-Harassment", "Workplace Conduct", "NEW_HIRE", {}, 45, "Respectful workplace.", 30);
  perRegion("NHX", "Experienced Hire Conflicts Check", "Conflicts", "NEW_HIRE", { minLevel: 3 }, 25, "Prior-employer and client conflicts.", 45);

  // ---- need-based (specialised, small) ----------------------------------------------------
  const topics: [string, string, string, PopRules, number][] = [
    ["FAR", "Federal Acquisition Regulation Basics", "Government", { countries: ["US"], serviceLines: [SL.Consulting!] }, 60],
    ["SEC-X", "Regulatory Exam Readiness (SEC)", "Regulatory", { countries: ["US"], serviceLines: [SL.Audit!, SL.Advisory!], minLevel: 3 }, 45],
    ["IRT", "Incident Response Tabletop – Data Breach", "Security", { serviceLines: [SL.Technology!], minLevel: 2 }, 90],
    ["HIP", "Healthcare PHI Handling (HIPAA)", "Privacy", { countries: ["US"], serviceLines: [SL.Consulting!, SL.Advisory!] }, 40],
    ["ITR", "ITAR / EAR Awareness", "Trade Compliance", { countries: ["US"], serviceLines: [SL.Consulting!, SL.Technology!] }, 30],
    ["CMP", "Competition & Anti-Trust Law", "Legal", { regions: ["EMEA"], minLevel: 3 }, 45],
    ["WBI", "Whistleblower Investigations Training", "Ethics", { minLevel: 4 }, 60],
    ["CRC", "Crisis Communications", "Communications", { minLevel: 5 }, 30],
    ["CTR", "Client Trading Restrictions", "Securities", { serviceLines: [SL.Advisory!, SL.Audit!], minLevel: 2 }, 30],
    ["GCA", "Government Contract Cost Accounting", "Government", { countries: ["US"], serviceLines: [SL.Advisory!] }, 50],
    ["XBD", "Cross-Border Data Transfers", "Privacy", { regions: ["EMEA"], serviceLines: [SL.Consulting!, SL.Technology!] }, 35],
    ["RNS", "Ransomware Response", "Security", { serviceLines: [SL.Technology!, SL.Operations!] }, 40],
    ["FCT", "Financial Crime Typologies", "Financial Crime", { serviceLines: [SL.Advisory!], minLevel: 1 }, 45],
    ["CSD", "Sustainability Reporting (CSRD) Compliance", "Regulatory", { regions: ["EMEA"], serviceLines: [SL.Audit!, SL.Advisory!] }, 50],
    ["GAI", "Generative AI Client Delivery Controls", "Technology Risk", { serviceLines: [SL.Consulting!, SL.Technology!], minLevel: 1 }, 35],
    ["LKS", "Lessons Learned: Quality Findings", "Audit Quality", { serviceLines: [SL.Audit!], minLevel: 2 }, 30],
    ["PDI", "Public-Sector Independence", "Independence", { serviceLines: [SL.Audit!, SL.Consulting!], minLevel: 3 }, 35],
    ["VND", "Vendor Risk Assessment Deep Dive", "Third Party", { serviceLines: [SL.Operations!, SL.Technology!], minLevel: 2 }, 40],
  ];
  let ti = 0;
  while (d.length < total) {
    const [slug, name, cat, rules, min] = topics[ti % topics.length]!;
    const round = Math.floor(ti / topics.length);
    const scope = round === 0 ? null : GEOS[(ti + round) % GEOS.length]!.code;
    add({ slug: scope ? `${slug}-${scope}` : slug, name: scope ? `${name} – ${COUNTRY_NAME[scope]}` : name, category: cat, kind: "NEED_BASED", rules: scope ? { ...rules, countries: [scope], regions: undefined } : rules, minutes: min, desc: "Targeted training for specific engagements or regulatory events." });
    ti++;
  }
  d.length = Math.min(d.length, total);

  // ---- dates, owners ------------------------------------------------------------------------
  const seen = new Set<string>();
  const out: CourseDef[] = d.map((x) => {
    let code = x.slug;
    if (seen.has(code)) code += "-" + seen.size;
    seen.add(code);
    let launchOffset: number, dueOffset: number | null;
    if (x.kind === "NEW_HIRE") { launchOffset = -365; dueOffset = null; }
    else if (x.kind === "NEED_BASED") {
      launchOffset = -rng.int(2, 60);
      dueOffset = launchOffset + rng.int(21, 75);
      if (dueOffset < -12 && !rng.chance(0.2)) dueOffset = rng.int(3, 45);
    }
    else {
      const u = rng.next();
      dueOffset = u < 0.12 ? -rng.int(1, 25) : u < 0.24 ? rng.int(0, 14) : u < 0.5 ? rng.int(15, 60) : rng.int(61, 320);
      launchOffset = Math.min(dueOffset - rng.int(45, 120), -rng.int(2, 60));
    }
    const region = x.rules.regions?.[0] ?? (x.rules.countries?.[0] ? GEOS.find((g) => g.code === x.rules.countries![0])!.region : undefined);
    const pool = ADMINS.filter((a) => !region || a.region === region);
    const owner = pool[rng.int(0, pool.length - 1)]!;
    const steps = Math.max(1, Math.min(5, Math.round(x.minutes / 20)));
    const window = dueOffset === null ? 30 : dueOffset - launchOffset;
    return {
      code: `${yearTag(x.kind)}-${code}`, name: x.name, category: x.category, kind: x.kind, rules: x.rules,
      durationMin: x.minutes, steps, warnDays: window < 30 ? 7 : 14, ownerId: owner.id, description: x.desc,
      launchOffset, dueOffset, rollingDays: x.rollingDays,
    };
  });

  // Guarantee every escalation boundary and the warning boundary is hit on day one, whatever the random draw gave.
  const pickable = out.filter((c) => c.kind === "ANNUAL" || c.kind === "YEARLY_COMMITMENT");
  const forced = [-3, -10, -17, 14, -3, -10, -17, 14, 7, 0];
  forced.forEach((off, i) => {
    const c = pickable[(i * 7 + 3) % pickable.length]!;
    const len = (c.dueOffset ?? 60) - c.launchOffset;
    c.dueOffset = off;
    c.launchOffset = off - Math.max(45, Math.min(len, 120));
    c.warnDays = 14;
  });
  return out;
}

const yearTag = (k: CourseKind) => ({ ANNUAL: "AN", NEED_BASED: "NB", NEW_HIRE: "NH", YEARLY_COMMITMENT: "YC" })[k];
