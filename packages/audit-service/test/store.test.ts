import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./helpers.js";
import { PolicyStore } from "../src/store/policy-store.js";
import { submit, type SubmitInput, type WriteDeps } from "../src/store/write.js";
import * as read from "../src/store/read.js";
import { AuditError } from "../src/errors.js";

let t: TestDb;
let wd: WriteDeps;
let rd: read.ReadDeps;
const T = "tenantA";
const ref = (id: string, type = "policy"): read.EntityRef => ({ tenantId: T, entityType: type, entityId: id });
const sub = (id: string, payload: Record<string, any>, extra: Partial<SubmitInput> = {}, type = "policy") =>
  submit(wd, { tenantId: T, entityType: type, entityId: id, payload, ...extra });
const count = async (id: string) =>
  Number((await t.sql`SELECT count(*)::int AS n FROM audit_event WHERE entity_id = ${id}`)[0]!.n);

beforeAll(async () => {
  t = await createTestDb();
  const policies = new PolicyStore(t.sql, 0);
  wd = { sql: t.sql, policies, defaultOnNoChange: "skip" };
  rd = { sql: t.sql, policies, defaultOnNoChange: "skip" };
});
afterAll(async () => t.drop());

describe("no-change policy", () => {
  it("first write creates v1 as a snapshot", async () => {
    const r = await sub("p1", { name: "a", n: 1 });
    expect(r).toMatchObject({ version: 1, changed: true, saved: true, payloadKind: "SNAPSHOT", eventKind: "CHANGED" });
  });

  it("skips identical submissions by default (nothing stored)", async () => {
    const r = await sub("p1", { n: 1, name: "a" }); // different key order, same content
    expect(r).toMatchObject({ version: 1, changed: false, saved: false });
    expect(await count("p1")).toBe(1);
  });

  it("stores a delta with changed paths on change", async () => {
    const r = await sub("p1", { name: "a", n: 2 });
    expect(r).toMatchObject({ version: 2, changed: true, payloadKind: "DELTA", changedPaths: ["n"] });
    expect(await count("p1")).toBe(2);
  });

  it("onNoChange=save records a full snapshot even when unchanged", async () => {
    const r = await sub("p1", { name: "a", n: 2 }, { onNoChange: "save" });
    expect(r).toMatchObject({ version: 3, changed: false, saved: true, eventKind: "UNCHANGED_RECORDED", payloadKind: "SNAPSHOT" });
  });

  it("onNoChange=eventOnly records the event without payload", async () => {
    const r = await sub("p1", { name: "a", n: 2 }, { onNoChange: "eventOnly" });
    expect(r).toMatchObject({ version: 4, saved: true, eventKind: "EVENT_ONLY", payloadKind: "NONE" });
    const [row] = await t.sql`SELECT snapshot, delta FROM audit_event WHERE entity_id = 'p1' AND version = 4`;
    expect(row).toMatchObject({ snapshot: null, delta: null });
  });

  it("per-entity-type config overrides the global default, and a request overrides config", async () => {
    await wd.policies.put("*", "ledger", { onNoChange: "save" });
    expect((await sub("l1", { a: 1 }, {}, "ledger")).version).toBe(1);
    expect(await sub("l1", { a: 1 }, {}, "ledger")).toMatchObject({ version: 2, saved: true });
    expect(await sub("l1", { a: 1 }, { onNoChange: "skip" }, "ledger")).toMatchObject({ version: 2, saved: false });
  });
});

