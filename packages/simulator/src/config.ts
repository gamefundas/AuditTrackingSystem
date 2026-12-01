export interface SimConfig {
  scale: number;            // 1 = ~250,000 employees
  speed: number;            // simulated seconds per wall second
  simDate: string;          // YYYY-MM-DD, the first simulated day (UTC)
  simTime: string;          // HH:MM UTC the clock starts at on that day
  complianceUrl: string;
  lmsUrl: string;
  auditUrl: string;
  auditWriteKey: string;
  auditReadKey: string;
  /** Key with the audit-admin scope: lets the dashboard flag events invalid. Empty disables the admin panel. */
  auditAdminKey?: string;
  tenant: string;
  dashboardPort: number;
  lmsPort: number;
  auditConcurrency: number;
  anthropicApiKey?: string;
  anthropicModel: string;
  /** Stop after this many simulated days (0 = run until stopped). */
  days: number;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

export function loadSimConfig(env: NodeJS.ProcessEnv = process.env): SimConfig {
  return {
    scale: num(env.SIM_SCALE, 0.1),
    speed: num(env.SIM_SPEED, 144),
    simDate: env.SIM_DATE ?? "2026-10-19",
    simTime: env.SIM_TIME ?? "00:00",
    complianceUrl: env.SIM_COMPLIANCE_DB_URL ?? "postgres://postgres@127.0.0.1:55432/compliance",
    lmsUrl: env.SIM_LMS_DB_URL ?? "postgres://postgres@127.0.0.1:55432/lms",
    auditUrl: env.SIM_AUDIT_URL ?? "http://127.0.0.1:8080",
    auditWriteKey: env.SIM_AUDIT_WRITE_KEY ?? "sim-writer-key-0123456789",
    auditReadKey: env.SIM_AUDIT_READ_KEY ?? "sim-reader-key-0123456789",
    auditAdminKey: env.SIM_AUDIT_ADMIN_KEY === undefined ? "sim-auditor-key-0123456789" : env.SIM_AUDIT_ADMIN_KEY || undefined,
    tenant: env.SIM_TENANT ?? "compliance",
    dashboardPort: num(env.SIM_DASHBOARD_PORT, 4000),
    lmsPort: num(env.SIM_LMS_PORT, 4101),
    auditConcurrency: num(env.SIM_AUDIT_CONCURRENCY, 24),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    anthropicModel: env.SIM_ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
    days: num(env.SIM_DAYS, 0),
  };
}
