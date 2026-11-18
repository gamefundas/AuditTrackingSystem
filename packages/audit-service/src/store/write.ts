import type { Sql } from "../db.js";
import { AuditError } from "../errors.js";
import { canonicalize, sha256, stripPaths, uuidv7, type Json } from "../core/canonical.js";
import { changedPaths, getDiffer } from "../core/diff.js";
import { computeRowHash } from "../core/chain.js";
import { bucketOf, resolvePolicy, type OnNoChange } from "../core/policy.js";
import type { PolicyStore } from "./policy-store.js";
import { ensurePartitionFor } from "../maintenance/partitions.js";

export interface SubmitInput {
  tenantId: string;
  entityType: string;
  entityId: string;
  payload: Record<string, Json>;
  action?: string;
  actor?: { id?: string; type?: string; name?: string };
  reason?: string;
  correlationId?: string;
  tags?: string[];
  source?: string;
  occurredAt?: Date;
  idempotencyKey?: string;
  expectedVersion?: number;
  onNoChange?: OnNoChange;
}

export interface SubmitResult {
  eventId: string | null;
  version: number;
  /** null when the answer is a replay of an earlier idempotent request */
  changed: boolean | null;
  saved: boolean;
  deduplicated: boolean;
  eventKind: string | null;
  payloadKind: string | null;
  changedPaths: string[];
}

export interface WriteDeps {
  sql: Sql;
  policies: PolicyStore;
  defaultOnNoChange: OnNoChange;
  now?: () => Date;
}

const MAX_ATTEMPTS = 4;

