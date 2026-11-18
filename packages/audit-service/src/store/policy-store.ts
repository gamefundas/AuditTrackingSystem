import type { Sql } from "../db.js";
import type { EntityPolicy } from "../core/policy.js";

interface CacheEntry {
  at: number;
  value: Partial<EntityPolicy> | undefined;
}

export class PolicyStore {
  private cache = new Map<string, CacheEntry>();
  constructor(
    private readonly sql: Sql,
    private readonly ttlMs: number,
  ) {}

  async get(tenantId: string, entityType: string): Promise<Partial<EntityPolicy> | undefined> {
    const key = `${tenantId}\u0000${entityType}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const rows = await this.sql`
      SELECT on_no_change, ignore_paths, array_keys, snapshot_every, retention_class, max_payload_bytes
        FROM entity_type_config
       WHERE entity_type = ${entityType} AND tenant_id IN (${tenantId}, '*')
       ORDER BY (tenant_id = '*') ASC
       LIMIT 1`;
    const r = rows[0];
    const value: Partial<EntityPolicy> | undefined = r
      ? {
          onNoChange: r.on_no_change,
          ignorePaths: r.ignore_paths,
          arrayKeys: r.array_keys,
          snapshotEvery: r.snapshot_every,
          retentionClass: Number(r.retention_class),
          maxPayloadBytes: r.max_payload_bytes,
        }
      : undefined;
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  async put(tenantId: string, entityType: string, p: Partial<EntityPolicy>): Promise<void> {
    await this.sql`
      INSERT INTO entity_type_config AS c
        (tenant_id, entity_type, on_no_change, ignore_paths, array_keys, snapshot_every, retention_class, max_payload_bytes)
      VALUES (${tenantId}, ${entityType},
              ${p.onNoChange ?? "skip"},
              ${this.sql.array(p.ignorePaths ?? [], 1009)},
              ${this.sql.array(p.arrayKeys ?? ["id"], 1009)},
              ${p.snapshotEvery ?? 50},
              ${p.retentionClass ?? 1},
              ${p.maxPayloadBytes ?? 1048576})
      ON CONFLICT (tenant_id, entity_type) DO UPDATE SET
        on_no_change = EXCLUDED.on_no_change, ignore_paths = EXCLUDED.ignore_paths,
        array_keys = EXCLUDED.array_keys, snapshot_every = EXCLUDED.snapshot_every,
        retention_class = EXCLUDED.retention_class, max_payload_bytes = EXCLUDED.max_payload_bytes,
        updated_at = now()`;
    this.cache.delete(`${tenantId}\u0000${entityType}`);
  }
}
