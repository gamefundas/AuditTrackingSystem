import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { createSql, migrate, type Sql } from "../src/db.js";
import { ensurePartitions } from "../src/maintenance/partitions.js";
import { loadConfig, type Config } from "../src/config.js";

export const TEST_URL = process.env.AUDIT_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/audit_test";
export const PREPARE = (process.env.AUDIT_TEST_PREPARE ?? "true") === "true";

export interface TestDb {
  sql: Sql;
  schema: string;
  cfg: Config;
  drop(): Promise<void>;
}

/** Each test file gets its own schema so files cannot interfere with each other. */
export async function createTestDb(extraEnv: Record<string, string> = {}): Promise<TestDb> {
  const schema = "t_" + randomBytes(5).toString("hex");
  const admin = postgres(TEST_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE SCHEMA ${schema}`);
  await admin.end();

  const sql = postgres(TEST_URL, {
    max: 8,
    prepare: PREPARE,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  await migrate(sql);
  await ensurePartitions(sql, { monthsAhead: 2 });

  const cfg = loadConfig({
    AUDIT_DATABASE_URL: TEST_URL,
    AUDIT_API_KEYS: JSON.stringify([
      { name: "writer-a", key: "key-writer-a-0123456789", tenants: ["tenantA"], scopes: ["write", "read"] },
      { name: "reader-b", key: "key-reader-b-0123456789", tenants: ["tenantB"], scopes: ["read"] },
      { name: "root", key: "key-root-0123456789abcd", tenants: ["*"], scopes: ["write", "read", "admin"] },
    ]),
    AUDIT_LOG_LEVEL: "silent",
    ...extraEnv,
  });

  return {
    sql, schema, cfg,
    async drop() {
      await sql.end({ timeout: 5 });
      const a = postgres(TEST_URL, { max: 1, onnotice: () => {} });
      await a.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await a.end();
    },
  };
}
