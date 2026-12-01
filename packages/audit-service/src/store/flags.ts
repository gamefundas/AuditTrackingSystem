import type { Sql } from "../db.js";
import { AuditError } from "../errors.js";
import { canonicalize, sha256 } from "../core/canonical.js";
import { SUMMARY_COLS, toSummary, type EventSummary } from "./read.js";

/**
 * Admin flags on audit events. A flag never changes the event: it is an append-only row in event_flag that
 * says "invalid" or "reinstated", who decided, when and why. The latest flag for an event decides whether
 * ordinary reads hide it (see validity.ts). Flags carry their own per-tenant hash chain.
 */

export type FlagAction = "INVALIDATE" | "REINSTATE";

export interface FlagRecord {
  flagId: string;
  eventId: string;
  action: FlagAction;
  reason: string;
  ticket: string | null;
  actorId: string;
  onBehalfOf: string | null;
  ts: string;
  entityType: string;
  entityId: string;
  eventVersion: number;
  eventTs: string;
}

/** The current flag shown next to an invalidated event. */
export interface InvalidMark {
  flagId: string;
  at: string;
  by: string;
  onBehalfOf: string | null;
  reason: string;
  ticket: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Event ids are UUIDv7 made from the receive time in ms, so the id tells us which partition to look in. */
export function tsFromEventId(id: string): Date | null {
  if (!UUID.test(id)) return null;
  const ms = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function toFlag(r: Record<string, any>): FlagRecord {
  return {
    flagId: String(r.id), eventId: r.event_id, action: r.action, reason: r.reason, ticket: r.ticket ?? null,
    actorId: r.actor_id, onBehalfOf: r.on_behalf_of ?? null, ts: (r.ts as Date).toISOString(),
    entityType: r.entity_type, entityId: r.entity_id, eventVersion: r.event_version,
    eventTs: (r.event_ts as Date).toISOString(),
  };
}

export function flagRowHash(i: {
  prevHash: Buffer | null; tenantId: string; eventId: string; action: string; reason: string;
  ticket: string | null; actorId: string; onBehalfOf: string | null; ts: Date;
}): Buffer {
  return sha256(Buffer.concat([
    i.prevHash ?? Buffer.alloc(0),
    Buffer.from(canonicalize({
      tenant: i.tenantId, event: i.eventId, action: i.action, reason: i.reason, ticket: i.ticket,
      actor: i.actorId, onBehalfOf: i.onBehalfOf, ts: i.ts.toISOString(),
    })),
  ]));
}

/** Find one event of a tenant, invalidated or not. Uses the time in the id to go straight to its partition. */
export async function findEvent(sql: Sql, tenantId: string, eventId: string, includeDelta = false) {
  const t = tsFromEventId(eventId);
  if (!t) throw new AuditError(400, "bad_request", "eventId must be an audit event id (UUIDv7)");
  const cols = sql`${SUMMARY_COLS(sql)}, retention_class, ${includeDelta ? sql`delta` : sql`NULL::jsonb AS delta`}`;
  let rows = await sql`
    SELECT ${cols} FROM audit_event
     WHERE tenant_id = ${tenantId} AND id = ${eventId}::uuid
       AND ts >= ${t} AND ts < ${new Date(t.getTime() + 1)}`;
  if (!rows.length) {
    // Not where the id says (e.g. an id minted by another writer): look everywhere. Admin-only, rare.
    rows = await sql`SELECT ${cols} FROM audit_event WHERE tenant_id = ${tenantId} AND id = ${eventId}::uuid`;
  }
  return rows[0];
}

/** Latest flag per event for a set of event ids, as a map of the ones that are currently invalid. */
export async function invalidMarks(sql: Sql, tenantId: string, eventIds: string[]): Promise<Map<string, InvalidMark>> {
  const out = new Map<string, InvalidMark>();
  if (!eventIds.length) return out;
  const rows = await sql`
    SELECT DISTINCT ON (event_id) id, event_id, action, reason, ticket, actor_id, on_behalf_of, ts
      FROM event_flag
     WHERE tenant_id = ${tenantId} AND event_id = ANY(${sql.array(eventIds, 2950)})
     ORDER BY event_id, id DESC`;
  for (const r of rows) {
    if (r.action !== "INVALIDATE") continue;
    out.set(r.event_id as string, {
      flagId: String(r.id), at: (r.ts as Date).toISOString(), by: r.actor_id, onBehalfOf: r.on_behalf_of ?? null,
      reason: r.reason, ticket: r.ticket ?? null,
    });
  }
  return out;
}

/** Adds `invalidated` (the current invalidation, or null) to each summary. */
export async function annotate(sql: Sql, tenantId: string, items: EventSummary[]): Promise<EventSummary[]> {
  const marks = await invalidMarks(sql, tenantId, items.map((i) => i.id));
  for (const i of items) i.invalidated = marks.get(i.id) ?? null;
  return items;
}

export interface FlagInput {
  tenantId: string;
  eventId: string;
  action: FlagAction;
  reason: string;
  ticket?: string;
  actorId: string;
  onBehalfOf?: string;
  now?: Date;
}

/**
 * Record an admin decision. INVALIDATE requires the event to be currently valid, REINSTATE requires it to be
 * currently invalid (409 otherwise), so the log never holds a decision that changed nothing.
 */
export async function flagEvent(sql: Sql, input: FlagInput): Promise<FlagRecord> {
  const reason = input.reason.trim();
  if (reason.length < 10) throw new AuditError(400, "reason_required", "a reason of at least 10 characters is required");
  return sql.begin(async (tx) => {
    const q = tx as unknown as Sql;
    // One decision at a time per tenant: keeps the state check and the tenant's flag chain consistent.
    await q`SELECT pg_advisory_xact_lock(hashtextextended(${"event_flag:" + input.tenantId}, 0))`;
    const ev = await findEvent(q, input.tenantId, input.eventId);
    if (!ev) throw new AuditError(404, "not_found", "event not found");

    const [last] = await q`
      SELECT action FROM event_flag WHERE tenant_id = ${input.tenantId} AND event_id = ${input.eventId}::uuid
       ORDER BY id DESC LIMIT 1`;
    const invalid = last?.action === "INVALIDATE";
    if (input.action === "INVALIDATE" && invalid) throw new AuditError(409, "already_invalid", "the event is already flagged invalid");
    if (input.action === "REINSTATE" && !invalid) throw new AuditError(409, "not_invalid", "the event is not flagged invalid");

    const [prev] = await q`SELECT row_hash FROM event_flag WHERE tenant_id = ${input.tenantId} ORDER BY id DESC LIMIT 1`;
    const ts = input.now ?? new Date();
    const ticket = input.ticket?.trim() || null;
    const onBehalfOf = input.onBehalfOf?.trim() || null;
    const prevHash = (prev?.row_hash as Buffer | undefined) ?? null;
    const rowHash = flagRowHash({ prevHash, tenantId: input.tenantId, eventId: input.eventId, action: input.action, reason, ticket, actorId: input.actorId, onBehalfOf, ts });
    const [row] = await q`
      INSERT INTO event_flag (tenant_id, event_id, event_ts, retention_class, entity_type, entity_id, event_version,
                              action, reason, ticket, actor_id, on_behalf_of, ts, prev_hash, row_hash)
      VALUES (${input.tenantId}, ${input.eventId}::uuid, ${ev.ts as Date}, ${ev.retention_class as number},
              ${ev.entity_type as string}, ${ev.entity_id as string}, ${ev.version as number},
              ${input.action}, ${reason}, ${ticket}, ${input.actorId}, ${onBehalfOf}, ${ts}, ${prevHash}, ${rowHash})
      RETURNING *`;
    return toFlag(row!);
  });
}

/** The decision log, newest first. */
export async function listFlags(
  sql: Sql, tenantId: string,
  o: { limit?: number; beforeFlagId?: string; eventId?: string; entityType?: string; entityId?: string } = {},
) {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 500);
  const rows = await sql`
    SELECT * FROM event_flag
     WHERE tenant_id = ${tenantId}
       ${o.beforeFlagId ? sql`AND id < ${o.beforeFlagId}::bigint` : sql``}
       ${o.eventId ? sql`AND event_id = ${o.eventId}::uuid` : sql``}
       ${o.entityType ? sql`AND entity_type = ${o.entityType}` : sql``}
       ${o.entityId ? sql`AND entity_id = ${o.entityId}` : sql``}
     ORDER BY id DESC LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit).map(toFlag);
  return { items: page, nextBeforeFlagId: rows.length > limit ? page[page.length - 1]!.flagId : null };
}

/** Events that are invalid right now, most recently flagged first, each with the event itself. */
export async function listInvalidEvents(sql: Sql, tenantId: string, o: { limit?: number; beforeFlagId?: string; entityType?: string } = {}) {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
  const rows = await sql`
    SELECT * FROM (
      SELECT DISTINCT ON (event_id) * FROM event_flag
       WHERE tenant_id = ${tenantId} ${o.entityType ? sql`AND entity_type = ${o.entityType}` : sql``}
       ORDER BY event_id, id DESC) latest
     WHERE action = 'INVALIDATE' ${o.beforeFlagId ? sql`AND id < ${o.beforeFlagId}::bigint` : sql``}
     ORDER BY id DESC LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  const items = await Promise.all(page.map(async (r) => {
    // event_ts and retention_class pin the event to one partition
    const [ev] = await sql`
      SELECT ${SUMMARY_COLS(sql)}, delta FROM audit_event
       WHERE tenant_id = ${tenantId} AND id = ${r.event_id as string}::uuid
         AND retention_class = ${r.retention_class as number} AND ts = ${r.event_ts as Date}`;
    return { flag: toFlag(r), event: ev ? toSummary(ev, true) : null }; // null: its partition was dropped by retention
  }));
  return { items, nextBeforeFlagId: rows.length > limit ? String(page[page.length - 1]!.id) : null };
}

/** One event as an admin sees it: the event (even if invalid), its current status and every decision about it. */
export async function getEventForAdmin(sql: Sql, tenantId: string, eventId: string) {
  const ev = await findEvent(sql, tenantId, eventId, true);
  if (!ev) throw new AuditError(404, "not_found", "event not found");
  const event = toSummary(ev, true);
  const marks = await invalidMarks(sql, tenantId, [eventId]);
  event.invalidated = marks.get(eventId) ?? null;
  const flags = await sql`SELECT * FROM event_flag WHERE tenant_id = ${tenantId} AND event_id = ${eventId}::uuid ORDER BY id ASC`;
  return { event, flags: flags.map(toFlag) };
}

/** Recompute the tenant's flag chain (detects edited, removed or reordered decisions). */
export async function verifyFlagChain(sql: Sql, tenantId: string) {
  const rows = await sql`SELECT * FROM event_flag WHERE tenant_id = ${tenantId} ORDER BY id ASC`;
  let prev: Buffer | null = null;
  const problems: { flagId: string; problem: string }[] = [];
  for (const r of rows) {
    const stored = (r.prev_hash as Buffer | null) ?? null;
    if ((prev === null) !== (stored === null) || (prev && stored && !prev.equals(stored))) {
      problems.push({ flagId: String(r.id), problem: "prev_hash does not match the previous flag" });
    }
    const recomputed = flagRowHash({
      prevHash: stored, tenantId, eventId: r.event_id, action: r.action, reason: r.reason, ticket: r.ticket ?? null,
      actorId: r.actor_id, onBehalfOf: r.on_behalf_of ?? null, ts: r.ts as Date,
    });
    if (!recomputed.equals(r.row_hash as Buffer)) problems.push({ flagId: String(r.id), problem: "row_hash mismatch (flag was modified)" });
    prev = r.row_hash as Buffer;
  }
  return { ok: problems.length === 0, checkedFlags: rows.length, problems };
}
