import type { Sql } from "../db.js";
import type { Json } from "../core/canonical.js";

/** Entity types that exist for a tenant, with entity counts. */
export async function listEntityTypes(sql: Sql, tenantId: string) {
  const rows = await sql`
    SELECT entity_type, count(*)::int AS entities, max(last_ts) AS last_activity
      FROM entity_head WHERE tenant_id = ${tenantId}
     GROUP BY entity_type ORDER BY entities DESC LIMIT 200`;
  return rows.map((r) => ({ entityType: r.entity_type as string, entities: r.entities as number, lastActivity: (r.last_activity as Date).toISOString() }));
}

/** Action names seen recently (bounded window so discovery stays cheap). */
export async function listActions(sql: Sql, tenantId: string, opts: { entityType?: string; windowDays: number }) {
  const rows = await sql`
    SELECT action, count(*)::int AS events FROM audit_event
     WHERE tenant_id = ${tenantId} AND ts >= now() - make_interval(days => ${opts.windowDays}::int)
       ${opts.entityType ? sql`AND entity_type = ${opts.entityType}` : sql``}
     GROUP BY action ORDER BY events DESC LIMIT 100`;
  return rows.map((r) => ({ action: r.action as string, events: r.events as number }));
}

/**
 * Field paths for an entity type: (1) paths present in a sample of current states, with JSON types,
 * (2) paths that recently appeared in change events, with counts. Use (2) values for `changedPathsAny`.
 */
export async function listFields(sql: Sql, tenantId: string, entityType: string, windowDays: number) {
  const sample = await sql`
    SELECT snapshot FROM entity_head
     WHERE tenant_id = ${tenantId} AND entity_type = ${entityType}
     ORDER BY last_ts DESC LIMIT 200`;
  const statePaths = new Map<string, { types: Set<string>; seen: number }>();
  for (const r of sample) flatten(r.snapshot as Json, "", statePaths, 0);

  const changed = await sql`
    SELECT p AS path, count(*)::int AS events
      FROM audit_event, unnest(changed_paths) AS p
     WHERE tenant_id = ${tenantId} AND entity_type = ${entityType}
       AND ts >= now() - make_interval(days => ${windowDays}::int)
     GROUP BY p ORDER BY events DESC LIMIT 200`;

  return {
    sampledEntities: sample.length,
    statePaths: [...statePaths.entries()]
      .map(([path, v]) => ({ path, types: [...v.types].sort(), seenIn: v.seen }))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, 300),
    changedPaths: changed.map((r) => ({ path: r.path as string, events: r.events as number })),
  };
}

function jsonType(v: Json): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

function flatten(v: Json, prefix: string, out: Map<string, { types: Set<string>; seen: number }>, depth: number): void {
  if (depth > 6 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const el of v) {
      const path = prefix + "[]";
      note(out, path, el);
      flatten(el, path, out, depth + 1);
    }
    return;
  }
  for (const [k, child] of Object.entries(v)) {
    const path = prefix ? `${prefix}.${k}` : k;
    note(out, path, child);
    flatten(child, path, out, depth + 1);
  }
}

function note(out: Map<string, { types: Set<string>; seen: number }>, path: string, v: Json): void {
  if (out.size >= 500 && !out.has(path)) return;
  const e = out.get(path) ?? { types: new Set<string>(), seen: 0 };
  e.types.add(jsonType(v));
  e.seen++;
  out.set(path, e);
}

/** Resolve a name fragment to actor ids seen recently. */
export async function searchActors(sql: Sql, tenantId: string, query: string, windowDays: number) {
  const like = "%" + query.replace(/[\\%_]/g, "\\$&") + "%";
  const rows = await sql`
    SELECT actor_id, max(actor_name) AS actor_name, count(*)::int AS events, max(ts) AS last_seen
      FROM audit_event
     WHERE tenant_id = ${tenantId} AND actor_id IS NOT NULL
       AND ts >= now() - make_interval(days => ${windowDays}::int)
       AND (actor_id ILIKE ${like} OR actor_name ILIKE ${like})
     GROUP BY actor_id ORDER BY events DESC LIMIT 25`;
  return rows.map((r) => ({
    actorId: r.actor_id as string, actorName: (r.actor_name as string | null) ?? null,
    events: r.events as number, lastSeen: (r.last_seen as Date).toISOString(),
  }));
}