describe("history reconstruction", () => {
  it("rebuilds every version, including across unchanged/eventOnly versions and snapshot intervals", async () => {
    await wd.policies.put("*", "doc", { snapshotEvery: 4, arrayKeys: ["sku"] });
    const states: Record<string, any>[] = [];
    for (let i = 1; i <= 13; i++) {
      const s = { title: "t" + (i % 3), lines: [{ sku: "A", qty: i }, ...(i % 2 ? [{ sku: "B", qty: 1 }] : [])], i };
      states.push(s);
      await sub("d1", s, {}, "doc");
    }
    const head = await read.getHead(t.sql, ref("d1", "doc"));
    expect(head!.version).toBe(13);
    for (let v = 1; v <= 13; v++) {
      const { state } = await read.getState(t.sql, ref("d1", "doc"), { version: v });
      expect(state).toEqual(states[v - 1]);
    }
    const snaps = await t.sql`SELECT version FROM audit_event WHERE entity_id = 'd1' AND payload_kind = 'SNAPSHOT' ORDER BY version`;
    expect(snaps.map((r) => r.version)).toEqual([1, 5, 9, 13]); // snapshots 4 versions apart => at most 3 deltas to replay
  });

  it("resolves asOf to the version in force at that time", async () => {
    const e = ref("asof1");
    const times = [new Date("2026-10-01T10:00:00Z"), new Date("2026-10-02T10:00:00Z"), new Date("2026-10-03T10:00:00Z")];
    for (const [i, ts] of times.entries()) {
      await submit({ ...wd, now: () => ts }, { tenantId: T, entityType: "policy", entityId: "asof1", payload: { v: i + 1 } });
    }
    expect((await read.getState(t.sql, e, { asOf: new Date("2026-10-02T12:00:00Z") })).state).toEqual({ v: 2 });
    expect((await read.getState(t.sql, e, { asOf: new Date("2026-10-03T10:00:00Z") })).state).toEqual({ v: 3 });
    await expect(read.getState(t.sql, e, { asOf: new Date("2026-09-01T00:00:00Z") })).rejects.toMatchObject({ status: 404 });
  });

  it("forces a snapshot at a partition (month) boundary so partitions are self-contained", async () => {
    const mk = (iso: string) => ({ ...wd, now: () => new Date(iso) });
    const base = { tenantId: T, entityType: "policy", entityId: "bound1" };
    const r1 = await submit(mk("2026-08-30T10:00:00Z"), { ...base, payload: { a: 1 } }); // creates the Aug partition on demand
    const r2 = await submit(mk("2026-08-31T10:00:00Z"), { ...base, payload: { a: 2 } });
    const r3 = await submit(mk("2026-09-01T00:00:00Z"), { ...base, payload: { a: 3 } });
    expect([r1.payloadKind, r2.payloadKind, r3.payloadKind]).toEqual(["SNAPSHOT", "DELTA", "SNAPSHOT"]);
    const parts = await t.sql`SELECT tableoid::regclass::text AS p, version FROM audit_event WHERE entity_id = 'bound1' ORDER BY version`;
    expect(parts.map((r) => r.p.replace(/^.*\./, ""))).toEqual(["audit_event_rc1_2026_08", "audit_event_rc1_2026_08", "audit_event_rc1_2026_09"]);
  });
});

describe("config: ignorePaths and arrayKeys", () => {
  it("ignored paths neither trigger versions nor get stored", async () => {
    await wd.policies.put("*", "invoice", { ignorePaths: ["meta.updatedAt", "lines[].etag"], arrayKeys: ["sku"] });
    await sub("i1", { total: 5, meta: { updatedAt: "t1" }, lines: [{ sku: "A", etag: "e1" }] }, {}, "invoice");
    const r = await sub("i1", { total: 5, meta: { updatedAt: "t2" }, lines: [{ sku: "A", etag: "e2" }] }, {}, "invoice");
    expect(r).toMatchObject({ version: 1, changed: false, saved: false });
    const { state } = await read.getState(t.sql, ref("i1", "invoice"), {});
    expect(state).toEqual({ total: 5, meta: {}, lines: [{ sku: "A" }] });
  });

  it("rejects oversized payloads", async () => {
    await wd.policies.put("*", "tiny", { maxPayloadBytes: 1024 });
    await expect(sub("x", { blob: "x".repeat(2000) }, {}, "tiny")).rejects.toMatchObject({ status: 413 });
  });
});

