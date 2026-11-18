import type { Sql } from "../db.js";
import { AuditError } from "../errors.js";
import type { Json } from "../core/canonical.js";
import { computeRowHash } from "../core/chain.js";
import { changedPaths, getDiffer, type Delta } from "../core/diff.js";
import type { PolicyStore } from "./policy-store.js";
import { resolvePolicy, type OnNoChange } from "../core/policy.js";

export interface EntityRef {
  tenantId: string;
  entityType: string;
  entityId: string;
}

export interface EventSummary {
  id: string;
  version: number;
  ts: string;
  occurredAt: string | null;
  action: string;
  actorId: string | null;
  actorType: string | null;
  actorName: string | null;
  source: string | null;
  correlationId: string | null;
  reason: string | null;
  tags: string[];
  eventKind: string;
  payloadKind: string;
  changedPaths: string[];
  entityType?: string;
  entityId?: string;
  delta?: Delta | null;
}

export interface ReadDeps {
  sql: Sql;
  policies: PolicyStore;
  defaultOnNoChange: OnNoChange;
}

function toSummary(r: Record<string, any>, includeDelta = false): EventSummary {
  const s: EventSummary = {
    id: r.id,
    version: r.version,
    ts: (r.ts as Date).toISOString(),
    occurredAt: r.occurred_at ? (r.occurred_at as Date).toISOString() : null,
    action: r.action,
    actorId: r.actor_id,
    actorType: r.actor_type,
    actorName: r.actor_name,
    source: r.source,
    correlationId: r.correlation_id,
    reason: r.reason,
    tags: r.tags,
    eventKind: r.event_kind,
    payloadKind: r.payload_kind,
    changedPaths: r.changed_paths,
    entityType: r.entity_type,
    entityId: r.entity_id,
  };
  if (includeDelta) s.delta = r.delta ?? null;
  return s;
}

const SUMMARY_COLS = (sql: Sql) => sql`id, entity_type, entity_id, version, ts, occurred_at, action, actor_id, actor_type,
  actor_name, source, correlation_id, reason, tags, event_kind, payload_kind, changed_paths`;

export async function getHead(sql: Sql, e: EntityRef) {
  const r = await sql`
    SELECT version, first_ts, last_ts, snapshot FROM entity_head
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}`;
  return r[0];
}

/** Newest first. Keyset pagination on version. */
export async function listVersions(
  sql: Sql,
  e: EntityRef,
  opts: { limit?: number; beforeVersion?: number; includeDelta?: boolean } = {},
): Promise<EventSummary[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const head = await getHead(sql, e);
  if (!head) throw new AuditError(404, "not_found", "entity not found");
  const rows = await sql`
    SELECT ${SUMMARY_COLS(sql)}, ${opts.includeDelta ? sql`delta` : sql`NULL::jsonb AS delta`}
      FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date}
       ${opts.beforeVersion !== undefined ? sql`AND version < ${opts.beforeVersion}` : sql``}
     ORDER BY version DESC
     LIMIT ${limit}`;
  return rows.map((r) => toSummary(r, !!opts.includeDelta));
}

/** Resolve a timestamp to the latest version at or before it. */
export async function versionAsOf(sql: Sql, e: EntityRef, asOf: Date): Promise<number | null> {
  const head = await getHead(sql, e);
  if (!head) throw new AuditError(404, "not_found", "entity not found");
  if (asOf < (head.first_ts as Date)) return null;
  const r = await sql`
    SELECT version FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date} AND ts <= ${asOf}
     ORDER BY version DESC LIMIT 1`;
  return r[0] ? (r[0].version as number) : null;
}

/** Reconstruct the state at `version`: nearest SNAPSHOT at or before it, then apply later DELTAs. */
export async function stateAtVersion(sql: Sql, e: EntityRef, version: number): Promise<Json> {
  const head = await getHead(sql, e);
  if (!head) throw new AuditError(404, "not_found", "entity not found");
  if (version < 1 || version > (head.version as number)) {
    throw new AuditError(404, "version_not_found", `version ${version} does not exist`);
  }
  if (version === head.version) return head.snapshot as Json;

  const snaps = await sql`
    SELECT version, snapshot FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date} AND version <= ${version} AND payload_kind = 'SNAPSHOT'
     ORDER BY version DESC LIMIT 1`;
  const snap = snaps[0];
  if (!snap) {
    throw new AuditError(410, "history_purged", `history for version ${version} is no longer available (purged by retention or incomplete)`);
  }
  let state = snap.snapshot as Json;
  const deltas = await sql`
    SELECT delta FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date} AND version > ${snap.version as number} AND version <= ${version}
       AND delta IS NOT NULL
     ORDER BY version ASC`;
  const differ = getDiffer([]);
  for (const d of deltas) state = differ.patch(state, d.delta as Delta);
  return state;
}

