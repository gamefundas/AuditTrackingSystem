import { loadSimConfig } from "./config.js";
import { Simulation } from "./sim.js";
import { startDashboard } from "./dashboard/server.js";

const cfg = loadSimConfig();
const sim = new Simulation(cfg);
await sim.start();
const dash = await startDashboard(sim);
console.log(`simulation running: day ${cfg.simDate}, speed ${cfg.speed}x, dashboard http://localhost:${cfg.dashboardPort}`);
const stop = async () => { console.log("stopping…"); await dash.close(); await sim.stop(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
