import type { Sql } from "postgres";

/** Declarative population rules: every field is an AND-ed constraint; arrays are OR within the field. */
export interface PopRules {
  serviceLines?: string[];
  countries?: string[];
  regions?: string[];
  minLevel?: number;
  maxLevel?: number;
  cpaOnly?: boolean;
}

export function describeRules(r: PopRules): string {
  const p: string[] = [];
  if (r.serviceLines?.length) p.push(r.serviceLines.join(" / "));
  if (r.regions?.length) p.push(r.regions.join(" / "));
  if (r.countries?.length) p.push(r.countries.join(", "));
  if (r.minLevel !== undefined || r.maxLevel !== undefined) p.push(`levels ${r.minLevel ?? 0}-${r.maxLevel ?? 6}`);
  if (r.cpaOnly) p.push("CPA holders");
  return p.length ? p.join(" · ") : "All employees";
}

/** SQL predicate over alias `e` (employee). */
export function ruleWhere(sql: Sql, r: PopRules) {
  const parts = [sql`e.status = 'ACTIVE'`];
  if (r.serviceLines?.length) parts.push(sql`e.service_line IN ${sql(r.serviceLines)}`);
  if (r.countries?.length) parts.push(sql`e.country IN ${sql(r.countries)}`);
  if (r.regions?.length) parts.push(sql`e.region IN ${sql(r.regions)}`);
  if (r.minLevel !== undefined) parts.push(sql`e.level >= ${r.minLevel}`);
  if (r.maxLevel !== undefined) parts.push(sql`e.level <= ${r.maxLevel}`);
  if (r.cpaOnly) parts.push(sql`e.is_cpa`);
  return parts.reduce((a, b) => sql`${a} AND ${b}`);
}