export async function getState(
  sql: Sql,
  e: EntityRef,
  sel: { version?: number; asOf?: Date },
): Promise<{ version: number; state: Json }> {
  let version = sel.version;
  if (version === undefined && sel.asOf) {
    const v = await versionAsOf(sql, e, sel.asOf);
    if (v === null) throw new AuditError(404, "not_found", "entity did not exist at that time");
    version = v;
  }
  if (version === undefined) {
    const head = await getHead(sql, e);
    if (!head) throw new AuditError(404, "not_found", "entity not found");
    return { version: head.version as number, state: head.snapshot as Json };
  }
  return { version, state: await stateAtVersion(sql, e, version) };
}

async function arrayKeysFor(deps: ReadDeps, e: EntityRef): Promise<string[]> {
  const stored = await deps.policies.get(e.tenantId, e.entityType);
  return resolvePolicy(stored, undefined, deps.defaultOnNoChange).arrayKeys;
}

export async function compare(deps: ReadDeps, e: EntityRef, from: number, to: number) {
  const [a, b] = await Promise.all([stateAtVersion(deps.sql, e, from), stateAtVersion(deps.sql, e, to)]);
  const delta = getDiffer(await arrayKeysFor(deps, e)).diff(a, b);
  return { from, to, delta: delta ?? null, changedPaths: changedPaths(delta), changed: !!delta };
}

/** What changed since a version (or timestamp): the events after it plus the net difference. */
export async function changesSince(
  deps: ReadDeps,
  e: EntityRef,
  since: { version?: number; ts?: Date },
) {
  const head = await getHead(deps.sql, e);
  if (!head) throw new AuditError(404, "not_found", "entity not found");
  let sinceVersion = since.version;
  if (sinceVersion === undefined) {
    if (!since.ts) throw new AuditError(400, "bad_request", "since version or timestamp required");
    sinceVersion = (await versionAsOf(deps.sql, e, since.ts)) ?? 0;
  }
  const current = head.version as number;
  if (sinceVersion >= current) {
    return { sinceVersion, currentVersion: current, events: [], net: null, netChangedPaths: [], changed: false };
  }
  const rows = await deps.sql`
    SELECT ${SUMMARY_COLS(deps.sql)}, delta FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date} AND version > ${sinceVersion}
     ORDER BY version ASC`;
  const events = rows.map((r) => toSummary(r, true));
  let net: Delta | null = null;
  if (sinceVersion >= 1) {
    const before = await stateAtVersion(deps.sql, e, sinceVersion);
    net = getDiffer(await arrayKeysFor(deps, e)).diff(before, head.snapshot as Json) ?? null;
  } else {
    net = null; // entity did not exist at `since`; the first event is the creation
  }
  return {
    sinceVersion,
    currentVersion: current,
    events,
    net,
    netChangedPaths: changedPaths(net ?? undefined),
    changed: sinceVersion === 0 ? true : !!net,
  };
}

export interface SearchFilters {
  entityType?: string;
  entityId?: string;
  actions?: string[];
  actorId?: string;
  correlationId?: string;
  tags?: string[];
  eventKind?: string;
  from?: Date;
  to?: Date;
  /** Filter on the time the source says the change happened (occurred_at, falling back to receive time). Not index-assisted: combine with other filters. */
  occurredFrom?: Date;
  occurredTo?: Date;
  /** event touched ANY of these paths (see changedPaths in the delta flattening rules) */
  changedPathsAny?: string[];
}

export function encodeCursor(ts: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: ts.toISOString(), i: id })).toString("base64url");
}
export function decodeCursor(c: string): { ts: Date; id: string } {
  try {
    const o = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    const ts = new Date(o.t);
    if (Number.isNaN(ts.getTime()) || typeof o.i !== "string") throw new Error();
    return { ts, id: o.i };
  } catch {
    throw new AuditError(400, "bad_cursor", "invalid cursor");
  }
}

/** WHERE fragments for event filters. The tenant condition is always first and never optional. */
export function filterConds(sql: Sql, tenantId: string, f: SearchFilters) {
  const conds = [sql`tenant_id = ${tenantId}`];
  if (f.entityType) conds.push(sql`entity_type = ${f.entityType}`);
  if (f.entityId) conds.push(sql`entity_id = ${f.entityId}`);
  if (f.actions?.length) conds.push(sql`action = ANY(${sql.array(f.actions, 1009)})`);
  if (f.actorId) conds.push(sql`actor_id = ${f.actorId}`);
  if (f.correlationId) conds.push(sql`correlation_id = ${f.correlationId}`);
  if (f.tags?.length) conds.push(sql`tags @> ${sql.array(f.tags, 1009)}`);
  if (f.eventKind) conds.push(sql`event_kind = ${f.eventKind}`);
  if (f.from) conds.push(sql`ts >= ${f.from}`);
  if (f.to) conds.push(sql`ts < ${f.to}`);
  if (f.occurredFrom) conds.push(sql`COALESCE(occurred_at, ts) >= ${f.occurredFrom}`);
  if (f.occurredTo) conds.push(sql`COALESCE(occurred_at, ts) < ${f.occurredTo}`);
  if (f.changedPathsAny?.length) conds.push(sql`changed_paths && ${sql.array(f.changedPathsAny, 1009)}`);
  return conds;
}

