import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTestDb, type TestDb } from "./helpers.js";
import { PolicyStore } from "../src/store/policy-store.js";
import { submit, type SubmitInput, type WriteDeps } from "../src/store/write.js";
import * as read from "../src/store/read.js";
import { buildServer } from "../src/api/server.js";

// Deep verification rebuilds every version from the stored snapshot/delta columns and checks it against the
// stored content_hash. The ordinary chain check can't see an edit to only those columns; this one must.

let t: TestDb;
let wd: WriteDeps;
let app: FastifyInstance;
let base: string;
const T = "tenantA";
const TYPE = "acct";
const ROOT = "Bearer key-root-0123456789abcd";
const WRITER = "Bearer key-writer-a-0123456789";
const ref = (id: string): read.EntityRef => ({ tenantId: T, entityType: TYPE, entityId: id });
const sub = (id: string, payload: Record<string, any>, extra: Partial<SubmitInput> = {}) =>
  submit(wd, { tenantId: T, entityType: TYPE, entityId: id, payload, ...extra });
const deep = (id: string) => read.verifyChain(t.sql, ref(id), { deep: true });
const shallow = (id: string) => read.verifyChain(t.sql, ref(id));

/** A long, awkward history: nested changes, array inserts/reorders by id, ignored fields, skipped repeats,
 *  eventOnly and save events, keyframes every 3 versions, and numbers/strings that are easy to get wrong. */
async function richHistory(id: string) {
  const base = {
    name: "Acme Ltd — Zürich ✓", limit: 0.1 + 0.2, big: 1e21, neg: -0, tiny: 5e-324, flag: true, none: null,
    address: { city: "Leeds", lines: ["1 High St"] }, empty: {}, list: [] as unknown[],
    items: [{ id: "a", qty: 1 }, { id: "b", qty: 2 }], meta: { updatedAt: "t0" },
  };
  await sub(id, base);
  await sub(id, { ...base, address: { city: "York", lines: ["1 High St", "Flat 2"] }, meta: { updatedAt: "t1" } });
  await sub(id, { ...base, address: { city: "York", lines: ["1 High St", "Flat 2"] }, meta: { updatedAt: "t2" } }); // only ignored field: skipped
  await sub(id, { ...base, items: [{ id: "c", qty: 9 }, { id: "a", qty: 1 }, { id: "b", qty: 3 }] }); // insert + reorder + change
  await sub(id, { ...base, items: [{ id: "c", qty: 9 }, { id: "b", qty: 3 }] }, { onNoChange: "eventOnly" });
  await sub(id, { ...base, items: [{ id: "c", qty: 9 }, { id: "b", qty: 3 }] }, { onNoChange: "eventOnly" }); // EVENT_ONLY
  await sub(id, { ...base, items: [{ id: "c", qty: 9 }, { id: "b", qty: 3 }] }, { onNoChange: "save" }); // UNCHANGED_RECORDED
  await sub(id, { ...base, limit: 123456789.123456789, list: [1, "two", { three: [3] }], none: "now set" });
  await sub(id, { name: "Acme", nested: { deep: { deeper: { deepest: [1, [2, [3]]] } } } }); // most fields removed
  await sub(id, { name: "Acme", nested: { deep: { deeper: { deepest: [1, [2, [3, 4]]] } } }, emoji: "🧾" });
}

