import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTestDb, type TestDb } from "./helpers.js";
import { buildServer } from "../src/api/server.js";
import { tsFromEventId } from "../src/store/flags.js";

// Admin flags: an event can be marked invalid (and reinstated) without changing audit_event. Every read still
// returns it, marked with who flagged it and why; any reader can choose to exclude invalid events or list only them.
// Every decision is kept, in its own hash chain.

let t: TestDb;
let app: FastifyInstance;
let base: string;
const WRITER = "Bearer key-writer-a-0123456789";
const READER = "Bearer key-reader-a-0123456789";
const AUDITOR = "Bearer key-auditor-a-0123456789";
const AUDITOR_B = "Bearer key-auditor-b-0123456789";

const call = (method: "GET" | "POST", url: string, auth: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: auth }, payload: payload as never });
const submit = (payload: unknown, action: string) =>
  call("POST", "/v1/audit", WRITER, { entityType: "policy", entityId: "p1", payload, action, actor: { id: "u1", name: "Una Kim" } });
const versions = async (extra = "", auth = READER) =>
  (await call("GET", `/v1/entities/policy/p1/versions?includeDelta=true${extra}`, auth)).json().items as any[];
const auditRows = () =>
  t.sql`SELECT id, version, row_hash, prev_hash, content_hash, snapshot, delta FROM audit_event ORDER BY version`;

let ids: Record<number, string> = {};
let before: unknown;

