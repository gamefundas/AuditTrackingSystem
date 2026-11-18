import Fastify from "fastify";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Simulation } from "../sim.js";
import { AuditMcp } from "./mcp-client.js";
import { ask } from "./ask.js";

const here = dirname(fileURLToPath(import.meta.url));

export function buildState(sim: Simulation) {
  const m = sim.metrics;
  const now = sim.clock.now();
  return {
    clock: { simNow: now.toISOString(), dayIndex: sim.dayIndex, speed: sim.clock.speed, paused: sim.clock.isPaused, finished: sim.finished, minuteOfDay: now.getUTCHours() * 60 + now.getUTCMinutes() },
    scale: { scale: sim.cfg.scale, tenant: sim.cfg.tenant },
    stats: m.gauges.stats ?? null,
    counters: m.counters,
    series: m.series,
    feeds: m.feeds,
    sink: sim.sink.snapshot(),
  };
}

export async function startDashboard(sim: Simulation): Promise<{ close(): Promise<void>; url: string }> {
  const app = Fastify({ logger: false });
  const mcp = new AuditMcp(sim.cfg.auditUrl, sim.cfg.auditReadKey);
  const page = () => readFile(join(here, "..", "public", "index.html"), "utf8");

  app.get("/", async (_req, reply) => reply.type("text/html").send(await page()));
  app.get("/api/state", async () => buildState(sim));
  app.get("/api/stream", (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
    const send = () => reply.raw.write(`data: ${JSON.stringify(buildState(sim))}\n\n`);
    send();
    const t = setInterval(send, 1000);
    req.raw.on("close", () => clearInterval(t));
  });
  app.post("/api/control", async (req) => {
    const b = req.body as { speed?: number; paused?: boolean };
    if (typeof b.speed === "number" && b.speed >= 1 && b.speed <= 5000) {
      sim.clock.setSpeed(b.speed);
    }
    if (typeof b.paused === "boolean" && !sim.finished) b.paused ? sim.clock.pause() : sim.clock.resume();
    return { ok: true, speed: sim.clock.speed, paused: sim.clock.isPaused };
  });

  let mixCache: { at: number; rows: { n: string; v: number }[] } | null = null;
  app.get("/api/mix", async () => {
    if (mixCache && Date.now() - mixCache.at < 60_000) return mixCache.rows;
    const sql = sim.sql;
    const [sl, rg, lv] = await Promise.all([
      sql`SELECT service_line AS n, count(*)::int AS v FROM employee GROUP BY 1 ORDER BY 2 DESC`,
      sql`SELECT region AS n, count(*)::int AS v FROM employee GROUP BY 1 ORDER BY 2 DESC`,
      sql`SELECT CASE WHEN level <= 2 THEN 'Professional staff' WHEN level <= 4 THEN 'Managers' ELSE 'Leadership' END AS n, count(*)::int AS v FROM employee GROUP BY 1 ORDER BY 2 DESC`,
    ]);
    const rows = [...sl, ...rg.map((r) => ({ n: `Region: ${r.n}`, v: r.v })), ...lv].map((r) => ({ n: r.n as string, v: r.v as number }));
    mixCache = { at: Date.now(), rows };
    return rows;
  });

  app.get("/api/mcp/tools", async () => ({ tools: await mcp.tools().catch(() => []), instructions: mcp.instructions }));
  app.post("/api/mcp/call", async (req) => {
    const b = req.body as { name: string; args?: Record<string, unknown> };
    return mcp.call(b.name, b.args ?? {});
  });
  app.post("/api/ask", async (req, reply) => {
    const b = req.body as { question?: string };
    if (!b.question?.trim()) return reply.status(400).send({ error: "question required" });
    try {
      return await ask(b.question, { mcp, apiKey: sim.cfg.anthropicApiKey, model: sim.cfg.anthropicModel, simNow: () => sim.clock.now().toISOString() });
    } catch (e) {
      return reply.status((e as { status?: number }).status ?? 500).send({ error: (e as Error).message });
    }
  });

  await app.listen({ port: sim.cfg.dashboardPort, host: "0.0.0.0" });
  return { close: () => app.close(), url: `http://localhost:${sim.cfg.dashboardPort}` };
}
