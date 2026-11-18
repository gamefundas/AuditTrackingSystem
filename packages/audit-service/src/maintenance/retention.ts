import type { Sql } from "../db.js";
import type { Archiver, PartitionInfo } from "./archiver.js";
import { classPartitionName, monthBounds } from "./partitions.js";

export interface RetentionReport {
  dryRun: boolean;
  considered: { partition: string; retentionClass: number; rows?: number; action: "would-purge" | "purged" | "skipped"; reason?: string }[];
}

export interface RetentionDeps {
  sql: Sql;
  archiver: Archiver;
  dryRun: boolean;
  now?: Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Month partitions whose entire range ends at or before now - retainMonths. */
export function expiredMonths(
  partitions: { name: string; y: number; m: number }[],
  retainMonths: number,
  now: Date,
): { name: string; y: number; m: number }[] {
  const cutoff = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - retainMonths, now.getUTCDate());
  return partitions.filter((p) => monthBounds(p.y, p.m).to.getTime() <= cutoff).sort((a, b) => a.y - b.y || a.m - b.m);
}

export async function runRetention(deps: RetentionDeps): Promise<RetentionReport> {
  const { sql, archiver, dryRun } = deps;
  const now = deps.now ?? new Date();
  const report: RetentionReport = { dryRun, considered: [] };
  const classes = await sql`SELECT id, retain_months, archive FROM retention_class WHERE retain_months IS NOT NULL`;

  for (const c of classes) {
    const cls = Number(c.id);
    const parent = classPartitionName(cls);
    const kids = await sql`
      SELECT ch.relname AS name FROM pg_inherits i
        JOIN pg_class p  ON p.oid = i.inhparent
        JOIN pg_class ch ON ch.oid = i.inhrelid
        JOIN pg_namespace n ON n.oid = p.relnamespace
       WHERE p.relname = ${parent} AND n.nspname = current_schema()`;
    const parsed = kids.flatMap((k) => {
      const m = /_(\d{4})_(\d{2})$/.exec(k.name as string);
      return m ? [{ name: k.name as string, y: Number(m[1]), m: Number(m[2]) }] : [];
    });

    for (const p of expiredMonths(parsed, Number(c.retain_months), now)) {
      const { from, to } = monthBounds(p.y, p.m);
      const info: PartitionInfo = { name: p.name, retentionClass: cls, from, to };
      const [{ n }] = (await sql.unsafe(`SELECT count(*)::bigint AS n FROM ${p.name}`)) as unknown as [{ n: string }];
      const rows = Number(n);

      if (dryRun) {
        report.considered.push({ partition: p.name, retentionClass: cls, rows, action: "would-purge" });
        continue;
      }
      if (c.archive && archiver.backend === "none") {
        report.considered.push({ partition: p.name, retentionClass: cls, rows, action: "skipped", reason: "archive required but no archive backend configured" });
        continue;
      }

      let archived: { uri: string; sha256: string; rowCount: number } | null = null;
      if (c.archive) {
        archived = await archiver.archive(sql, info);
        if (archived.rowCount !== rows) {
          report.considered.push({ partition: p.name, retentionClass: cls, rows, action: "skipped", reason: `archive row count ${archived.rowCount} != partition count ${rows}` });
          continue;
        }
      }
      // DETACH ... CONCURRENTLY cannot run inside a transaction block and requires no default partition.
      // If a previous run died mid-detach, finish it with: ALTER TABLE <parent> DETACH PARTITION <p> FINALIZE.
      await sql.unsafe(`ALTER TABLE ${parent} DETACH PARTITION ${p.name} CONCURRENTLY`);
      await sql.unsafe(`DROP TABLE ${p.name}`);
      await sql`
        INSERT INTO purge_log (partition_name, retention_class, range_from, range_to, row_count, archive_uri, archive_sha256)
        VALUES (${p.name}, ${cls}, ${from}, ${to}, ${rows}, ${archived?.uri ?? null}, ${archived?.sha256 ?? null})`;
      deps.log?.("purged partition", { partition: p.name, rows });
      report.considered.push({ partition: p.name, retentionClass: cls, rows, action: "purged" });
    }
  }
  return report;
}
