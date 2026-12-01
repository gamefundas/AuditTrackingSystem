// Container entrypoint for the docker-compose stack: wait for the audit service, reseed the simulated firm, clear the
// audit trail so it matches the fresh seed, then run the simulator + dashboard. Set SIM_RESEED=false to keep the
// existing data across restarts (the sim then resumes on top of whatever state the databases hold).
import { spawn } from "node:child_process";
import postgres from "postgres";

const auditUrl = process.env.SIM_AUDIT_URL ?? "http://127.0.0.1:8080";
const auditDb = process.env.SIM_AUDIT_DB_URL;
const reseed = (process.env.SIM_RESEED ?? "true") !== "false";

const run = (args) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, args, { stdio: "inherit" });
  p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${args.join(" ")} exited with ${code}`))));
});

for (let i = 0; ; i++) {
  try { if ((await fetch(`${auditUrl}/readyz`)).ok) break; } catch {}
  if (i === 90) throw new Error(`audit service not ready at ${auditUrl}`);
  if (i % 10 === 0) console.log(`waiting for audit service at ${auditUrl} ...`);
  await new Promise((r) => setTimeout(r, 1000));
}

if (reseed) {
  console.log(`seeding simulated firm (SIM_SCALE=${process.env.SIM_SCALE ?? "0.1"})`);
  await run(["dist/seed-cli.js"]);
  if (auditDb) {
    const sql = postgres(auditDb, { max: 1, onnotice: () => {} });
    await sql`TRUNCATE audit_event, entity_head, access_log, event_flag`;
    await sql.end();
    console.log("audit trail cleared to match the new seed");
  }
}

const sim = spawn(process.execPath, ["dist/main.js"], { stdio: "inherit" });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => sim.kill(s));
sim.on("exit", (code) => process.exit(code ?? 0));