describe("idempotency and optimistic concurrency", () => {
  it("replays an idempotent request without writing again", async () => {
    const a = await sub("idem1", { v: 1 }, { idempotencyKey: "k1" });
    const b = await sub("idem1", { v: 2 }, { idempotencyKey: "k1" }); // same key => replay, payload ignored
    expect(a.version).toBe(1);
    expect(b).toMatchObject({ deduplicated: true, version: 1, saved: false });
    expect(await count("idem1")).toBe(1);
  });

  it("enforces expectedVersion", async () => {
    await sub("cas1", { v: 1 });
    await expect(sub("cas1", { v: 2 }, { expectedVersion: 5 })).rejects.toMatchObject({ status: 409 });
    expect((await sub("cas1", { v: 2 }, { expectedVersion: 1 })).version).toBe(2);
    await expect(sub("cas-new", { v: 1 }, { expectedVersion: 3 })).rejects.toBeInstanceOf(AuditError);
  });

  it("serializes concurrent writers: contiguous versions, unbroken hash chain, no errors", async () => {
    const N = 25;
    const results = await Promise.all(Array.from({ length: N }, (_, i) => sub("race1", { n: i })));
    expect(results.map((r) => r.version).sort((a, b) => a - b)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    const v = await read.verifyChain(t.sql, ref("race1"));
    expect(v).toMatchObject({ ok: true, checkedVersions: N });
  });
});

describe("tamper evidence", () => {
  it("verifyChain detects a modified row and a removed row", async () => {
    for (let i = 1; i <= 5; i++) await sub("tamper1", { i });
    expect((await read.verifyChain(t.sql, ref("tamper1"))).ok).toBe(true);

    await t.sql`UPDATE audit_event SET action = 'FORGED' WHERE entity_id = 'tamper1' AND version = 3`;
    const mod = await read.verifyChain(t.sql, ref("tamper1"));
    expect(mod.ok).toBe(false);
    expect(mod.problems.some((p) => p.version === 3 && /modified/.test(p.problem))).toBe(true);

    await t.sql`DELETE FROM audit_event WHERE entity_id = 'tamper1' AND version = 4`;
    const del = await read.verifyChain(t.sql, ref("tamper1"));
    expect(del.problems.some((p) => /gap/.test(p.problem))).toBe(true);
  });
});

describe("queries", () => {
  it("changesSince returns events after a version plus the net difference", async () => {
    await wd.policies.put("*", "acct", { arrayKeys: ["id"] });
    await sub("c1", { a: 1, b: 1, nested: { x: 1 } }, {}, "acct");
    await sub("c1", { a: 2, b: 1, nested: { x: 1 } }, {}, "acct");
    await sub("c1", { a: 3, b: 1, nested: { x: 2 } }, {}, "acct");
    const ch = await read.changesSince(rd, ref("c1", "acct"), { version: 1 });
    expect(ch.events.map((e) => e.version)).toEqual([2, 3]);
    expect(ch.netChangedPaths).toEqual(["a", "nested", "nested.x"]);
    expect(ch.changed).toBe(true);
    const none = await read.changesSince(rd, ref("c1", "acct"), { version: 3 });
    expect(none).toMatchObject({ changed: false, events: [] });
  });

  it("changes made and reverted since a version net out to no change", async () => {
    await sub("c2", { a: 1 }, {}, "acct");
    await sub("c2", { a: 2 }, {}, "acct");
    await sub("c2", { a: 1 }, {}, "acct");
    const ch = await read.changesSince(rd, ref("c2", "acct"), { version: 1 });
    expect(ch.events).toHaveLength(2);
    expect(ch.changed).toBe(false);
  });

  it("compare reports the delta between two versions", async () => {
    const c = await read.compare(rd, ref("c1", "acct"), 1, 3);
    expect(c.changedPaths).toEqual(["a", "nested", "nested.x"]);
    expect((await read.compare(rd, ref("c2", "acct"), 1, 3)).changed).toBe(false);
  });

  it("search filters by actor, changed path, tags, and paginates with a stable cursor", async () => {
    for (let i = 0; i < 7; i++) {
      await sub(`s${i}`, { status: "NEW", i }, { actor: { id: i % 2 ? "alice" : "bob" }, tags: i < 3 ? ["x"] : [], correlationId: "corr-" + (i % 2) }, "ticket");
      await sub(`s${i}`, { status: "DONE", i }, { actor: { id: "alice" } }, "ticket");
    }
    const alice = await read.search(t.sql, T, { entityType: "ticket", actorId: "alice" }, { limit: 100 });
    expect(alice.items).toHaveLength(7 + 3);
    const byPath = await read.search(t.sql, T, { entityType: "ticket", changedPathsAny: ["status"] }, { limit: 100 });
    expect(byPath.items).toHaveLength(7);
    expect(byPath.items.every((e) => e.version === 2)).toBe(true);
    const tagged = await read.search(t.sql, T, { entityType: "ticket", tags: ["x"] }, { limit: 100 });
    expect(tagged.items).toHaveLength(3);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await read.search(t.sql, T, { entityType: "ticket" }, { limit: 4, cursor });
      seen.push(...r.items.map((i) => i.id));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    expect(seen).toHaveLength(14);
    expect(new Set(seen).size).toBe(14);
  });

  it("search never crosses tenants", async () => {
    await submit(wd, { tenantId: "tenantB", entityType: "ticket", entityId: "only-b", payload: { a: 1 } });
    const a = await read.search(t.sql, T, { entityId: "only-b" }, {});
    expect(a.items).toHaveLength(0);
    await expect(read.getState(t.sql, ref("only-b", "ticket"), {})).rejects.toMatchObject({ status: 404 });
  });

  it("searchCurrent matches current state by containment", async () => {
    const r = await read.searchCurrent(t.sql, T, "ticket", { status: "DONE" }, { limit: 100 });
    expect(r.items).toHaveLength(7);
  });
});
