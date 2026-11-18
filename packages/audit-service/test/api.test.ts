import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestDb, type TestDb } from "./helpers.js";
import { buildServer } from "../src/api/server.js";

let t: TestDb;
let app: FastifyInstance;
const WRITER_A = "Bearer key-writer-a-0123456789";
const READER_B = "Bearer key-reader-b-0123456789";
const ROOT = "Bearer key-root-0123456789abcd";

const call = (method: "GET" | "POST" | "PUT", url: string, auth?: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth ? { authorization: auth } : {}, payload: payload as never });

beforeAll(async () => {
  t = await createTestDb();
  app = buildServer({ sql: t.sql, cfg: t.cfg });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe("auth and tenancy", () => {
  it("requires a valid bearer token", async () => {
    expect((await call("POST", "/v1/audit")).statusCode).toBe(401);
    expect((await call("POST", "/v1/audit", "Bearer wrong-wrong-wrong-wrong", {})).statusCode).toBe(401);
  });

  it("enforces scopes", async () => {
    const body = { entityType: "p", entityId: "1", payload: { a: 1 } };
    expect((await call("POST", "/v1/audit", READER_B, body)).statusCode).toBe(403); // read-only key
    expect((await call("PUT", "/v1/config/entity-types/p", WRITER_A, { onNoChange: "save" })).statusCode).toBe(403);
  });

  it("derives the tenant from the credential and blocks other tenants", async () => {
    const ok = await call("POST", "/v1/audit", WRITER_A, { entityType: "p", entityId: "1", payload: { a: 1 } });
    expect(ok.statusCode).toBe(201);
    const cross = await call("POST", "/v1/audit", WRITER_A, { tenantId: "tenantB", entityType: "p", entityId: "1", payload: { a: 1 } });
    expect(cross.statusCode).toBe(403);
    // tenantB's reader sees nothing of tenantA's entity
    expect((await call("GET", "/v1/entities/p/1", READER_B)).statusCode).toBe(404);
    const s = await call("POST", "/v1/search", READER_B, { filters: {} });
    expect(s.json().items).toHaveLength(0);
  });

  it("a wildcard credential must name the tenant", async () => {
    expect((await call("POST", "/v1/search", ROOT, { filters: {} })).statusCode).toBe(400);
    expect((await call("POST", "/v1/search", ROOT, { tenantId: "tenantA", filters: {} })).statusCode).toBe(200);
  });
});

describe("submit and read flow", () => {
  it("returns 201 on save, 200 on skip, and exposes history, state, changes, compare and verify", async () => {
    const body = (n: number) => ({ entityType: "order", entityId: "o/1", payload: { status: "NEW", n }, actor: { id: "u1", name: "Una" }, reason: "test" });
    const r1 = await call("POST", "/v1/audit", WRITER_A, body(1));
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ version: 1, changed: true });
    const skip = await call("POST", "/v1/audit", WRITER_A, body(1));
    expect(skip.statusCode).toBe(200);
    expect(skip.json()).toMatchObject({ version: 1, changed: false, saved: false });
    const r2 = await call("POST", "/v1/audit", WRITER_A, body(2));
    expect(r2.json()).toMatchObject({ version: 2, changedPaths: ["n"] });

    const id = encodeURIComponent("o/1"); // ids with slashes must be URL-encoded
    expect((await call("GET", `/v1/entities/order/${id}`, WRITER_A)).json()).toMatchObject({ version: 2, state: { status: "NEW", n: 2 } });
    expect((await call("GET", `/v1/entities/order/${id}?version=1`, WRITER_A)).json().state).toEqual({ status: "NEW", n: 1 });
    const versions = (await call("GET", `/v1/entities/order/${id}/versions?includeDelta=true`, WRITER_A)).json();
    expect(versions.items.map((v: any) => v.version)).toEqual([2, 1]);
    expect(versions.items[0]).toMatchObject({ actorId: "u1", actorName: "Una", reason: "test", delta: { n: [1, 2] } });
    const ch = (await call("GET", `/v1/entities/order/${id}/changes?sinceVersion=1`, WRITER_A)).json();
    expect(ch).toMatchObject({ changed: true, netChangedPaths: ["n"] });
    const cmp = (await call("GET", `/v1/entities/order/${id}/compare?from=1&to=2`, WRITER_A)).json();
    expect(cmp.delta).toEqual({ n: [1, 2] });
    expect((await call("GET", `/v1/entities/order/${id}/verify`, WRITER_A)).json()).toMatchObject({ ok: true, checkedVersions: 2 });
  });

  it("validates input and maps domain errors", async () => {
    expect((await call("POST", "/v1/audit", WRITER_A, { entityType: "p" })).statusCode).toBe(400);
    expect((await call("POST", "/v1/audit", WRITER_A, { entityType: "p", entityId: "x", payload: "not-an-object" })).statusCode).toBe(400);
    expect((await call("GET", "/v1/entities/p/nope", WRITER_A)).statusCode).toBe(404);
    await call("POST", "/v1/audit", WRITER_A, { entityType: "p", entityId: "cas", payload: { a: 1 } });
    const conflict = await call("POST", "/v1/audit", WRITER_A, { entityType: "p", entityId: "cas", payload: { a: 2 }, expectedVersion: 9 });
    expect(conflict.statusCode).toBe(409);
    expect((await call("POST", "/v1/search", WRITER_A, { filters: {}, cursor: "garbage" })).statusCode).toBe(400);
  });

  it("admin config changes behaviour for subsequent submissions", async () => {
    const put = await call("PUT", "/v1/config/entity-types/audited-always", ROOT, { onNoChange: "save", tenantId: "tenantA" });
    expect(put.statusCode).toBe(200);
    // policy cache TTL is 30s in the default config; the PUT invalidates the local cache
    const mk = () => call("POST", "/v1/audit", WRITER_A, { entityType: "audited-always", entityId: "z", payload: { a: 1 } });
    expect((await mk()).json().version).toBe(1);
    expect((await mk()).json()).toMatchObject({ version: 2, saved: true, eventKind: "UNCHANGED_RECORDED" });
  });

  it("search by changed path and current-state search work over HTTP", async () => {
    const s = await call("POST", "/v1/search", WRITER_A, { filters: { entityType: "order", changedPathsAny: ["n"] } });
    expect(s.json().items).toHaveLength(1);
    const c = await call("POST", "/v1/search/current", WRITER_A, { entityType: "order", contains: { status: "NEW" } });
    expect(c.json().items).toHaveLength(1);
  });

  it("health endpoints respond without auth", async () => {
    expect((await call("GET", "/healthz")).statusCode).toBe(200);
    expect((await call("GET", "/readyz")).statusCode).toBe(200);
  });
});
