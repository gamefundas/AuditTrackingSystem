import { readFileSync } from "node:fs";
import { z } from "zod";

// Secrets never live in the config file itself: point at an environment variable (…Env) instead,
// which Kubernetes fills from a Secret. Literal values are accepted for local development.
const SourceSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, "name: letters, digits, _ . - only"),
    databaseUrl: z.string().optional(),
    databaseUrlEnv: z.string().optional(),
    /** Outbox table, optionally schema-qualified. Qualify it when several sources share one database. */
    table: z.string().default("audit_outbox"),
    /** Tenant for rows that do not carry one. */
    tenantId: z.string().optional(),
    /** Recorded as the audit event's `source`; defaults to `outbox:<name>`. */
    source: z.string().optional(),
    batchSize: z.number().int().min(1).max(1000).default(50),
    idleDelayMs: z.number().int().min(10).default(500),
    errorDelayMs: z.number().int().min(10).default(2000),
    purgeDoneAfterHours: z.number().int().min(1).default(24),
    poolMax: z.number().int().min(1).max(20).default(2),
    /** false behind a transaction-mode pooler without prepared-statement support. */
    prepare: z.boolean().default(true),
  })
  .refine((s) => s.databaseUrl || s.databaseUrlEnv, { message: "databaseUrl or databaseUrlEnv is required" });

const ConfigSchema = z.object({
  audit: z
    .object({
      url: z.string().url(),
      apiKey: z.string().optional(),
      apiKeyEnv: z.string().optional(),
      timeoutMs: z.number().int().min(100).default(10_000),
      maxRetries: z.number().int().min(0).max(10).default(4),
    })
    .refine((a) => a.apiKey || a.apiKeyEnv, { message: "audit.apiKey or audit.apiKeyEnv is required" }),
  host: z.string().default("0.0.0.0"),
  port: z.number().int().min(0).max(65535).default(8081),
  purgeIntervalMinutes: z.number().int().min(1).default(60),
  sources: z.array(SourceSchema).min(1),
});

export type SourceConfig = z.infer<typeof SourceSchema> & { databaseUrl: string };
export type RelayConfig = Omit<z.infer<typeof ConfigSchema>, "sources" | "audit"> & {
  audit: z.infer<typeof ConfigSchema>["audit"] & { apiKey: string };
  sources: SourceConfig[];
};

/** Parses and validates a relay config object, resolving `…Env` references against `env`. */
export function parseRelayConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const r = ConfigSchema.safeParse(raw);
  if (!r.success) {
    throw new Error("invalid relay config: " + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  const fromEnv = (name: string, what: string) => {
    const v = env[name];
    if (!v) throw new Error(`invalid relay config: ${what} refers to environment variable ${name}, which is not set`);
    return v;
  };
  const c = r.data;
  const names = new Set<string>();
  for (const s of c.sources) {
    if (names.has(s.name)) throw new Error(`invalid relay config: duplicate source name "${s.name}"`);
    names.add(s.name);
  }
  return {
    ...c,
    audit: { ...c.audit, apiKey: c.audit.apiKey ?? fromEnv(c.audit.apiKeyEnv!, "audit.apiKeyEnv") },
    sources: c.sources.map((s) => ({ ...s, databaseUrl: s.databaseUrl ?? fromEnv(s.databaseUrlEnv!, `sources.${s.name}.databaseUrlEnv`) })),
  };
}

/** Reads the config from RELAY_CONFIG_FILE (a JSON file) or RELAY_CONFIG (inline JSON). */
export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  let text: string;
  if (env.RELAY_CONFIG_FILE) text = readFileSync(env.RELAY_CONFIG_FILE, "utf8");
  else if (env.RELAY_CONFIG) text = env.RELAY_CONFIG;
  else throw new Error("set RELAY_CONFIG_FILE (path to a JSON file) or RELAY_CONFIG (inline JSON)");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`relay config is not valid JSON: ${(e as Error).message}`);
  }
  return parseRelayConfig(raw, env);
}
