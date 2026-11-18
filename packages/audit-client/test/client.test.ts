import { describe, expect, it, vi } from "vitest";
import { AuditApiError, AuditClient, OutboxRelay, type BatchOutcome, type OutboxRow, type OutboxStore } from "../src/index.js";

const ok = (body: object, status = 201) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (status: number, code = "x", headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code, message: code } }), { status, headers });
const result = { eventId: "e", version: 1, changed: true, saved: true, deduplicated: false, eventKind: "CHANGED", payloadKind: "SNAPSHOT", changedPaths: [] };
const req = { entityType: "t", entityId: "1", payload: { a: 1 } };

function client(fetchImpl: typeof fetch, extra = {}) {
  const sleeps: number[] = [];
  const c = new AuditClient({
    baseUrl: "http://audit.local/", getToken: () => "tok", fetch: fetchImpl, baseDelayMs: 10,
    sleep: async (ms) => void sleeps.push(ms), ...extra,
  });
  return { c, sleeps };
}

describe("AuditClient", () => {
  it("sends auth, tenant and a generated idempotency key", async () => {
    const f = vi.fn(async () => ok(result));
    await client(f as never, { tenantId: "tA", source: "svc" }).c.submit(req);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://audit.local/v1/audit");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ tenantId: "tA", source: "svc", entityId: "1" });
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("retries transient failures with the SAME idempotency key", async () => {
    const f = vi.fn().mockResolvedValueOnce(fail(503)).mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(ok(result));
    const { c, sleeps } = client(f as never);
    expect((await c.submit(req)).version).toBe(1);
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    const keys = f.mock.calls.map((call) => JSON.parse((call[1] as RequestInit).body as string).idempotencyKey);
    expect(new Set(keys).size).toBe(1);
  });

  it("does not retry client errors", async () => {
    const f = vi.fn(async () => fail(400, "bad_request"));
    await expect(client(f as never).c.submit(req)).rejects.toMatchObject({ status: 400, code: "bad_request", retryable: false });
    expect(f).toHaveBeenCalledTimes(1);
    const g = vi.fn(async () => fail(409, "version_conflict"));
    await expect(client(g as never).c.submit(req)).rejects.toBeInstanceOf(AuditApiError);
    expect(g).toHaveBeenCalledTimes(1);
  });

  it("honours Retry-After and gives up after maxRetries", async () => {
    const f = vi.fn(async () => fail(429, "rate", { "retry-after": "2" }));
    const { c, sleeps } = client(f as never, { maxRetries: 2 });
    await expect(c.submit(req)).rejects.toMatchObject({ status: 429, retryable: true });
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it("reports network failures as retryable errors after exhausting retries", async () => {
    const f = vi.fn(async () => { throw new TypeError("fetch failed"); });
    await expect(client(f as never, { maxRetries: 1 }).c.submit(req)).rejects.toMatchObject({ status: 0, code: "network_error", retryable: true });
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe("OutboxRelay", () => {
  function fakeStore(rows: OutboxRow[]) {
    const state = { pending: [...rows], done: [] as (string | number)[], failed: [] as { id: string | number; error: string }[] };
    const store: OutboxStore = {
      async withBatch(limit, work) {
        const batch = state.pending.slice(0, limit);
        if (!batch.length) return 0;
        const out: BatchOutcome = await work(batch);
        state.pending = state.pending.filter((r) => !out.doneIds.includes(r.id) && !out.failed.some((f) => f.id === r.id));
        state.done.push(...out.doneIds);
        state.failed.push(...out.failed);
        return batch.length;
      },
    };
    return { store, state };
  }
  const row = (id: number): OutboxRow => ({ id, request: { entityType: "t", entityId: String(id), payload: { id } } });

  it("delivers in order with a stable per-row idempotency key", async () => {
    const f = vi.fn(async () => ok(result));
    const { store, state } = fakeStore([row(1), row(2), row(3)]);
    const relay = new OutboxRelay(store, client(f as never).c);
    expect(await relay.drainOnce()).toBe(3);
    expect(state.done).toEqual([1, 2, 3]);
    const keys = f.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string).idempotencyKey);
    expect(keys).toEqual(["outbox:1", "outbox:2", "outbox:3"]);
  });

  it("stops at the first transient failure to preserve order", async () => {
    const f = vi.fn().mockResolvedValueOnce(ok(result)).mockResolvedValue(fail(503));
    const { store, state } = fakeStore([row(1), row(2), row(3)]);
    const errors: unknown[] = [];
    const relay = new OutboxRelay(store, client(f as never, { maxRetries: 0 }).c, { onError: (e) => errors.push(e) });
    await relay.drainOnce();
    expect(state.done).toEqual([1]);
    expect(state.pending.map((r) => r.id)).toEqual([2, 3]); // 3 was NOT sent ahead of 2
    expect(errors).toHaveLength(1);
  });

  it.each([401, 403])("pauses on a rejected credential (%i) without parking any row", async (status) => {
    const f = vi.fn().mockResolvedValue(fail(status, status === 401 ? "unauthorized" : "forbidden"));
    const { store, state } = fakeStore([row(1), row(2)]);
    const errors: unknown[] = [];
    const relay = new OutboxRelay(store, client(f as never).c, { onError: (e) => errors.push(e) });
    await relay.drainOnce();
    expect(state.failed).toEqual([]);
    expect(state.done).toEqual([]);
    expect(state.pending.map((r) => r.id)).toEqual([1, 2]);
    expect(f).toHaveBeenCalledTimes(1); // stopped at the first row; the second was not tried
    expect(errors[0]).toMatchObject({ status });
  });

  it("waits errorDelayMs after a stalled round, even when the batch was full, then resumes", async () => {
    // Two 401s (e.g. the key is being rotated), then the key works.
    const f = vi.fn().mockResolvedValueOnce(fail(401)).mockResolvedValueOnce(fail(401)).mockImplementation(async () => ok(result));
    const { store, state } = fakeStore([row(1), row(2), row(3)]);
    const sleeps: number[] = [];
    const relay = new OutboxRelay(store, client(f as never).c, {
      batchSize: 2, idleDelayMs: 500, errorDelayMs: 2000,
      sleep: async (ms) => { sleeps.push(ms); await new Promise((r) => setImmediate(r)); },
    });
    relay.start();
    while (state.done.length < 3) await new Promise((r) => setImmediate(r));
    await relay.stop();
    expect(state.done).toEqual([1, 2, 3]);
    expect(state.failed).toEqual([]);
    expect(sleeps.slice(0, 2)).toEqual([2000, 2000]); // never retried a full batch straight away
  });

  it("parks poison messages instead of blocking the queue", async () => {
    const f = vi.fn().mockResolvedValueOnce(fail(400, "bad_request")).mockResolvedValue(ok(result));
    const { store, state } = fakeStore([row(1), row(2)]);
    await new OutboxRelay(store, client(f as never).c).drainOnce();
    expect(state.failed).toHaveLength(1);
    expect(state.failed[0]).toMatchObject({ id: 1 });
    expect(state.done).toEqual([2]);
  });
});
