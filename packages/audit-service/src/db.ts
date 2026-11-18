import postgres from "postgres";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Sql = postgres.Sql;

export function createSql(url: string, opts: { max?: number; prepare?: boolean } = {}): Sql {
  return postgres(url, {
    max: opts.max ?? 10,
    prepare: opts.prepare ?? true,
    onnotice: () => {},
    // keep timestamptz as Date; jsonb parsed to objects (postgres.js defaults)
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, "..", "migrations");

/** Minimal forward-only SQL migration runner. Serialized with an advisory lock. */
export async function migrate(sql: Sql, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(727001)`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Set((await tx`SELECT name FROM schema_migrations`).map((r) => r.name as string));
    for (const f of files) {
      if (done.has(f)) continue;
      await tx.unsafe(await readFile(path.join(dir, f), "utf8"));
      await tx`INSERT INTO schema_migrations (name) VALUES (${f})`;
      applied.push(f);
    }
  });
  return applied;
}

/**
 * Run read queries in a READ ONLY transaction with a statement timeout. SET LOCAL is
 * transaction-scoped, so this is safe behind a transaction-mode pooler. The callback receives
 * the transaction handle, which exposes the same template-tag API as `Sql`.
 */
export async function withReadTimeout<T>(sql: Sql, timeoutMs: number, fn: (q: Sql) => Promise<T>): Promise<T> {
  return sql.begin("read only", async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
    return fn(tx as unknown as Sql);
  }) as Promise<T>;
}