beforeAll(async () => {
  t = await createTestDb();
  const policies = new PolicyStore(t.sql, 0);
  wd = { sql: t.sql, policies, defaultOnNoChange: "skip" };
  await policies.put("*", TYPE, { arrayKeys: ["id"], ignorePaths: ["meta.updatedAt"], snapshotEvery: 3 });
  app = buildServer({ sql: t.sql, cfg: t.cfg });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe("deep verification", () => {
  it("passes on an untouched history full of awkward values, checking every stored version", async () => {
    await richHistory("clean");
    const kinds = await t.sql`SELECT payload_kind, count(*)::int AS n FROM audit_event WHERE entity_id = 'clean' GROUP BY 1`;
    expect(kinds.map((k) => k.payload_kind).sort()).toEqual(["DELTA", "NONE", "SNAPSHOT"]); // all three shapes exercised
    const r = await deep("clean");
    expect(r.problems).toEqual([]);
    expect(r).toMatchObject({ ok: true, checkedVersions: 9, deep: { payloadsChecked: 9, unverifiable: 0 } }); // 10 submissions, 1 skipped (only an ignored field changed)
  });

  it("catches an edit to only a stored delta, which the ordinary chain check cannot see", async () => {
    await richHistory("delta-edit");
    const [row] = await t.sql`SELECT version FROM audit_event WHERE entity_id = 'delta-edit' AND payload_kind = 'DELTA' ORDER BY version LIMIT 1`;
    const v = row!.version as number;
    await t.sql`UPDATE audit_event SET delta = jsonb_set(delta, '{address,city}', '["Leeds","Hull"]') WHERE entity_id = 'delta-edit' AND version = ${v}`;
    expect((await shallow("delta-edit")).ok).toBe(true); // the gap this feature closes
    const r = await deep("delta-edit");
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatchObject({ version: v, problem: expect.stringMatching(/does not match content_hash/) });
  });

  it("catches an edited keyframe snapshot", async () => {
    await richHistory("snap-edit");
    const [row] = await t.sql`SELECT version FROM audit_event WHERE entity_id = 'snap-edit' AND payload_kind = 'SNAPSHOT' AND version > 1 ORDER BY version LIMIT 1`;
    const v = row!.version as number;
    await t.sql`UPDATE audit_event SET snapshot = jsonb_set(snapshot, '{name}', '"Forged"') WHERE entity_id = 'snap-edit' AND version = ${v}`;
    expect((await shallow("snap-edit")).ok).toBe(true);
    const r = await deep("snap-edit");
    expect(r.ok).toBe(false);
    expect(r.problems.filter((p) => p.version === v).map((p) => p.problem).join(" ")).toMatch(/keyframe snapshot does not equal|does not match content_hash/);
  });

  it("catches an edited first snapshot and a delta that no longer applies", async () => {
    await richHistory("v1-edit");
    await t.sql`UPDATE audit_event SET snapshot = snapshot - 'items' WHERE entity_id = 'v1-edit' AND version = 1`;
    const r = await deep("v1-edit");
    expect(r.ok).toBe(false);
    expect(r.problems[0]!.version).toBe(1);
  });

  it("catches an edited current state on entity_head", async () => {
    await richHistory("head-edit");
    await t.sql`UPDATE entity_head SET snapshot = jsonb_set(snapshot, '{name}', '"Forged"') WHERE entity_id = 'head-edit'`;
    const r = await deep("head-edit");
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.problem)).toContain("entity_head snapshot does not match its content_hash (current state was modified)");
  });

  it("counts versions it can't rebuild (no keyframe left before them) as unverifiable, not as problems", async () => {
    await richHistory("purged");
    // Simulate a purge that left the history starting on a DELTA row (retention itself always leaves a keyframe).
    const [firstDelta] = await t.sql`SELECT version FROM audit_event WHERE entity_id = 'purged' AND payload_kind = 'DELTA' AND version > 3 ORDER BY version LIMIT 1`;
    await t.sql`DELETE FROM audit_event WHERE entity_id = 'purged' AND version < ${firstDelta!.version as number}`;
    const r = await deep("purged");
    expect(r.ok).toBe(true);
    expect(r.deep!.unverifiable).toBeGreaterThan(0);
    expect(r.deep!.payloadsChecked + r.deep!.unverifiable).toBe(r.checkedVersions);
  });

  it("is available over REST (?deep=true), MCP (deep: true) and as an admin sweep with a cursor", async () => {
    const get = (id: string, q = "") => app.inject({ method: "GET", url: `/v1/entities/${TYPE}/${id}/verify${q}`, headers: { authorization: WRITER } });
    expect((await get("delta-edit")).json().ok).toBe(true);
    expect((await get("delta-edit", "?deep=true")).json()).toMatchObject({ ok: false, deep: { payloadsChecked: expect.any(Number) } });

    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: WRITER } } }));
    const tool = async (args: Record<string, unknown>) =>
      JSON.parse(((await c.callTool({ name: "verify_entity_chain", arguments: { entityType: TYPE, ...args } })).content as { text: string }[])[0]!.text);
    expect((await tool({ entityId: "clean", deep: true })).ok).toBe(true);
    expect((await tool({ entityId: "delta-edit", deep: true })).ok).toBe(false);
    await c.close();

    const sweep = (body: unknown, auth = ROOT) => app.inject({ method: "POST", url: "/v1/admin/verify-sweep", headers: { authorization: auth }, payload: body as never });
    expect((await sweep({ tenantId: T }, WRITER)).statusCode).toBe(403); // needs audit-admin
    // root has no audit-admin scope either: use a dedicated key
    const auditor = await createAuditorApp();
    const failed: string[] = [];
    let after: unknown; let entities = 0;
    do {
      const r = (await auditor.inject({ method: "POST", url: "/v1/admin/verify-sweep", headers: { authorization: "Bearer key-auditor-a-0123456789" }, payload: { entityType: TYPE, limit: 2, ...(after ? { after } : {}) } as never })).json();
      entities += r.checkedEntities; failed.push(...r.failed.map((f: any) => f.entityId)); after = r.next;
    } while (after);
    await auditor.close();
    expect(entities).toBe(6);
    expect(failed.sort()).toEqual(["delta-edit", "head-edit", "snap-edit", "v1-edit"]);
  });
});

async function createAuditorApp() {
  const keys = JSON.parse(t.cfg.AUDIT_API_KEYS);
  keys.push({ name: "auditor-a", key: "key-auditor-a-0123456789", tenants: [T], scopes: ["read", "audit-admin"] });
  const a = buildServer({ sql: t.sql, cfg: { ...t.cfg, AUDIT_API_KEYS: JSON.stringify(keys) } });
  await a.ready();
  return a;
}
