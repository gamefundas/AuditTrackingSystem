import { Rng } from "./rng.js";

/** Synthetic professional-services firm. All people, ids, service lines and domains are invented. */
export const SERVICE_LINES = [
  { v: "Assurance Services", w: 21, prefix: "Audit" },
  { v: "Management Consulting", w: 31, prefix: "Consulting" },
  { v: "Tax Services", w: 14, prefix: "Tax" },
  { v: "Advisory Services", w: 15, prefix: "Advisory" },
  { v: "Technology Services", w: 10, prefix: "Technology" },
  { v: "Internal Operations", w: 9, prefix: "Operations" },
] as const;
export type ServiceLine = (typeof SERVICE_LINES)[number]["v"];

export interface Geo { code: string; region: "Americas" | "EMEA" | "APAC"; utcMin: number; locale: string; w: number; cultures: { v: string; w: number }[] }
export const GEOS: Geo[] = [
  { code: "US", region: "Americas", utcMin: -300, locale: "en-US", w: 36, cultures: [{ v: "anglo", w: 46 }, { v: "hispanic", w: 18 }, { v: "indian", w: 14 }, { v: "east_asian", w: 14 }, { v: "african", w: 8 }] },
  { code: "IN", region: "APAC", utcMin: 330, locale: "en-IN", w: 22, cultures: [{ v: "indian", w: 100 }] },
  { code: "GB", region: "EMEA", utcMin: 0, locale: "en-GB", w: 6.5, cultures: [{ v: "anglo", w: 70 }, { v: "indian", w: 15 }, { v: "african", w: 15 }] },
  { code: "CA", region: "Americas", utcMin: -300, locale: "en-CA", w: 4.5, cultures: [{ v: "anglo", w: 60 }, { v: "east_asian", w: 20 }, { v: "indian", w: 20 }] },
  { code: "DE", region: "EMEA", utcMin: 60, locale: "de-DE", w: 4, cultures: [{ v: "german", w: 100 }] },
  { code: "FR", region: "EMEA", utcMin: 60, locale: "fr-FR", w: 3, cultures: [{ v: "french", w: 100 }] },
  { code: "NL", region: "EMEA", utcMin: 60, locale: "nl-NL", w: 1.5, cultures: [{ v: "dutch", w: 100 }] },
  { code: "AE", region: "EMEA", utcMin: 240, locale: "en-AE", w: 1.5, cultures: [{ v: "arabic", w: 100 }] },
  { code: "ZA", region: "EMEA", utcMin: 120, locale: "en-ZA", w: 1.2, cultures: [{ v: "african", w: 70 }, { v: "anglo", w: 30 }] },
  { code: "AU", region: "APAC", utcMin: 600, locale: "en-AU", w: 3, cultures: [{ v: "anglo", w: 70 }, { v: "east_asian", w: 30 }] },
  { code: "SG", region: "APAC", utcMin: 480, locale: "en-SG", w: 2, cultures: [{ v: "east_asian", w: 70 }, { v: "indian", w: 30 }] },
  { code: "JP", region: "APAC", utcMin: 540, locale: "ja-JP", w: 3.5, cultures: [{ v: "japanese", w: 100 }] },
  { code: "BR", region: "Americas", utcMin: -180, locale: "pt-BR", w: 2.5, cultures: [{ v: "brazilian", w: 100 }] },
  { code: "MX", region: "Americas", utcMin: -360, locale: "es-MX", w: 1.5, cultures: [{ v: "hispanic", w: 100 }] },
];
export const geoByCode = new Map(GEOS.map((g) => [g.code, g]));

export const LEVELS = [
  { n: 0, name: "Analyst", w: 26 },
  { n: 1, name: "Consultant", w: 24 },
  { n: 2, name: "Senior Consultant", w: 14 },
  { n: 3, name: "Manager", w: 16 },
  { n: 4, name: "Senior Manager", w: 9 },
  { n: 5, name: "Managing Director", w: 6 },
  { n: 6, name: "Partner", w: 5 },
] as const;
export const levelBand = (n: number) => (n <= 2 ? "PROFESSIONAL" : n <= 4 ? "MANAGERIAL" : "LEADERSHIP");

