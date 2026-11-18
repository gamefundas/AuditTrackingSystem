import { loadSimConfig } from "./config.js";
import { Simulation } from "./sim.js";

/** Runs the simulation without the dashboard and prints a summary every few seconds. Useful for CI and calibration. */
const cfg = loadSimConfig();
const sim = new Simulation(cfg);
await sim.start();
const t0 = Date.now();
const timer = setInterval(() => {
  const c = sim.metrics.counters; const a = sim.sink.snapshot();
  console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] sim ${sim.clock.now().toISOString().slice(0, 16)} lms=${c["lms.events"] ?? 0} done=${c["items.completed"] ?? 0} polls=${c["completion.polls"] ?? 0} notif=${["LAUNCH", "REMINDER", "COMPLETION", "ESCALATION_1", "ESCALATION_2", "ESCALATION_3"].map((k) => c[`notif.${k}`] ?? 0).join("/")} audit(created=${a.created} skipped=${a.unchanged} err=${a.errors} q=${a.queued} ${a.perSecond}/s p95=${a.p95}ms)`);
  if (sim.finished) { clearInterval(timer); void sim.stop().then(() => process.exit(0)); }
}, 5000);
process.on("SIGINT", () => void sim.stop().then(() => process.exit(0)));
