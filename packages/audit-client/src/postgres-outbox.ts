import type postgres from "postgres";
import type { SubmitRequest } from "./client.js";
import type { BatchOutcome, OutboxRow, OutboxStore } from "./outbox.js";

const IDENT = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

/** DDL for the outbox table. Run it in the CLIENT service's database (not the audit store). */
export function outboxDdl(table = "audit_outbox"): string {
  assertIdent(table);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id             bigserial PRIMARY KEY,
  tenant_id      text,
  entity_type    text   NOT NULL,
  entity_id      text   NOT NULL,
  payload        jsonb  NOT NULL,
  action         text,
  actor_id       text,
  actor_name     text,
  actor_type     text,
  reason         text,
  correlation_id text,
  tags           text[],
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  status         text   NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
  attempts       integer NOT NULL DEFAULT 0,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  done_at        timestamptz
);
CREATE INDEX IF NOT EXISTS ${table.replace(".", "_")}_pending_idx ON ${table} (id) WHERE status = 'pending';
-- upgrade path for outbox tables created before actor_type existed
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS actor_type text;
`;
}

function assertIdent(s: string): void {
  if (!IDENT.test(s)) throw new Error(`invalid identifier: ${s}`);
}

export class PostgresOutboxStore implements OutboxStore {
  constructor(
    private readonly sql: postgres.Sql,
    private readonly table = "audit_outbox",
  ) {
    assertIdent(table);
  }

  async withBatch(limit: number, work: (rows: OutboxRow[]) => Promise<BatchOutcome>): Promise<number> {
    return this.sql.begin(async (tx) => {
      // One relay at a time per table => in-order delivery. Transaction-level, so it is pooler-safe.
      const lock = (await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${this.table}, 7)) AS locked`)[0];
      if (!lock?.locked) return 0;

      const rows = await tx.unsafe(
        `SELECT id, tenant_id, entity_type, entity_id, payload, action, actor_id, actor_name, actor_type, reason,
                correlation_id, tags, occurred_at
           FROM ${this.table} WHERE status = 'pending' ORDER BY id LIMIT $1`,
        [limit],
      );
      if (rows.length === 0) return 0;

      const batch: OutboxRow[] = rows.map((r) => ({
        id: r.id as string,
        tenantId: r.tenant_id as string | null,
        request: {
          entityType: r.entity_type, entityId: r.entity_id, payload: r.payload,
          action: r.action ?? undefined,
          actor: r.actor_id || r.actor_name || r.actor_type
            ? { id: r.actor_id ?? undefined, name: r.actor_name ?? undefined, type: r.actor_type ?? undefined }
            : undefined,
          reason: r.reason ?? undefined, correlationId: r.correlation_id ?? undefined,
          tags: r.tags ?? undefined, occurredAt: r.occurred_at as Date,
        },
      }));

      const outcome = await work(batch);

      if (outcome.doneIds.length) {
        await tx.unsafe(`UPDATE ${this.table} SET status = 'done', done_at = now(), attempts = attempts + 1 WHERE id = ANY($1::bigint[])`, [
          outcome.doneIds.map(String),
        ]);
      }
      for (const f of outcome.failed) {
        await tx.unsafe(`UPDATE ${this.table} SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1::bigint`, [String(f.id), f.error]);
      }
      return rows.length;
    });
  }

  /** Housekeeping: delete delivered rows older than the given age. */
  async purgeDone(olderThanHours = 24): Promise<number> {
    const r = await this.sql.unsafe(`DELETE FROM ${this.table} WHERE status = 'done' AND done_at < now() - make_interval(hours => $1::int)`, [olderThanHours]);
    return r.count;
  }
}

/** What application code records with {@link AuditOutbox.enqueue}: the same fields as `submit()`, minus the
 *  ones the outbox decides (the relay uses the stable key `outbox:<id>`; version checks need a direct submit). */
export type EnqueueRequest = Omit<SubmitRequest, "idempotencyKey" | "expectedVersion" | "onNoChange" | "source">;

export interface AuditOutboxOptions {
  /** Outbox table, optionally schema-qualified. Default `audit_outbox`. */
  table?: string;
  /** Tenant recorded when a request does not name one. */
  tenantId?: string;
}

/**
 * Application-code side of the transactional outbox. Call `enqueue` with the SAME transaction that makes the
 * business change: the audit row then commits or rolls back with it, and the relay delivers it afterwards.
 * Passing a plain (non-transaction) connection still works but is no longer atomic with the change.
 */
export class AuditOutbox {
  private readonly table: string;

  constructor(private readonly opts: AuditOutboxOptions = {}) {
    this.table = opts.table ?? "audit_outbox";
    assertIdent(this.table);
  }

  /** Records one audit event in the outbox; returns its outbox id. */
  async enqueue(tx: postgres.Sql | postgres.TransactionSql, req: EnqueueRequest): Promise<string> {
    if (!req.entityType || !req.entityId) throw new Error("entityType and entityId are required");
    if (req.payload === null || typeof req.payload !== "object" || Array.isArray(req.payload)) {
      throw new Error("payload must be a JSON object (the entity's full current state)");
    }
    const occurredAt = req.occurredAt instanceof Date ? req.occurredAt.toISOString() : (req.occurredAt ?? null);
    const rows = await tx.unsafe(
      `INSERT INTO ${this.table}
         (tenant_id, entity_type, entity_id, payload, action, actor_id, actor_name, actor_type, reason, correlation_id, tags, occurred_at)
       VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8, $9, $10, $11::text[], coalesce($12::timestamptz, now()))
       RETURNING id`,
      // payload goes in as text and is cast in SQL: a ::jsonb parameter makes the driver JSON-encode the
      // string a second time, storing a JSON string instead of the object.
      [
        req.tenantId ?? this.opts.tenantId ?? null, req.entityType, req.entityId, JSON.stringify(req.payload),
        req.action ?? null, req.actor?.id ?? null, req.actor?.name ?? null, req.actor?.type ?? null,
        req.reason ?? null, req.correlationId ?? null, req.tags ?? null, occurredAt,
      ] as never[],
    );
    return String(rows[0]!.id);
  }
}
