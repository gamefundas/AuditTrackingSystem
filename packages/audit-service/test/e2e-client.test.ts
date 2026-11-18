import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestDb, PREPARE, TEST_URL, type TestDb } from "./helpers.js";
import { buildServer } from "../src/api/server.js";
import { AuditClient, OutboxRelay } from "../../audit-client/src/index.js";
import { PostgresOutboxStore, outboxDdl } from "../../audit-client/src/postgres-outbox.js";
import { randomBytes } from "node:crypto";

// Simulates the real topology: audit store (schema A) and a client service DB (schema B), linked only over HTTP.
let t: TestDb;
let app: FastifyInstance;
let baseUrl: string;
let clientSql: postgres.Sql;
let clientSchema: string;
let failNext = 0;

const here = path.dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  t = await createTestDb();
  app = buildServer({ sql: t.sql, cfg: t.cfg });
  await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

  clientSchema = "c_" + randomBytes(5).toString("hex");
  const admin = postgres(TEST_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE SCHEMA ${clientSchema}`);
  await admin.end();
  clientSql = postgres(TEST_URL, { max: 4, prepare: PREPARE, onnotice: () => {}, connection: { search_path: clientSchema } });
  await clientSql.unsafe(outboxDdl("audit_outbox"));
  await clientSql.unsafe(await readFile(path.resolve(here, "../../../docs/outbox.sql"), "utf8"));
});
afterAll(async () => {
  await clientSql.end({ timeout: 5 });
  const admin = postgres(TEST_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA ${clientSchema} CASCADE`);
  await admin.end();
  await app.close();
  await t.drop();
});

const mkClient = () =>
  new AuditClient({
    baseUrl, getToken: () => "key-writer-a-0123456789", sleep: async () => {}, baseDelayMs: 1,
    fetch: (async (url: string, init: RequestInit) => {
      if (failNext > 0) { failNext--; return new Response(JSON.stringify({ error: { code: "unavailable", message: "x" } }), { status: 503 }); }
      return fetch(url, init);
    }) as typeof fetch,
  });

describe("client -> service", () => {
  it("submits and dedupes a replayed idempotent request through the real HTTP API", async () => {
    const c = mkClient();
    const a = await c.submit({ entityType: "doc", entityId: "e1", payload: { a: 1 }, idempotencyKey: "same" });
    const b = await c.submit({ entityType: "doc", entityId: "e1", payload: { a: 1 }, idempotencyKey: "same" });
    expect(a).toMatchObject({ version: 1, saved: true });
    expect(b).toMatchObject({ version: 1, deduplicated: true });
  });

  it("survives transient 503s without creating duplicates", async () => {
    failNext = 2;
    const r = await mkClient().submit({ entityType: "doc", entityId: "e2", payload: { a: 1 } });
    expect(r).toMatchObject({ version: 1, saved: true });
    const n = await t.sql`SELECT count(*)::int AS n FROM audit_event WHERE entity_id = 'e2'`;
    expect(n[0]!.n).toBe(1);
  });
});

describe("stored procedure -> outbox -> relay -> service", () => {
  it("audits a change made inside a stored procedure, with actor, atomically with the business change", async () => {
    await clientSql`INSERT INTO example_policy (id, name) VALUES (42, 'Retention')`;

    await clientSql.begin(async (tx) => {
      await tx`SELECT set_config('app.audit_actor_id', 'u-123', true), set_config('app.audit_actor_name', 'Una', true), set_config('app.audit_tenant', 'tenantA', true)`;
      await tx`CALL example_approve_policy(42)`;
    });
    expect((await clientSql`SELECT status FROM audit_outbox`).map((r) => r.status)).toEqual(["pending"]);

    const relay = new OutboxRelay(new PostgresOutboxStore(clientSql), mkClient());
    expect(await relay.drainOnce()).toBe(1);
    expect((await clientSql`SELECT status, attempts FROM audit_outbox`)[0]).toMatchObject({ status: "done", attempts: 1 });

    const res = await app.inject({ method: "GET", url: "/v1/entities/policy/42/versions?includeDelta=true", headers: { authorization: "Bearer key-writer-a-0123456789" } });
    const item = res.json().items[0];
    expect(item).toMatchObject({ version: 1, action: "APPROVE", actorId: "u-123", actorName: "Una", reason: "approved via stored procedure" });
    const state = (await app.inject({ method: "GET", url: "/v1/entities/policy/42", headers: { authorization: "Bearer key-writer-a-0123456789" } })).json().state;
    expect(state).toEqual({ id: 42, name: "Retention", status: "APPROVED" });
  });

  it("a rolled-back procedure call leaves no audit record", async () => {
    await clientSql`INSERT INTO example_policy (id, name) VALUES (43, 'Other')`;
    await expect(
      clientSql.begin(async (tx) => {
        await tx`CALL example_approve_policy(43)`;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await clientSql`SELECT 1 FROM audit_outbox WHERE entity_id = '43'`).toHaveLength(0);
  });

  it("retries after an outage, preserving order and delivering each row exactly once", async () => {
    for (const n of [1, 2, 3]) {
      await clientSql.begin(async (tx) => {
        await tx`UPDATE example_policy SET name = ${"Retention v" + n} WHERE id = 42`;
        await tx`SELECT audit_outbox_add('policy', '42', (SELECT to_jsonb(p) - 'approved_at' FROM example_policy p WHERE id = 42), 'UPDATE')`;
      });
    }
    // Phase 1: the audit service is unreachable (every call returns 503, no retries so one round is quick).
    const errors: unknown[] = [];
    const downClient = new AuditClient({
      baseUrl, getToken: () => "key-writer-a-0123456789", maxRetries: 0, sleep: async () => {},
      fetch: (async () => new Response("{}", { status: 503 })) as typeof fetch,
    });
    await new OutboxRelay(new PostgresOutboxStore(clientSql), downClient, { onError: (e) => errors.push(e) }).drainOnce();
    expect(errors).toHaveLength(1); // stopped at the first failure
    expect((await clientSql`SELECT count(*)::int AS n FROM audit_outbox WHERE status = 'pending'`)[0]!.n).toBe(3);

    // Phase 2: the service is back; rows are delivered in order.
    await new OutboxRelay(new PostgresOutboxStore(clientSql), mkClient()).drainOnce();
    expect((await clientSql`SELECT count(*)::int AS n FROM audit_outbox WHERE status = 'pending'`)[0]!.n).toBe(0);
    const res = await app.inject({ method: "GET", url: "/v1/entities/policy/42/versions", headers: { authorization: "Bearer key-writer-a-0123456789" } });
    expect(res.json().items.map((i: any) => i.version)).toEqual([4, 3, 2, 1]);
    const final = await app.inject({ method: "GET", url: "/v1/entities/policy/42", headers: { authorization: "Bearer key-writer-a-0123456789" } });
    expect(final.json().state.name).toBe("Retention v3");
    expect((await app.inject({ method: "GET", url: "/v1/entities/policy/42/verify", headers: { authorization: "Bearer key-writer-a-0123456789" } })).json().ok).toBe(true);
  });
});
