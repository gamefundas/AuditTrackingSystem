import { z } from "zod";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");

const schema = z.object({
  AUDIT_DATABASE_URL: z.string().min(1),
  AUDIT_DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  // Set to "false" when connecting through a transaction-mode pooler that lacks
  // protocol-level prepared statement support.
  AUDIT_DB_PREPARE: bool.default("true"),
  AUDIT_ROLES: z.string().default("api,maintenance"),
  AUDIT_PORT: z.coerce.number().int().positive().default(8080),
  AUDIT_HOST: z.string().default("0.0.0.0"),
  // JSON array: [{"name":"svc","key":"<secret>","tenants":["t1"],"scopes":["write","read","admin"]}]
  AUDIT_API_KEYS: z.string().default("[]"),
  AUDIT_MIGRATE_ON_START: bool.default("false"),
  AUDIT_PARTITION_MONTHS_AHEAD: z.coerce.number().int().min(1).default(3),
  AUDIT_MAINTENANCE_INTERVAL_SEC: z.coerce.number().int().min(5).default(3600),
  AUDIT_RETENTION_ENABLED: bool.default("false"),
  AUDIT_RETENTION_DRY_RUN: bool.default("true"),
  AUDIT_ARCHIVE_BACKEND: z.enum(["none", "local-fs", "azure-blob"]).default("none"),
  AUDIT_ARCHIVE_LOCAL_DIR: z.string().optional(),
  AUDIT_ARCHIVE_BLOB_ACCOUNT_URL: z.string().optional(),
  AUDIT_ARCHIVE_BLOB_CONTAINER: z.string().optional(),
  AUDIT_DEFAULT_ON_NO_CHANGE: z.enum(["skip", "save", "eventOnly"]).default("skip"),
  AUDIT_CONFIG_CACHE_TTL_SEC: z.coerce.number().int().min(0).default(30),
  AUDIT_MCP_ENABLED: bool.default("true"),
  AUDIT_MCP_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  AUDIT_MCP_MAX_RESULT_CHARS: z.coerce.number().int().min(1000).default(100_000),
  AUDIT_MCP_DISCOVERY_WINDOW_DAYS: z.coerce.number().int().min(1).default(90),
  AUDIT_MCP_DEFAULT_LIMIT: z.coerce.number().int().min(1).max(100).default(25),
  AUDIT_LOG_LEVEL: z.string().default("info"),
});

export type Config = z.infer<typeof schema> & { roles: Set<string> };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  const roles = new Set(parsed.AUDIT_ROLES.split(",").map((s) => s.trim()).filter(Boolean));
  for (const r of roles) {
    if (r !== "api" && r !== "maintenance") throw new Error(`Unknown role: ${r}`);
  }
  return { ...parsed, roles };
}
