import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestDb, PREPARE, TEST_URL, type TestDb } from "../../audit-service/test/helpers.js";
import { buildServer } from "../../audit-service/src/api/server.js";
import { AuditOutbox, outboxDdl } from "../../audit-client/src/postgres-outbox.js";
import { parseRelayConfig, type RelayConfig } from "../src/config.js";
import { RelayService } from "../src/service.js";
import { createHttpServer } from "../src/http.js";

// Topology under test: two "client databases" (schemas s1, s2 of the test database, each with its own
// outbox) -> standalone RelayService -> real audit service over HTTP -> audit store (its own schema).
const here = path.dirname(fileURLToPath(import.meta.url));
const KEY = "key-writer-a-0123456789";
let t: TestDb;
let app: FastifyInstance;
let auditUrl: string;
const tag = randomBytes(4).toString("hex");
const s1 = `rs1_${tag}`, s2 = `rs2_${tag}`;
let db1: postgres.Sql, db2: postgres.Sql;
const quiet = () => {};

const config = (sources: Record<string, unknown>[], extra: Record<string, unknown> = {}): RelayConfig =>
  parseRelayConfig({ audit: { url: auditUrl, apiKey: KEY, maxRetries: 1, timeoutMs: 5000 }, port: 0, sources, ...extra }, {});
const src = (name: string, schema: string, extra: Record<string, unknown> = {}) =>
  ({ name, databaseUrl: TEST_URL, table: `${schema}.audit_outbox`, tenantId: "tenantA", idleDelayMs: 20, errorDelayMs: 50, prepare: PREPARE, ...extra });

async function until(cond: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("condition not met in time");
}
const pending = async (db: postgres.Sql, schema: string) =>
  (await db.unsafe(`SELECT count(*)::int AS n FROM ${schema}.audit_outbox WHERE status = 'pending'`))[0]!.n as number;
const versions = async (type: string, id: string) =>
  (await app.inject({ method: "GET", url: `/v1/entities/${type}/${id}/versions?includeDelta=true&limit=500`, headers: { authorization: `Bearer ${KEY}` } })).json().items as Record<string, unknown>[];
const state = async (type: string, id: string) =>
  (await app.inject({ method: "GET", url: `/v1/entities/${type}/${id}`, headers: { authorization: `Bearer ${KEY}` } })).json().state;

beforeAll(async () => {
  t = await createTestDb();
  app = buildServer({ sql: t.sql, cfg: t.cfg });
  await app.listen({ host: "127.0.0.1", port: 0 });
  auditUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const admin = postgres(TEST_URL, { max: 1, onnotice: quiet });
  for (const s of [s1, s2]) await admin.unsafe(`CREATE SCHEMA ${s}`);
  await admin.end();
  db1 = postgres(TEST_URL, { max: 4, prepare: PREPARE, onnotice: quiet, connection: { search_path: s1 } });
  db2 = postgres(TEST_URL, { max: 4, prepare: PREPARE, onnotice: quiet, connection: { search_path: s2 } });
  const outboxSql = await readFile(path.resolve(here, "../../../docs/outbox.sql"), "utf8");
  for (const db of [db1, db2]) {
    await db.unsafe(outboxDdl("audit_outbox"));
    await db.unsafe(outboxSql); // audit_outbox_add() + the example procedure, per "database"
    await db`CREATE TABLE course (code text PRIMARY KEY, title text NOT NULL, due_days int NOT NULL)`;
  }
});

afterAll(async () => {
  for (const db of [db1, db2]) await db.end({ timeout: 5 });
  const admin = postgres(TEST_URL, { max: 1, onnotice: quiet });
  for (const s of [s1, s2]) await admin.unsafe(`DROP SCHEMA ${s} CASCADE`);
  await admin.end();
  await app.close();
  await t.drop();
});

describe("AuditOutbox.enqueue", () => {
  it("commits the audit row with the business change, and a rollback leaves neither", async () => {
    const outbox = new AuditOutbox({ tenantId: "tenantA" });
    await db1.begin(async (tx) => {
      await tx`INSERT INTO course VALUES ('RB-1', 'Rollback test', 30)`;
      await outbox.enqueue(tx, { entityType: "course", entityId: "RB-1", payload: { code: "RB-1", due_days: 30 } });
      throw new Error("boom");
    }).catch(() => {});
    expect(await db1`SELECT 1 FROM course WHERE code = 'RB-1'`).toHaveLength(0);
    expect(await db1`SELECT 1 FROM audit_outbox WHERE entity_id = 'RB-1'`).toHaveLength(0);
  });

  it("rejects a payload that is not a JSON object before touching the database", async () => {
    await expect(new AuditOutbox().enqueue(db1, { entityType: "x", entityId: "1", payload: [1, 2] as never })).rejects.toThrow(/JSON object/);
  });
});