export async function submit(deps: WriteDeps, input: SubmitInput): Promise<SubmitResult> {
  const stored = await deps.policies.get(input.tenantId, input.entityType);
  const policy = resolvePolicy(stored, input.onNoChange, deps.defaultOnNoChange);

  const view = stripPaths(input.payload, policy.ignorePaths) as Record<string, Json>;
  const canon = canonicalize(view);
  if (Buffer.byteLength(canon) > policy.maxPayloadBytes) {
    throw new AuditError(413, "payload_too_large", `payload exceeds ${policy.maxPayloadBytes} bytes`);
  }
  const contentHash = sha256(canon);
  const differ = getDiffer(policy.arrayKeys);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ts = (deps.now ?? (() => new Date()))();
    try {
      return await deps.sql.begin(async (tx) => {
        const heads = await tx`
          SELECT version, content_hash, row_hash, snapshot, last_bucket, versions_since_snap, last_idempotency_key
            FROM entity_head
           WHERE tenant_id = ${input.tenantId} AND entity_type = ${input.entityType} AND entity_id = ${input.entityId}
             FOR UPDATE`;
        const head = heads[0];

        if (head) {
          if (input.idempotencyKey && head.last_idempotency_key === input.idempotencyKey) {
            return {
              eventId: null, version: head.version as number, changed: null, saved: false,
              deduplicated: true, eventKind: null, payloadKind: null, changedPaths: [],
            };
          }
          if (input.expectedVersion !== undefined && input.expectedVersion !== head.version) {
            throw new AuditError(409, "version_conflict", `expected version ${input.expectedVersion}, current is ${head.version}`);
          }
        } else if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          throw new AuditError(409, "version_conflict", `expected version ${input.expectedVersion}, entity does not exist`);
        }

        const unchanged = !!head && (head.content_hash as Buffer).equals(contentHash);
        if (unchanged && policy.onNoChange === "skip") {
          return {
            eventId: null, version: head!.version as number, changed: false, saved: false,
            deduplicated: false, eventKind: null, payloadKind: null, changedPaths: [],
          };
        }

        const version = head ? (head.version as number) + 1 : 1;
        const bucket = bucketOf(policy.retentionClass, ts);
        const keyframe =
          !head || head.last_bucket !== bucket || (head.versions_since_snap as number) + 1 >= policy.snapshotEvery;

        const eventKind = !head || !unchanged ? "CHANGED" : policy.onNoChange === "save" ? "UNCHANGED_RECORDED" : "EVENT_ONLY";
        const delta = head && !unchanged ? differ.diff(head.snapshot as Json, view) : undefined;
        const paths = changedPaths(delta);

        let payloadKind: "SNAPSHOT" | "DELTA" | "NONE";
        if (keyframe) payloadKind = "SNAPSHOT";
        else if (unchanged) payloadKind = policy.onNoChange === "save" ? "SNAPSHOT" : "NONE";
        else payloadKind = "DELTA";

        const prevHash: Buffer | null = head ? (head.row_hash as Buffer) : null;
        const eventId = uuidv7(ts.getTime());
        const rowHash = computeRowHash({
          prevHash, contentHash, tenantId: input.tenantId, entityType: input.entityType,
          entityId: input.entityId, version, action: input.action ?? "UPSERT",
          actorId: input.actor?.id ?? null, ts, eventKind,
        });

        await tx`
          INSERT INTO audit_event
            (id, tenant_id, entity_type, entity_id, version, ts, occurred_at, action,
             actor_id, actor_type, actor_name, source, correlation_id, reason, tags,
             event_kind, payload_kind, snapshot, delta, changed_paths,
             content_hash, prev_hash, row_hash, retention_class)
          VALUES
            (${eventId}, ${input.tenantId}, ${input.entityType}, ${input.entityId}, ${version}, ${ts},
             ${input.occurredAt ?? null}, ${input.action ?? "UPSERT"},
             ${input.actor?.id ?? null}, ${input.actor?.type ?? null}, ${input.actor?.name ?? null},
             ${input.source ?? null}, ${input.correlationId ?? null}, ${input.reason ?? null},
             ${tx.array(input.tags ?? [], 1009)},
             ${eventKind}, ${payloadKind},
             ${payloadKind === "SNAPSHOT" ? tx.json(view as never) : null}::jsonb,
             ${delta ? tx.json(delta as never) : null}::jsonb,
             ${tx.array(paths, 1009)},
             ${contentHash}, ${prevHash}, ${rowHash}, ${policy.retentionClass})`;

        const sinceSnap = payloadKind === "SNAPSHOT" ? 0 : (head!.versions_since_snap as number) + 1;
        if (!head) {
          await tx`
            INSERT INTO entity_head
              (tenant_id, entity_type, entity_id, version, first_ts, last_ts, content_hash, row_hash,
               snapshot, last_bucket, versions_since_snap, last_idempotency_key)
            VALUES (${input.tenantId}, ${input.entityType}, ${input.entityId}, 1, ${ts}, ${ts},
                    ${contentHash}, ${rowHash}, ${tx.json(view as never)}::jsonb, ${bucket}, 0,
                    ${input.idempotencyKey ?? null})`;
        } else {
          await tx`
            UPDATE entity_head SET
              version = ${version}, last_ts = ${ts}, content_hash = ${contentHash}, row_hash = ${rowHash},
              snapshot = ${tx.json(view as never)}::jsonb, last_bucket = ${bucket},
              versions_since_snap = ${sinceSnap}, last_idempotency_key = ${input.idempotencyKey ?? null}
            WHERE tenant_id = ${input.tenantId} AND entity_type = ${input.entityType} AND entity_id = ${input.entityId}`;
        }

        return {
          eventId, version, changed: !unchanged, saved: true, deduplicated: false,
          eventKind, payloadKind, changedPaths: paths,
        } satisfies SubmitResult;
      });
    } catch (e) {
      lastErr = e;
      const code = (e as { code?: string }).code;
      if (code === "23505" || code === "40001" || code === "40P01") continue; // first-write race / serialization
      if (code === "23514" && /no partition/i.test((e as Error).message)) {
        await ensurePartitionFor(deps.sql, policy.retentionClass, ts);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}