const NAMES: Record<string, { f: string[]; l: string[] }> = {
  anglo: { f: ["James", "Emily", "Michael", "Sarah", "David", "Jessica", "Daniel", "Laura", "Matthew", "Rachel", "Andrew", "Hannah", "Thomas", "Olivia", "Ryan", "Megan"], l: ["Walker", "Hughes", "Carter", "Bennett", "Foster", "Murphy", "Reynolds", "Cooper", "Hayes", "Brooks", "Sullivan", "Palmer", "Gibson", "Marshall", "Ellis", "Dawson"] },
  hispanic: { f: ["Carlos", "Maria", "Luis", "Ana", "Jorge", "Sofia", "Diego", "Lucia", "Miguel", "Elena", "Javier", "Carmen", "Pablo", "Isabel", "Andres", "Valeria"], l: ["Garcia", "Hernandez", "Lopez", "Martinez", "Rivera", "Torres", "Ramirez", "Flores", "Morales", "Ortiz", "Castillo", "Vargas", "Mendoza", "Silva", "Herrera", "Navarro"] },
  indian: { f: ["Aarav", "Priya", "Rohan", "Ananya", "Vikram", "Neha", "Arjun", "Kavya", "Siddharth", "Meera", "Rahul", "Divya", "Karthik", "Pooja", "Nikhil", "Shreya"], l: ["Sharma", "Iyer", "Patel", "Reddy", "Nair", "Gupta", "Menon", "Kulkarni", "Banerjee", "Chopra", "Desai", "Rao", "Joshi", "Mehta", "Bhatt", "Pillai"] },
  east_asian: { f: ["Wei", "Mei", "Jun", "Li", "Hao", "Ling", "Kevin", "Grace", "Jason", "Amy", "Eric", "Cindy", "Daniel", "Angela", "Brian", "Vivian"], l: ["Chen", "Wang", "Lin", "Zhang", "Huang", "Liu", "Wu", "Tan", "Lim", "Ng", "Yang", "Kim", "Park", "Choi", "Zhou", "Xu"] },
  african: { f: ["Amara", "Kwame", "Zainab", "Chidi", "Thandiwe", "Tendai", "Ngozi", "Kofi", "Naledi", "Sipho", "Adaeze", "Femi", "Lerato", "Tariq", "Aisha", "Emeka"], l: ["Okafor", "Mensah", "Nkosi", "Adeyemi", "Dlamini", "Osei", "Abara", "Mokoena", "Balogun", "Khumalo", "Boateng", "Eze", "Ndlovu", "Tshabalala", "Obi", "Mwangi"] },
  german: { f: ["Lukas", "Anna", "Felix", "Lena", "Jonas", "Marie", "Maximilian", "Sophie", "Paul", "Laura", "Tobias", "Julia", "Stefan", "Katrin", "Jan", "Nina"], l: ["Müller", "Schneider", "Fischer", "Weber", "Becker", "Hoffmann", "Schäfer", "Koch", "Richter", "Klein", "Wolf", "Neumann", "Schwarz", "Braun", "Krüger", "Lange"] },
  french: { f: ["Louis", "Camille", "Hugo", "Léa", "Théo", "Chloé", "Antoine", "Manon", "Julien", "Inès", "Nicolas", "Claire", "Mathieu", "Élodie", "Pierre", "Margaux"], l: ["Martin", "Bernard", "Dubois", "Moreau", "Laurent", "Lefebvre", "Roux", "Fournier", "Girard", "Bonnet", "Mercier", "Lambert", "Faure", "Rousseau", "Blanc", "Garnier"] },
  dutch: { f: ["Daan", "Emma", "Sem", "Julia", "Bram", "Sanne", "Lars", "Fleur", "Thijs", "Lotte", "Joris", "Eva", "Ruben", "Iris", "Maarten", "Femke"], l: ["de Vries", "van Dijk", "Bakker", "Janssen", "Visser", "Smit", "Meijer", "de Boer", "Mulder", "Bos", "Vos", "Peters", "Hendriks", "Dekker", "Brouwer", "de Groot"] },
  arabic: { f: ["Omar", "Layla", "Yusuf", "Mariam", "Khalid", "Noor", "Hassan", "Salma", "Faisal", "Huda", "Tariq", "Rania", "Ahmed", "Dina", "Samir", "Yasmin"], l: ["Al-Farsi", "Haddad", "Nasser", "Khoury", "Mansour", "Saleh", "Aziz", "Rahman", "Karam", "Darwish", "Hamdan", "Suleiman", "Bashir", "Zayed", "Abboud", "Jaber"] },
  japanese: { f: ["Haruto", "Yui", "Ren", "Sakura", "Sota", "Aoi", "Kaito", "Hina", "Yuto", "Mio", "Daiki", "Rina", "Takumi", "Nanami", "Kenji", "Emi"], l: ["Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Yamamoto", "Nakamura", "Kobayashi", "Kato", "Yoshida", "Yamada", "Sasaki", "Matsumoto", "Inoue", "Kimura"] },
  brazilian: { f: ["Gabriel", "Beatriz", "Rafael", "Larissa", "Thiago", "Camila", "Bruno", "Fernanda", "Lucas", "Juliana", "Pedro", "Mariana", "Felipe", "Carolina", "Gustavo", "Amanda"], l: ["Silva", "Santos", "Oliveira", "Souza", "Pereira", "Costa", "Rodrigues", "Almeida", "Nascimento", "Lima", "Araújo", "Fernandes", "Carvalho", "Gomes", "Ribeiro", "Martins"] },
};

export interface Employee {
  id: number; firstName: string; lastName: string; email: string;
  serviceLine: ServiceLine; country: string; region: string; locale: string; utcMin: number;
  level: number; title: string; hireDate: string;
  managerId: number | null; careerManagerId: number | null; sllId: number | null; isCpa: boolean;
}

