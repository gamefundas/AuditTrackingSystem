import type { Sql } from "../db.js";
import { uuidv7 } from "../core/canonical.js";

export interface AccessEntry {
  principal: string;
  tenantId: string | null;
  channel: "mcp";
  operation: string;
  args: unknown;
  status: "ok" | "error";
  durationMs: number;
  resultRows?: number;
  error?: string;
}

const MAX_ARGS_CHARS = 4000;

/** Best-effort: failures are logged by the caller, never allowed to break the read. */
export async function recordAccess(sql: Sql, e: AccessEntry): Promise<void> {
  let args: unknown = e.args ?? null;
  const text = JSON.stringify(args);
  if (text && text.length > MAX_ARGS_CHARS) args = { truncated: true, preview: text.slice(0, MAX_ARGS_CHARS) };
  await sql`
    INSERT INTO access_log (id, principal, tenant_id, channel, operation, args, status, duration_ms, result_rows, error)
    VALUES (${uuidv7()}, ${e.principal}, ${e.tenantId}, ${e.channel}, ${e.operation},
            ${args === null ? null : sql.json(args as never)}::jsonb, ${e.status}, ${Math.round(e.durationMs)},
            ${e.resultRows ?? null}, ${e.error?.slice(0, 500) ?? null})`;
}
