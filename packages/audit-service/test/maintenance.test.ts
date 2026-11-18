import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./helpers.js";
import { PolicyStore } from "../src/store/policy-store.js";
import { submit, type WriteDeps } from "../src/store/write.js";
import * as read from "../src/store/read.js";
import { runLeased, tryAcquire } from "../src/maintenance/lease.js";
import { ensurePartitions } from "../src/maintenance/partitions.js";
import { runRetention } from "../src/maintenance/retention.js";
import { LocalFsArchiver, NoopArchiver } from "../src/maintenance/archiver.js";

let t: TestDb;
let wd: WriteDeps;
let dir: string;
const at = (iso: string): WriteDeps => ({ ...wd, now: () => new Date(iso) });
const partitions = async () =>
  (await t.sql`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema() AND c.relname ~ '^audit_event_rc\\d+_\\d{4}_\\d{2}$' ORDER BY 1`).map((r) => r.relname as string);

beforeAll(async () => {
  t = await createTestDb();
  wd = { sql: t.sql, policies: new PolicyStore(t.sql, 0), defaultOnNoChange: "skip" };
  dir = await mkdtemp(path.join(tmpdir(), "audit-archive-"));
});
afterAll(async () => {
  await t.drop();
  await rm(dir, { recursive: true, force: true });
});

describe("partitions", () => {
  it("ensurePartitions is idempotent and creates the requested horizon for every retention class", async () => {
    const now = new Date("2030-05-10T00:00:00Z");
    const first = await ensurePartitions(t.sql, { monthsAhead: 2, now });
    expect(first.created.filter((n) => /_\d{4}_\d{2}$/.test(n))).toHaveLength(9); // 3 classes x 3 months
    const second = await ensurePartitions(t.sql, { monthsAhead: 2, now });
    expect(second.created).toEqual([]);
    expect(await partitions()).toContain("audit_event_rc3_2030_07");
  });

  it("concurrent creation is safe", async () => {
    const now = new Date("2031-01-10T00:00:00Z");
    await Promise.all(Array.from({ length: 6 }, () => ensurePartitions(t.sql, { monthsAhead: 1, now })));
    expect(await partitions()).toContain("audit_event_rc1_2031_02");
  });
});

describe("lease", () => {
  it("allows exactly one owner at a time, the owner to re-enter, and takeover after expiry", async () => {
    expect(await tryAcquire(t.sql, "job-x", "pod-1", 60)).toBe(true);
    expect(await tryAcquire(t.sql, "job-x", "pod-2", 60)).toBe(false);
    expect(await tryAcquire(t.sql, "job-x", "pod-1", 60)).toBe(true);
    await t.sql`UPDATE job_lease SET expires_at = now() - interval '1 second' WHERE job = 'job-x'`;
    expect(await tryAcquire(t.sql, "job-x", "pod-2", 60)).toBe(true);
  });

  it("runLeased skips when another pod holds the lease and releases afterwards", async () => {
    expect(await tryAcquire(t.sql, "job-y", "pod-1", 60)).toBe(true);
    expect((await runLeased(t.sql, "job-y", "pod-2", 60, async () => 1)).ran).toBe(false);
    await t.sql`DELETE FROM job_lease WHERE job = 'job-y'`;
    const r = await runLeased(t.sql, "job-y", "pod-2", 60, async () => 42);
    expect(r).toEqual({ ran: true, result: 42 });
    expect(await tryAcquire(t.sql, "job-y", "pod-3", 60)).toBe(true); // released
  });

  it("only one of many concurrent runners executes the job", async () => {
    let runs = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runLeased(t.sql, "job-z", `pod-${i}`, 60, async () => {
          runs++;
          await new Promise((r) => setTimeout(r, 100));
        }),
      ),
    );
    expect(results.filter((r) => r.ran)).toHaveLength(1);
    expect(runs).toBe(1);
  });
});

describe("retention", () => {
  // retention_class 2 = 'short' (12 months)
  const seed = async () => {
    for (const [i, iso] of ["2020-01-15T10:00:00Z", "2020-02-15T10:00:00Z", "2020-03-15T10:00:00Z"].entries()) {
      await submit(at(iso), { tenantId: "tA", entityType: "short-lived", entityId: "r1", payload: { i } });
    }
  };

  it("dry run reports but never drops", async () => {
    await wd.policies.put("*", "short-lived", { retentionClass: 2 });
    await seed();
    const before = await partitions();
    const rep = await runRetention({ sql: t.sql, archiver: new NoopArchiver(), dryRun: true, now: new Date("2026-10-16T00:00:00Z") });
    expect(rep.considered.map((c) => c.action)).toEqual(["would-purge", "would-purge", "would-purge"]);
    expect(await partitions()).toEqual(before);
  });

  it("refuses to purge archive-required classes without an archive backend", async () => {
    const rep = await runRetention({ sql: t.sql, archiver: new NoopArchiver(), dryRun: false, now: new Date("2026-10-16T00:00:00Z") });
    expect(rep.considered.every((c) => c.action === "skipped")).toBe(true);
    expect(await partitions()).toContain("audit_event_rc2_2020_01");
  });

  it("archives (gzipped NDJSON), detaches, drops, and logs expired partitions only", async () => {
    // a current-month event in the same class must survive
    await submit(at("2026-10-10T10:00:00Z"), { tenantId: "tA", entityType: "short-lived", entityId: "r2", payload: { fresh: true } });
    const rep = await runRetention({ sql: t.sql, archiver: new LocalFsArchiver(dir), dryRun: false, now: new Date("2026-10-16T00:00:00Z") });
    expect(rep.considered.filter((c) => c.action === "purged").map((c) => c.partition)).toEqual([
      "audit_event_rc2_2020_01", "audit_event_rc2_2020_02", "audit_event_rc2_2020_03",
    ]);

    const left = await partitions();
    expect(left).not.toContain("audit_event_rc2_2020_01");
    expect(left).toContain("audit_event_rc2_2026_10");

    const log = await t.sql`SELECT partition_name, row_count, archive_uri, archive_sha256 FROM purge_log ORDER BY partition_name`;
    expect(log).toHaveLength(3);
    expect(log[0]!.row_count).toBe("1"); // bigint arrives as string

    const file = await readFile(path.join(dir, "audit_event_rc2_2020_01.ndjson.gz"));
    const lines = gunzipSync(file).toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ entity_id: "r1", version: 1, tenant_id: "tA" });
  });

  it("current data is intact and purged history reports 410, not corrupt data", async () => {
    const e = { tenantId: "tA", entityType: "short-lived", entityId: "r1" };
    expect((await read.getState(t.sql, e, {})).state).toEqual({ i: 2 }); // head survives
    await expect(read.getState(t.sql, e, { version: 1 })).rejects.toMatchObject({ status: 410, code: "history_purged" });
    const fresh = await read.getState(t.sql, { ...e, entityId: "r2" }, {});
    expect(fresh.state).toEqual({ fresh: true });
  });
});