export const empCode = (id: number) => "E" + String(id).padStart(6, "0");
export const empName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`;

export function titleFor(sl: ServiceLine, level: number): string {
  const prefix = SERVICE_LINES.find((s) => s.v === sl)!.prefix;
  const lv = LEVELS[level]!.name;
  return level === 6 && sl === "Internal Operations" ? "Operations Executive Director" : `${prefix} ${lv}`;
}

const addDaysIso = (base: string, n: number) => {
  const d = new Date(base + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export function makePerson(rng: Rng, geo: Geo): { firstName: string; lastName: string } {
  const c = NAMES[rng.weighted(geo.cultures)]!;
  return { firstName: rng.pick(c.f), lastName: rng.pick(c.l) };
}

export function generateEmployees(n: number, seed: number, asOf: string): Employee[] {
  const rng = new Rng(seed);
  const emps: Employee[] = [];
  for (let i = 1; i <= n; i++) {
    const sl = rng.weighted(SERVICE_LINES.map((s) => ({ v: s.v, w: s.w })));
    const geo = rng.weighted(GEOS.map((g) => ({ v: g, w: g.w })));
    const level = rng.weighted(LEVELS.map((l) => ({ v: l.n, w: l.w })));
    const p = makePerson(rng, geo);
    // tenure grows with level; ~3% of the firm joined in the last 90 days
    const newHire = level <= 2 && rng.chance(0.04);
    const tenureDays = newHire ? rng.int(1, 89) : Math.floor(rng.exp(300 + level * 500)) + 90;
    const isCpa = geo.code === "US" && level >= 1 && ["Assurance Services", "Tax Services", "Advisory Services"].includes(sl) && rng.chance(0.45);
    emps.push({
      id: i, firstName: p.firstName, lastName: p.lastName,
      email: `${p.firstName}.${p.lastName}.${i}@firm.example`.toLowerCase().replace(/[^a-z0-9.@-]/g, ""),
      serviceLine: sl, country: geo.code, region: geo.region, locale: geo.locale, utcMin: geo.utcMin,
      level, title: titleFor(sl, level), hireDate: addDaysIso(asOf, -Math.min(tenureDays, 9000)),
      managerId: null, careerManagerId: null, sllId: null, isCpa,
    });
  }
  assignHierarchy(emps, rng);
  return emps;
}

/** Immediate manager, career manager (counselor) and service-line leader, preferring people in the same service line + country. */
function assignHierarchy(emps: Employee[], rng: Rng): void {
  const cell = new Map<string, number[][]>(); // key -> [level] -> indices
  const line = new Map<string, number[][]>();
  const add = (m: Map<string, number[][]>, k: string, e: Employee, i: number) => {
    let a = m.get(k);
    if (!a) { a = Array.from({ length: 7 }, () => []); m.set(k, a); }
    a[e.level]!.push(i);
  };
  emps.forEach((e, i) => { add(cell, `${e.serviceLine}|${e.country}`, e, i); add(line, e.serviceLine, e, i); });

  const above = (pools: number[][], minLevel: number): number[] => {
    for (let l = minLevel; l <= 6; l++) if (pools[l]!.length) return pools[l]!;
    return [];
  };
  const leaderOf = new Map<string, number>();
  const lineLeader = new Map<string, number>();
  for (const [sl, pools] of line) { const top = pools[6]!.length ? pools[6]! : above(pools, 0).slice(-1); lineLeader.set(sl, top[0]!); }
  for (const [k, pools] of cell) {
    const sl = k.split("|")[0]!;
    const top = pools[6]!.length ? pools[6]![0]! : lineLeader.get(sl)!;
    leaderOf.set(k, top);
  }
  emps.forEach((e, i) => {
    const k = `${e.serviceLine}|${e.country}`;
    const cp = cell.get(k)!, lp = line.get(e.serviceLine)!;
    const pick = (min: number, avoid?: number): number | null => {
      let pool = above(cp, min);
      if (!pool.length || (pool.length === 1 && pool[0] === avoid)) pool = above(lp, min);
      if (!pool.length) return null;
      for (let t = 0; t < 4; t++) { const c = pool[rng.int(0, pool.length - 1)]!; if (c !== i && c !== avoid) return c; }
      return pool.find((c) => c !== i && c !== avoid) ?? null;
    };
    const sll = leaderOf.get(k)!;
    if (e.level < 6) {
      const m = pick(e.level + 1);
      const c = pick(Math.min(6, e.level + 2), m ?? undefined) ?? m;
      e.managerId = m !== null ? emps[m]!.id : null;
      e.careerManagerId = c !== null ? emps[c]!.id : null;
      e.sllId = sll === i ? null : emps[sll]!.id;
    } else {
      const top = lineLeader.get(e.serviceLine)!;
      e.managerId = top === i ? null : emps[top]!.id;
      e.careerManagerId = e.managerId;
      e.sllId = sll === i ? (top === i ? null : emps[top]!.id) : emps[sll]!.id;
    }
  });
}