beforeAll(async () => {
  t = await createTestDb({
    AUDIT_API_KEYS: JSON.stringify([
      { name: "writer-a", key: "key-writer-a-0123456789", tenants: ["tenantA"], scopes: ["write", "read"] },
      { name: "reader-a", key: "key-reader-a-0123456789", tenants: ["tenantA"], scopes: ["read"] },
      { name: "auditor-a", key: "key-auditor-a-0123456789", tenants: ["tenantA"], scopes: ["read", "audit-admin"] },
      { name: "auditor-b", key: "key-auditor-b-0123456789", tenants: ["tenantB"], scopes: ["read", "audit-admin"] },
    ]),
  });
  app = buildServer({ sql: t.sql, cfg: t.cfg });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  await submit({ status: "NEW", limit: 100 }, "CREATE");
  await submit({ status: "NEW", limit: -999999 }, "CORRUPT_IMPORT"); // the bad one
  await submit({ status: "APPROVED", limit: 100 }, "APPROVE");
  for (const v of await versions()) ids[v.version] = v.id;
  before = await auditRows();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe("flagging an event invalid", () => {
  it("event ids carry their receive time, used to find the partition", async () => {
    const [row] = await t.sql`SELECT ts FROM audit_event WHERE id = ${ids[2]!}::uuid`;
    expect(tsFromEventId(ids[2]!)!.getTime()).toBe((row!.ts as Date).getTime());
    expect(tsFromEventId("not-a-uuid")).toBeNull();
  });

  it("needs the audit-admin scope, a real reason, and an event of the caller's tenant", async () => {
    const body = { reason: "Imported from a corrupt feed (limit -999999)" };
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, WRITER, body)).statusCode).toBe(403);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, READER, body)).statusCode).toBe(403);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, AUDITOR, { reason: "bad" })).statusCode).toBe(400);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, AUDITOR, {})).statusCode).toBe(400);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, AUDITOR_B, body)).statusCode).toBe(404); // tenantB can't see it
    expect((await call("POST", `/v1/admin/events/0190c0de-0000-7000-8000-000000000000/invalidate`, AUDITOR, body)).statusCode).toBe(404);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/reinstate`, AUDITOR, body)).statusCode).toBe(409); // not invalid yet
  });

  it("records who, when and why, and refuses to invalidate twice", async () => {
    const r = await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, AUDITOR, {
      reason: "  Imported from a corrupt feed (limit -999999)  ", ticket: "INC-4711", onBehalfOf: "Jane Admin",
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      eventId: ids[2], action: "INVALIDATE", reason: "Imported from a corrupt feed (limit -999999)", ticket: "INC-4711",
      actorId: "auditor-a", onBehalfOf: "Jane Admin", entityType: "policy", entityId: "p1", eventVersion: 2,
    });
    expect((await call("POST", `/v1/admin/events/${ids[2]}/invalidate`, AUDITOR, { reason: "again, a second time" })).statusCode).toBe(409);
  });

  it("does not change audit_event at all, and the entity's hash chain still verifies", async () => {
    expect(await auditRows()).toEqual(before);
    const v = (await call("GET", "/v1/entities/policy/p1/verify", READER)).json();
    expect(v).toMatchObject({ ok: true, checkedVersions: 3 });
  });

  it("is still returned by default to every reader, marked with who flagged it and why", async () => {
    const all = await versions();
    expect(all.map((x) => x.version)).toEqual([3, 2, 1]);
    expect(all.find((x) => x.version === 2).invalidated).toMatchObject({
      by: "auditor-a", onBehalfOf: "Jane Admin", ticket: "INC-4711", reason: "Imported from a corrupt feed (limit -999999)",
    });
    expect(all.find((x) => x.version === 3).invalidated).toBeNull();
    const s = (await call("POST", "/v1/search", READER, { filters: { entityType: "policy" } })).json();
    expect(s.items.map((x: any) => [x.version, !!x.invalidated])).toEqual([[3, false], [2, true], [1, false]]);
    const ch = (await call("GET", "/v1/entities/policy/p1/changes?sinceVersion=0", READER)).json();
    expect(ch.events.map((x: any) => [x.version, !!x.invalidated])).toEqual([[1, false], [2, true], [3, false]]);
  });

  it("lets any reader exclude invalid events, or list only them", async () => {
    expect((await versions("&invalid=exclude")).map((x) => x.version)).toEqual([3, 1]);
    expect((await versions("&invalid=only")).map((x) => x.version)).toEqual([2]);
    const search = async (invalid: string) =>
      (await call("POST", "/v1/search", READER, { filters: { entityType: "policy", invalid } })).json().items.map((x: any) => x.version);
    expect(await search("exclude")).toEqual([3, 1]);
    expect(await search("only")).toEqual([2]);
    expect(await search("include")).toEqual([3, 2, 1]);
    const ch = (await call("GET", "/v1/entities/policy/p1/changes?sinceVersion=0&invalid=exclude", READER)).json();
    expect(ch.events.map((x: any) => x.version)).toEqual([1, 3]);
    expect((await call("POST", "/v1/search", READER, { filters: { invalid: "hide" } })).statusCode).toBe(400);
  });

  it("leaves entity state alone: current state and rebuilding any version use every event", async () => {
    expect((await call("GET", "/v1/entities/policy/p1", READER)).json()).toMatchObject({ version: 3, state: { status: "APPROVED", limit: 100 } });
    expect((await call("GET", "/v1/entities/policy/p1?version=2", READER)).json().state).toEqual({ status: "NEW", limit: -999999 });
  });

  it("MCP tools return invalid events marked by default, and can exclude them or list only them", async () => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: READER } } }));
    const tool = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await c.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
    const hist = await tool("get_entity_history", { entityType: "policy", entityId: "p1" });
    expect(hist.items.map((x: any) => [x.version, x.invalidated?.reason ?? null])).toEqual([[3, null], [2, "Imported from a corrupt feed (limit -999999)"], [1, null]]);
    expect((await tool("get_entity_history", { entityType: "policy", entityId: "p1", invalid: "exclude" })).items.map((x: any) => x.version)).toEqual([3, 1]);
    expect((await tool("search_events", { entityType: "policy", invalid: "only" })).items.map((x: any) => x.version)).toEqual([2]);
    expect((await tool("count_events", { entityType: "policy" })).count).toBe(3);
    expect((await tool("count_events", { entityType: "policy", invalid: "exclude" })).count).toBe(2);
    expect((await tool("get_changes_since", { entityType: "policy", entityId: "p1", sinceVersion: 0, invalid: "exclude" })).events.map((x: any) => x.version)).toEqual([1, 3]);
    await c.close();
  });

  it("shows the admin the invalid events, one event with its decisions, and the decision log", async () => {
    const inv = (await call("GET", "/v1/admin/invalid-events", AUDITOR)).json();
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0].flag).toMatchObject({ eventId: ids[2], action: "INVALIDATE" });
    expect(inv.items[0].event).toMatchObject({ id: ids[2], version: 2, action: "CORRUPT_IMPORT" });
    const one = (await call("GET", `/v1/admin/events/${ids[2]}`, AUDITOR)).json();
    expect(one.event.invalidated.reason).toMatch(/corrupt feed/);
    expect(one.flags.map((f: any) => f.action)).toEqual(["INVALIDATE"]);
    expect((await call("GET", "/v1/admin/invalid-events", READER)).statusCode).toBe(403);
  });

  it("can be reinstated with a reason, which clears the marker and keeps both decisions", async () => {
    const r = await call("POST", `/v1/admin/events/${ids[2]}/reinstate`, AUDITOR, { reason: "Feed was correct after all; see INC-4711" });
    expect(r.statusCode).toBe(201);
    expect((await versions()).map((x) => [x.version, x.invalidated])).toEqual([[3, null], [2, null], [1, null]]);
    expect((await versions("&invalid=only"))).toEqual([]);
    expect((await call("GET", "/v1/admin/invalid-events", AUDITOR)).json().items).toHaveLength(0);
    const log = (await call("GET", "/v1/admin/flags", AUDITOR)).json();
    expect(log.items.map((f: any) => f.action)).toEqual(["REINSTATE", "INVALIDATE"]);
    expect((await call("POST", `/v1/admin/events/${ids[2]}/reinstate`, AUDITOR, { reason: "again, a second time" })).statusCode).toBe(409);
    expect(await auditRows()).toEqual(before);
  });

  it("keeps the decisions tamper-evident in their own hash chain", async () => {
    expect((await call("GET", "/v1/admin/flags/verify", AUDITOR)).json()).toEqual({ ok: true, checkedFlags: 2, problems: [] });
    await t.sql`UPDATE event_flag SET reason = 'nothing to see here, honestly' WHERE action = 'INVALIDATE'`;
    const v = (await call("GET", "/v1/admin/flags/verify", AUDITOR)).json();
    expect(v.ok).toBe(false);
    expect(v.problems[0].problem).toMatch(/row_hash mismatch/);
  });
});