describe("RelayService", () => {
  it("delivers from several databases in order, with actor and correlation, from enqueue() and from a procedure", async () => {
    const outbox = new AuditOutbox({ tenantId: "tenantA" });
    for (const due of [30, 45, 60]) {
      await db1.begin(async (tx) => {
        await tx`INSERT INTO course VALUES ('ETH-1', 'Ethics', ${due}) ON CONFLICT (code) DO UPDATE SET due_days = EXCLUDED.due_days`;
        const [row] = await tx`SELECT to_jsonb(c) AS j FROM course c WHERE code = 'ETH-1'`;
        await outbox.enqueue(tx, {
          entityType: "course", entityId: "ETH-1", payload: row!.j, action: due === 30 ? "CREATED" : "DUE_DATE_EXTENDED",
          actor: { id: "ADM-001", name: "Ada", type: "USER" }, correlationId: "req-42", reason: `due in ${due} days`,
        });
      });
    }
    await db2`INSERT INTO example_policy (id, name) VALUES (7, 'Retention')`;
    await db2.begin(async (tx) => {
      await tx`SELECT set_config('app.audit_actor_id', 'svc-batch', true), set_config('app.audit_actor_type', 'SERVICE', true), set_config('app.audit_tenant', 'tenantA', true)`;
      await tx`CALL example_approve_policy(7)`;
    });

    const svc = new RelayService(config([src("db-one", s1), src("db-two", s2)]), { logger: quiet });
    svc.start();
    try {
      await until(async () => (await pending(db1, s1)) === 0 && (await pending(db2, s2)) === 0);
      const v = (await versions("course", "ETH-1")).sort((x, y) => (x.version as number) - (y.version as number));
      expect(v.map((x) => [x.version, x.action])).toEqual([[1, "CREATED"], [2, "DUE_DATE_EXTENDED"], [3, "DUE_DATE_EXTENDED"]]);
      expect(v[2]).toMatchObject({ actorId: "ADM-001", actorName: "Ada", actorType: "USER", correlationId: "req-42", reason: "due in 60 days", source: "outbox:db-one" });
      expect(await state("course", "ETH-1")).toEqual({ code: "ETH-1", title: "Ethics", due_days: 60 });
      const p = await versions("policy", "7");
      expect(p[0]).toMatchObject({ action: "APPROVE", actorId: "svc-batch", actorType: "SERVICE", source: "outbox:db-two" });
      const st = await svc.status();
      expect(st.sources.find((s) => s.name === "db-one")).toMatchObject({ delivered: 3, deadLettered: 0, reachable: true, pending: 0 });
      expect(st.sources.find((s) => s.name === "db-two")).toMatchObject({ delivered: 1, reachable: true, pending: 0 });
    } finally {
      await svc.stop();
    }
  });

  it("two replicas running at once deliver every row exactly once, in order per entity", async () => {
    const outbox = new AuditOutbox({ tenantId: "tenantA" });
    for (let step = 1; step <= 10; step++) {
      await db1.begin(async (tx) => {
        for (let e = 0; e < 20; e++) await outbox.enqueue(tx, { entityType: "rep", entityId: `E${e}`, payload: { step } });
      });
    }
    const a = new RelayService(config([src("r", s1, { batchSize: 25 })]), { logger: quiet });
    const b = new RelayService(config([src("r", s1, { batchSize: 25 })]), { logger: quiet });
    a.start(); b.start();
    try {
      await until(async () => (await pending(db1, s1)) === 0);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
    for (let e = 0; e < 20; e++) {
      const v = (await versions("rep", `E${e}`)).sort((x, y) => (x.version as number) - (y.version as number));
      expect(v.map((x) => x.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
    expect((await state("rep", "E7")).step).toBe(10);
    const [{ n }] = await t.sql`SELECT count(*)::int AS n FROM audit_event WHERE entity_type = 'rep'`;
    expect(n).toBe(200);
  });

  it("parks a row the audit service rejects and keeps delivering the rows behind it", async () => {
    await db1.unsafe(`INSERT INTO audit_outbox (tenant_id, entity_type, entity_id, payload) VALUES ('tenantA', 'bad', 'B1', '[1,2,3]'::jsonb)`);
    await new AuditOutbox({ tenantId: "tenantA" }).enqueue(db1, { entityType: "good", entityId: "G1", payload: { ok: true } });
    const svc = new RelayService(config([src("p", s1)]), { logger: quiet });
    svc.start();
    try {
      await until(async () => (await pending(db1, s1)) === 0);
      const [bad] = await db1`SELECT status, last_error FROM audit_outbox WHERE entity_id = 'B1'`;
      expect(bad).toMatchObject({ status: "failed" });
      expect(bad!.last_error).toMatch(/^400 /);
      expect(await state("good", "G1")).toEqual({ ok: true });
      expect((await svc.status()).sources[0]).toMatchObject({ deadLettered: 1, delivered: 1, failed: 1 });
    } finally {
      await svc.stop();
    }
  });

  it("pauses on a wrong API key instead of parking rows, and resumes once the key is fixed", async () => {
    await new AuditOutbox({ tenantId: "tenantA" }).enqueue(db1, { entityType: "keyed", entityId: "K1", payload: { n: 1 } });
    await new AuditOutbox({ tenantId: "tenantA" }).enqueue(db1, { entityType: "keyed", entityId: "K2", payload: { n: 2 } });
    const cfg = config([src("k", s1)]);
    cfg.audit.apiKey = "not-a-valid-key-0123456789";
    const svc = new RelayService(cfg, { logger: quiet });
    svc.start();
    try {
      await until(async () => (await svc.status()).sources[0]!.errors >= 2); // several rounds, errorDelayMs apart
      const st = (await svc.status()).sources[0]!;
      expect(st).toMatchObject({ delivered: 0, deadLettered: 0, pending: 2 });
      expect(st.lastError?.message).toMatch(/^401 unauthorized/);
      expect((await db1`SELECT count(*)::int AS n FROM audit_outbox WHERE status = 'failed' AND entity_type = 'keyed'`)[0]!.n).toBe(0);

      cfg.audit.apiKey = KEY; // the client reads the key on every attempt
      await until(async () => (await pending(db1, s1)) === 0);
      expect(await state("keyed", "K1")).toEqual({ n: 1 });
      expect(await state("keyed", "K2")).toEqual({ n: 2 });
      expect((await svc.status()).sources[0]).toMatchObject({ delivered: 2, deadLettered: 0 });
    } finally {
      await svc.stop();
    }
  });

  it("an unreachable database does not hold up the others, and shows up in status", async () => {
    await new AuditOutbox({ tenantId: "tenantA" }).enqueue(db1, { entityType: "live", entityId: "L1", payload: { v: 1 } });
    const svc = new RelayService(config([
      { name: "down", databaseUrl: "postgres://postgres@127.0.0.1:1/nowhere", tenantId: "tenantA", idleDelayMs: 20, errorDelayMs: 50 },
      src("up", s1),
    ]), { logger: quiet });
    svc.start();
    try {
      await until(async () => (await pending(db1, s1)) === 0);
      expect(await state("live", "L1")).toEqual({ v: 1 });
      await until(async () => ((await svc.status()).sources[0]!.errors > 0));
      const [down, up] = (await svc.status()).sources;
      expect(down).toMatchObject({ name: "down", reachable: false, pending: null, delivered: 0 });
      expect(down!.lastError?.message).toBeTruthy();
      expect(up).toMatchObject({ name: "up", reachable: true });
    } finally {
      await svc.stop();
    }
  });

  it("serves /healthz, /readyz and /status over HTTP", async () => {
    const svc = new RelayService(config([src("h", s1)]), { logger: quiet });
    const server = createHttpServer(svc);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/readyz`)).status).toBe(503);
      svc.start();
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
      const body = await (await fetch(`${base}/status`)).json();
      expect(body).toMatchObject({ started: true, sources: [{ name: "h", reachable: true }] });
      expect((await fetch(`${base}/nope`)).status).toBe(404);
    } finally {
      server.close();
      await svc.stop();
    }
  });
});

describe("config", () => {
  const base = { audit: { url: "http://audit:8080", apiKeyEnv: "AUDIT_KEY" }, sources: [{ name: "a", databaseUrlEnv: "A_DB" }] };
  it("resolves secrets from environment variables and applies defaults", () => {
    const c = parseRelayConfig(base, { AUDIT_KEY: "k-123", A_DB: "postgres://x/y" });
    expect(c.audit.apiKey).toBe("k-123");
    expect(c.sources[0]).toMatchObject({ databaseUrl: "postgres://x/y", table: "audit_outbox", batchSize: 50, idleDelayMs: 500 });
  });
  it("names the missing variable, rejects duplicates and bad shapes", () => {
    expect(() => parseRelayConfig(base, { AUDIT_KEY: "k" })).toThrow(/A_DB/);
    expect(() => parseRelayConfig({ ...base, sources: [base.sources[0], base.sources[0]] }, { AUDIT_KEY: "k", A_DB: "u" })).toThrow(/duplicate/);
    expect(() => parseRelayConfig({ audit: { url: "not a url", apiKey: "k" }, sources: [] }, {})).toThrow(/audit.url|sources/);
  });
});
