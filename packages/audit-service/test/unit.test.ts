import { describe, expect, it } from "vitest";
import { canonicalize, sha256, stripPaths, uuidv7 } from "../src/core/canonical.js";
import { changedPaths, getDiffer } from "../src/core/diff.js";
import { bucketOf, resolvePolicy } from "../src/core/policy.js";
import { ApiKeyAuth, resolveTenant } from "../src/api/auth.js";
import { expiredMonths } from "../src/maintenance/retention.js";
import { monthBounds, monthPartitionName } from "../src/maintenance/partitions.js";

describe("canonicalize", () => {
  it("is independent of key order and omits undefined members", () => {
    expect(canonicalize({ b: 1, a: { d: [1, 2], c: undefined } })).toBe('{"a":{"d":[1,2]},"b":1}');
    expect(sha256(canonicalize({ a: 1, b: 2 })).equals(sha256(canonicalize({ b: 2, a: 1 })))).toBe(true);
  });
  it("rejects non-finite numbers", () => {
    expect(() => canonicalize({ a: NaN })).toThrow();
  });
  it("distinguishes null from missing", () => {
    expect(canonicalize({ a: null })).not.toBe(canonicalize({}));
  });
});

describe("stripPaths", () => {
  it("removes nested and per-array-element paths without mutating the input", () => {
    const input = { a: 1, meta: { updatedAt: "x", keep: 1 }, lines: [{ id: 1, etag: "e" }, { id: 2, etag: "f" }] };
    const out = stripPaths(input, ["meta.updatedAt", "lines[].etag"]);
    expect(out).toEqual({ a: 1, meta: { keep: 1 }, lines: [{ id: 1 }, { id: 2 }] });
    expect(input.meta.updatedAt).toBe("x");
  });
});

describe("uuidv7", () => {
  it("is time-ordered and well-formed", () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a < b).toBe(true);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("diff", () => {
  const d = getDiffer(["id", "sku"]);
  it("returns undefined when equal", () => {
    expect(d.diff({ a: 1, l: [{ id: 1 }] }, { a: 1, l: [{ id: 1 }] })).toBeUndefined();
  });
  it("round-trips through patch", () => {
    const a = { name: "x", lines: [{ sku: "A", qty: 1 }, { sku: "B", qty: 2 }], gone: true };
    const b = { name: "y", lines: [{ sku: "B", qty: 3 }, { sku: "A", qty: 1 }, { sku: "C", qty: 1 }], add: { k: 1 } };
    const delta = d.diff(a, b)!;
    expect(d.patch(a, delta)).toEqual(b);
    expect(a.name).toBe("x"); // not mutated
  });
  it("keeps old and new values for long strings (no text diff)", () => {
    const long = "abc".repeat(100);
    const delta = d.diff({ s: long }, { s: long + "z" })!;
    expect(delta.s).toEqual([long, long + "z"]);
  });
  it("flattens changed paths including ancestors and array elements", () => {
    const a = { address: { city: "A", zip: "1" }, lines: [{ sku: "A", qty: 1 }] };
    const b = { address: { city: "B", zip: "1" }, lines: [{ sku: "A", qty: 2 }] };
    expect(changedPaths(d.diff(a, b))).toEqual(["address", "address.city", "lines", "lines[]", "lines[].qty"]);
    expect(changedPaths(undefined)).toEqual([]);
  });
  it("reports added and removed keys", () => {
    expect(changedPaths(d.diff({ a: 1 }, { b: 1 }))).toEqual(["a", "b"]);
  });
});

describe("policy", () => {
  it("applies precedence: request > stored > global default", () => {
    expect(resolvePolicy(undefined, undefined, "skip").onNoChange).toBe("skip");
    expect(resolvePolicy({ onNoChange: "save" }, undefined, "skip").onNoChange).toBe("save");
    expect(resolvePolicy({ onNoChange: "save" }, "eventOnly", "skip").onNoChange).toBe("eventOnly");
    expect(resolvePolicy(undefined, undefined, "save").onNoChange).toBe("save");
  });
  it("buckets by retention class and UTC month", () => {
    expect(bucketOf(2, new Date("2026-10-01T00:00:00Z"))).toBe("2:2026-10");
    expect(bucketOf(2, new Date("2026-09-30T23:59:59Z"))).toBe("2:2026-09");
  });
});

describe("auth", () => {
  const auth = new ApiKeyAuth(JSON.stringify([{ name: "a", key: "0123456789abcdef", tenants: ["t1"], scopes: ["read"] }]));
  it("accepts a valid key and rejects bad ones", () => {
    expect(auth.authenticate("Bearer 0123456789abcdef").name).toBe("a");
    expect(() => auth.authenticate("Bearer nope-nope-nope-nope")).toThrow();
    expect(() => auth.authenticate(undefined)).toThrow();
  });
  it("rejects short keys at load", () => {
    expect(() => new ApiKeyAuth(JSON.stringify([{ name: "a", key: "short", tenants: ["t"], scopes: ["read"] }]))).toThrow();
  });
  it("resolves tenant only within the grant", () => {
    const p = auth.authenticate("Bearer 0123456789abcdef");
    expect(resolveTenant(p, undefined)).toBe("t1");
    expect(resolveTenant(p, "t1")).toBe("t1");
    expect(() => resolveTenant(p, "t2")).toThrow();
  });
});

describe("partition naming and retention math", () => {
  it("names and bounds months in UTC", () => {
    expect(monthPartitionName(2, 2026, 3)).toBe("audit_event_rc2_2026_03");
    expect(monthBounds(2026, 12).to.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
  it("only expires partitions fully older than the retention window", () => {
    const parts = [
      { name: "p1", y: 2025, m: 1 }, { name: "p2", y: 2025, m: 9 }, { name: "p3", y: 2025, m: 10 }, { name: "p4", y: 2026, m: 10 },
    ];
    const out = expiredMonths(parts, 12, new Date("2026-10-16T00:00:00Z")).map((p) => p.name);
    expect(out).toEqual(["p1", "p2"]); // 2025-10 ends 2025-11-01 > cutoff 2025-10-16, so it is kept
  });
});
