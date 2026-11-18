import { canonicalize, sha256 } from "./canonical.js";

export interface RowHashInput {
  prevHash: Buffer | null;
  contentHash: Buffer;
  tenantId: string;
  entityType: string;
  entityId: string;
  version: number;
  action: string;
  actorId: string | null;
  ts: Date;
  eventKind: string;
}

/**
 * row_hash = SHA-256(prev_hash || content_hash || canonical(envelope)).
 * One chain per entity (not global), so writers for different entities never contend.
 */
export function computeRowHash(i: RowHashInput): Buffer {
  return sha256(
    Buffer.concat([
      i.prevHash ?? Buffer.alloc(0),
      i.contentHash,
      Buffer.from(
        canonicalize({
          tenant: i.tenantId, type: i.entityType, id: i.entityId, version: i.version,
          action: i.action, actor: i.actorId, ts: i.ts.toISOString(), kind: i.eventKind,
        }),
      ),
    ]),
  );
}
