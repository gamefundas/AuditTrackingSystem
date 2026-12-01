import Fastify, { type FastifyReply } from "fastify";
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

  // ---- audit admin: flag events invalid / reinstate them (REST, with the audit-admin key). ----
  // The key stays on the server. NOTE: this dashboard has no login, so anyone who can open it can use these.
  const adminKey = sim.cfg.auditAdminKey;
  const audit = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const r = await fetch(new URL(path, sim.cfg.auditUrl), {
      method, headers: { authorization: `Bearer ${adminKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const relay = async (reply: FastifyReply, p: Promise<{ status: number; body: unknown }>) => {
    if (!adminKey) return reply.status(404).send({ error: { message: "audit admin is not configured (SIM_AUDIT_ADMIN_KEY)" } });
    try { const r = await p; return reply.status(r.status).send(r.body); }
    catch (e) { return reply.status(502).send({ error: { message: (e as Error).message } }); }
  };
  app.get("/api/admin/status", async () => ({ enabled: !!adminKey }));
  app.get("/api/admin/invalid", (_req, reply) => relay(reply, audit("GET", "/v1/admin/invalid-events?limit=50")));
  app.get("/api/admin/flags", (_req, reply) => relay(reply, audit("GET", "/v1/admin/flags?limit=50")));
  app.get("/api/admin/verify", (_req, reply) => relay(reply, audit("GET", "/v1/admin/flags/verify")));
  app.post("/api/admin/flag", (req, reply) => {
    const b = (req.body ?? {}) as { eventId?: string; action?: string; reason?: string; ticket?: string; onBehalfOf?: string };
    if (!b.eventId || !/^[0-9a-f-]{36}$/i.test(b.eventId) || (b.action !== "invalidate" && b.action !== "reinstate")) {
      return reply.status(400).send({ error: { message: "eventId and action (invalidate|reinstate) required" } });
    }
    return relay(reply, audit("POST", `/v1/admin/events/${b.eventId}/${b.action}`, { reason: b.reason ?? "", ticket: b.ticket || undefined, onBehalfOf: b.onBehalfOf || undefined }));
  });

  await app.listen({ port: sim.cfg.dashboardPort, host: "0.0.0.0" });
  return { close: () => app.close(), url: `http://localhost:${sim.cfg.dashboardPort}` };
}
