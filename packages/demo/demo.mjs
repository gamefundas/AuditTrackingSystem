// Portable demo: runs Postgres, the audit service and the simulator + dashboard with Node only.
// Postgres comes from the `embedded-postgres` npm package (real PostgreSQL 16 binaries for Windows, macOS and
// Linux, x64 and arm64), so there is nothing to install besides Node and pnpm, and no Docker.
//
//   pnpm demo                         build everything, then start (first run: init + seed, ~1 minute)
//   SIM_RESEED=false pnpm demo        keep yesterday's data instead of reseeding
//   pnpm demo:reset                   delete the demo database folder (.demo/) and start clean next time
//
// Data lives in <repo>/.demo/pgdata (git-ignored). Ports: Postgres 55433, audit API 8080, dashboard 4000,
// simulated LMS 4101; override with DEMO_PG_PORT, DEMO_AUDIT_PORT, DEMO_DASHBOARD_PORT, DEMO_LMS_PORT.
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const env = process.env;
const num = (v, d) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
const ports = {
  pg: num(env.DEMO_PG_PORT, 55433),
  audit: num(env.DEMO_AUDIT_PORT, 8080),
  dashboard: num(env.DEMO_DASHBOARD_PORT, 4000),
  lms: num(env.DEMO_LMS_PORT, 4101),
};
const dataDir = env.DEMO_DATA_DIR ?? path.join(root, ".demo", "pgdata");
const pgUrl = (db) => `postgres://postgres:postgres@127.0.0.1:${ports.pg}/${db}`;
const log = (msg) => console.log(`[demo] ${msg}`);

// Development-only keys, the same ones docker-compose uses. Never use these outside a local demo.
const API_KEYS = JSON.stringify([
  { name: "simulator", key: "sim-writer-key-0123456789", tenants: ["compliance"], scopes: ["write", "read", "admin"] },
  { name: "dashboard", key: "sim-reader-key-0123456789", tenants: ["compliance"], scopes: ["read"] },
  { name: "dashboard-admin", key: "sim-auditor-key-0123456789", tenants: ["compliance"], scopes: ["read", "audit-admin"] },
]);

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

for (const [what, file] of [["audit service", "packages/audit-service/dist/main.js"], ["simulator", "packages/simulator/dist/main.js"]]) {
  if (!existsSync(path.join(root, file))) {
    console.error(`[demo] The ${what} isn't built (${file} is missing). Run "pnpm demo" from the repository root, which builds first.`);
    process.exit(1);
  }
}
const busy = [];
for (const [name, port] of Object.entries(ports)) if (!(await portFree(port))) busy.push(`${name} ${port}`);
if (busy.length) {
  console.error(`[demo] Port(s) already in use: ${busy.join(", ")}. Stop whatever uses them (for example the Docker stack:` +
    ` "docker compose down"), or pick others with DEMO_PG_PORT / DEMO_AUDIT_PORT / DEMO_DASHBOARD_PORT / DEMO_LMS_PORT.`);
  process.exit(1);
}

// Postgres refuses to run as root; on Linux as root (containers, CI) the package runs it as a "postgres" user.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const pg = new EmbeddedPostgres({
  databaseDir: dataDir, port: ports.pg, user: "postgres", password: "postgres", persistent: true,
  createPostgresUser: isRoot,
  // Force UTF-8: otherwise initdb takes the OS code page (WIN1252 on Windows) and seeding non-Latin text fails (22P05).
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
  postgresFlags: ["-c", "synchronous_commit=off", "-c", "max_connections=200"],
  onLog: (m) => { if (env.DEMO_VERBOSE) process.stdout.write(`[postgres] ${m}`); },
  onError: (m) => { if (env.DEMO_VERBOSE) process.stderr.write(`[postgres] ${m}`); },
});

const firstRun = !existsSync(path.join(dataDir, "PG_VERSION"));
if (firstRun) {
  log(`creating a local database in ${dataDir} (first run only)`);
  await pg.initialise();
}
try {
  await pg.start();
} catch (e) {
  console.error(`[demo] Postgres didn't start: ${e?.message ?? e}`);
  if (existsSync(path.join(dataDir, "postmaster.pid"))) {
    console.error(`[demo] A previous run may not have shut down cleanly. If no other demo is running, delete ${path.join(dataDir, "postmaster.pid")} and try again.`);
  }
  process.exit(1);
}
log(`Postgres 16 running on 127.0.0.1:${ports.pg}`);

const admin = postgres(pgUrl("postgres"), { max: 1, onnotice: () => {} });
const existing = new Set((await admin`SELECT datname FROM pg_database`).map((r) => r.datname));
for (const db of ["audit", "compliance", "lms"]) if (!existing.has(db)) await admin.unsafe(`CREATE DATABASE ${db}`);
await admin.end();

const children = [];
let stopping = false;
function start(name, cwd, args, extraEnv) {
  const p = spawn(process.execPath, args, { cwd: path.join(root, cwd), env: { ...env, ...extraEnv }, stdio: "inherit" });
  p.on("exit", (code, signal) => {
    if (!stopping) { log(`${name} stopped (${signal ?? `exit ${code}`}); shutting down`); void shutdown(code || 1); }
  });
  children.push(p);
  return p;
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  log("stopping...");
  await Promise.all(children.map((c) => new Promise((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) return resolve();
    c.once("exit", resolve);
    c.kill("SIGTERM");
    setTimeout(() => { c.kill("SIGKILL"); resolve(); }, 8000).unref();
  })));
  await pg.stop().catch(() => {});
  log("stopped. Data is kept in .demo/ (pnpm demo:reset deletes it).");
  process.exit(code);
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => void shutdown(0));

start("audit service", "packages/audit-service", ["dist/main.js"], {
  AUDIT_DATABASE_URL: pgUrl("audit"), AUDIT_API_KEYS: API_KEYS, AUDIT_ROLES: "api,maintenance",
  AUDIT_PORT: String(ports.audit), AUDIT_HOST: "127.0.0.1", AUDIT_MIGRATE_ON_START: "true", AUDIT_DB_POOL_MAX: "20",
  AUDIT_LOG_LEVEL: env.AUDIT_LOG_LEVEL ?? "warn",
});

// The same entrypoint the Docker image uses: wait for the audit service, reseed (unless SIM_RESEED=false), clear the
// audit trail to match, then run the simulator and dashboard.
start("simulator", "packages/simulator", ["scripts/docker-start.mjs"], {
  SIM_COMPLIANCE_DB_URL: pgUrl("compliance"), SIM_LMS_DB_URL: pgUrl("lms"), SIM_AUDIT_DB_URL: pgUrl("audit"),
  SIM_AUDIT_URL: `http://127.0.0.1:${ports.audit}`,
  SIM_AUDIT_WRITE_KEY: "sim-writer-key-0123456789", SIM_AUDIT_READ_KEY: "sim-reader-key-0123456789",
  SIM_AUDIT_ADMIN_KEY: "sim-auditor-key-0123456789",
  SIM_DASHBOARD_PORT: String(ports.dashboard), SIM_LMS_PORT: String(ports.lms),
  SIM_RESEED: env.SIM_RESEED ?? "true",
});
log(`starting the audit service (http://localhost:${ports.audit}) and the simulator; the dashboard will be at http://localhost:${ports.dashboard}`);
