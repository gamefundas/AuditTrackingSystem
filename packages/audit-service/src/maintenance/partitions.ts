import type postgres from "postgres";
import type { Sql } from "../db.js";

const ADVISORY_KEY_DDL = 727002;

export function classPartitionName(cls: number): string {
  if (!Number.isInteger(cls) || cls < 0) throw new Error(`invalid retention class ${cls}`);
  return `audit_event_rc${cls}`;
}

export function monthPartitionName(cls: number, year: number, month1: number): string {
  return `${classPartitionName(cls)}_${year}_${String(month1).padStart(2, "0")}`;
}

export function monthBounds(year: number, month1: number): { from: Date; to: Date } {
  return { from: new Date(Date.UTC(year, month1 - 1, 1)), to: new Date(Date.UTC(year, month1, 1)) };
}

/** Idempotently create the class partition and the monthly partition containing `ts`. */
export async function ensurePartitionFor(sql: Sql, cls: number, ts: Date): Promise<void> {
  await ensureMonths(sql, cls, [{ y: ts.getUTCFullYear(), m: ts.getUTCMonth() + 1 }]);
}

export async function ensurePartitions(
  sql: Sql,
  opts: { monthsAhead: number; now?: Date },
): Promise<{ created: string[] }> {
  const now = opts.now ?? new Date();
  const classes = (await sql`SELECT id FROM retention_class ORDER BY id`).map((r) => Number(r.id));
  const months: { y: number; m: number }[] = [];
  for (let i = 0; i <= opts.monthsAhead; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    months.push({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 });
  }
  const created: string[] = [];
  for (const cls of classes) created.push(...(await ensureMonths(sql, cls, months)));
  return { created };
}

async function ensureMonths(sql: Sql, cls: number, months: { y: number; m: number }[]): Promise<string[]> {
  const created: string[] = [];
  await sql.begin(async (tx) => {
    // Serialize DDL across pods; transaction-level so it is safe behind a transaction pooler.
    await tx`SELECT pg_advisory_xact_lock(${ADVISORY_KEY_DDL})`;
    const parent = classPartitionName(cls);
    if (!(await exists(tx, parent))) {
      await tx.unsafe(
        `CREATE TABLE ${parent} PARTITION OF audit_event FOR VALUES IN (${cls}) PARTITION BY RANGE (ts)`,
      );
      created.push(parent);
    }
    for (const { y, m } of months) {
      const name = monthPartitionName(cls, y, m);
      if (await exists(tx, name)) continue;
      const { from, to } = monthBounds(y, m);
      await tx.unsafe(
        `CREATE TABLE ${name} PARTITION OF ${parent} FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      );
      created.push(name);
    }
  });
  return created;
}

async function exists(tx: postgres.TransactionSql, name: string): Promise<boolean> {
  const r = await tx`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE c.relname = ${name} AND n.nspname = current_schema()`;
  return r.length > 0;
}
