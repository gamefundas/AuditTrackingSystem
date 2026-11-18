import { loadConfig } from "./config.js";
import { createSql, migrate } from "./db.js";
import { buildServer } from "./api/server.js";
import { startMaintenance } from "./maintenance/scheduler.js";
import { ensurePartitions } from "./maintenance/partitions.js";

const cfg = loadConfig();
const sql = createSql(cfg.AUDIT_DATABASE_URL, { max: cfg.AUDIT_DB_POOL_MAX, prepare: cfg.AUDIT_DB_PREPARE });

if (cfg.AUDIT_MIGRATE_ON_START) {
  const applied = await migrate(sql);
  if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`);
}
// Make sure the current/next partitions exist before serving traffic (idempotent, serialized by an advisory lock).
await ensurePartitions(sql, { monthsAhead: cfg.AUDIT_PARTITION_MONTHS_AHEAD });

const closers: (() => Promise<unknown>)[] = [];

if (cfg.roles.has("api")) {
  const app = buildServer({ sql, cfg });
  await app.listen({ host: cfg.AUDIT_HOST, port: cfg.AUDIT_PORT });
  closers.push(() => app.close());
}
if (cfg.roles.has("maintenance")) {
  const log = { info: (o: object | string, m?: string) => console.log(JSON.stringify({ level: "info", msg: m, ...(typeof o === "string" ? { o } : o) })),
                error: (o: object | string, m?: string) => console.error(JSON.stringify({ level: "error", msg: m, ...(typeof o === "string" ? { o } : o) })) };
  const m = startMaintenance(sql, cfg, log);
  closers.push(() => m.stop());
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal}, shutting down`);
  const force = setTimeout(() => process.exit(1), 25_000);
  force.unref();
  for (const c of closers) await c().catch(() => {});
  await sql.end({ timeout: 10 }).catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
