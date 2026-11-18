import { loadConfig } from "./config.js";
import { createSql, migrate } from "./db.js";

const cfg = loadConfig();
const sql = createSql(cfg.AUDIT_DATABASE_URL, { max: 1, prepare: cfg.AUDIT_DB_PREPARE });
try {
  const applied = await migrate(sql);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
} finally {
  await sql.end();
}