/** Newest first, keyset-paginated on (ts, id). Tenant filter is always applied. */
export async function search(
  sql: Sql,
  tenantId: string,
  f: SearchFilters,
  opts: { limit?: number; cursor?: string; includeDelta?: boolean } = {},
): Promise<{ items: EventSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const conds = filterConds(sql, tenantId, f);
  if (opts.cursor) {
    const c = decodeCursor(opts.cursor);
    conds.push(sql`(ts, id) < (${c.ts}, ${c.id}::uuid)`);
  }
  const where = conds.reduce((a, b) => sql`${a} AND ${b}`);
  const rows = await sql`
    SELECT ${SUMMARY_COLS(sql)}, ${opts.includeDelta ? sql`delta` : sql`NULL::jsonb AS delta`}
      FROM audit_event
     WHERE ${where}
     ORDER BY ts DESC, id DESC
     LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => toSummary(r, !!opts.includeDelta)),
    nextCursor: rows.length > limit && last ? encodeCursor(last.ts as Date, last.id as string) : null,
  };
}

/** Count matching events, stopping at `cap` so a broad filter cannot scan the whole history. */
export async function countEvents(
  sql: Sql,
  tenantId: string,
  f: SearchFilters,
  cap = 100_000,
): Promise<{ count: number; capped: boolean }> {
  const where = filterConds(sql, tenantId, f).reduce((a, b) => sql`${a} AND ${b}`);
  const rows = await sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM audit_event WHERE ${where} LIMIT ${cap + 1}) s`;
  const n = Number(rows[0]!.n);
  return { count: Math.min(n, cap), capped: n > cap };
}

/** Search the CURRENT state of entities by JSON containment (@>). Unindexed unless you add the optional GIN index. */
export async function searchCurrent(
  sql: Sql,
  tenantId: string,
  entityType: string,
  contains: Record<string, Json>,
  opts: { limit?: number; afterEntityId?: string } = {},
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const rows = await sql`
    SELECT entity_id, version, last_ts, snapshot FROM entity_head
     WHERE tenant_id = ${tenantId} AND entity_type = ${entityType}
       AND snapshot @> ${sql.json(contains as never)}::jsonb
       ${opts.afterEntityId ? sql`AND entity_id > ${opts.afterEntityId}` : sql``}
     ORDER BY entity_id ASC LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({
      entityId: r.entity_id as string,
      version: r.version as number,
      lastTs: (r.last_ts as Date).toISOString(),
      state: r.snapshot as Json,
    })),
    nextAfterEntityId: rows.length > limit ? (page[page.length - 1]!.entity_id as string) : null,
  };
}

/**
 * Recompute the per-entity hash chain from the stored rows. Detects edited envelope fields,
 * removed or reordered rows, and broken links. (It cannot detect a rewritten tail by someone who
 * can also recompute hashes — that needs the signed checkpoints, which are not implemented yet.)
 */
export async function verifyChain(sql: Sql, e: EntityRef) {
  const head = await getHead(sql, e);
  if (!head) throw new AuditError(404, "not_found", "entity not found");
  const rows = await sql`
    SELECT version, ts, action, actor_id, event_kind, content_hash, prev_hash, row_hash
      FROM audit_event
     WHERE tenant_id = ${e.tenantId} AND entity_type = ${e.entityType} AND entity_id = ${e.entityId}
       AND ts >= ${head.first_ts as Date}
     ORDER BY version ASC`;
  let prev: Buffer | null = null;
  let expectedVersion: number | null = null;
  const problems: { version: number; problem: string }[] = [];
  for (const r of rows) {
    const v = r.version as number;
    if (expectedVersion !== null && v !== expectedVersion) problems.push({ version: v, problem: `gap: expected version ${expectedVersion}` });
    expectedVersion = v + 1;
    const prevStored = (r.prev_hash as Buffer | null) ?? null;
    if (prev !== null && (prevStored === null || !prevStored.equals(prev))) problems.push({ version: v, problem: "prev_hash does not match previous row_hash" });
    const recomputed = computeRowHash({
      prevHash: prevStored, contentHash: r.content_hash as Buffer, tenantId: e.tenantId,
      entityType: e.entityType, entityId: e.entityId, version: v, action: r.action as string,
      actorId: (r.actor_id as string | null) ?? null, ts: r.ts as Date, eventKind: r.event_kind as string,
    });
    if (!recomputed.equals(r.row_hash as Buffer)) problems.push({ version: v, problem: "row_hash mismatch (row was modified)" });
    prev = r.row_hash as Buffer;
  }
  const last = rows[rows.length - 1];
  if (last && (last.version as number) !== (head.version as number)) problems.push({ version: head.version as number, problem: "head version does not match last event" });
  return { ok: problems.length === 0, checkedVersions: rows.length, firstVersion: rows[0]?.version ?? null, problems };
}
