import type { Sql } from "../db.js";

/**
 * Row-based lease for leader election. Works through transaction-mode poolers
 * (unlike session advisory locks) and survives pod crashes via expiry.
 */
export async function tryAcquire(sql: Sql, job: string, owner: string, ttlSec: number): Promise<boolean> {
  const r = await sql`
    INSERT INTO job_lease (job, owner, expires_at)
    VALUES (${job}, ${owner}, now() + make_interval(secs => ${ttlSec}::float8))
    ON CONFLICT (job) DO UPDATE
       SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
     WHERE job_lease.expires_at < now() OR job_lease.owner = EXCLUDED.owner
    RETURNING owner`;
  return r.length === 1;
}

async function renew(sql: Sql, job: string, owner: string, ttlSec: number): Promise<boolean> {
  const r = await sql`
    UPDATE job_lease SET expires_at = now() + make_interval(secs => ${ttlSec}::float8)
     WHERE job = ${job} AND owner = ${owner} RETURNING 1`;
  return r.length === 1;
}

async function release(sql: Sql, job: string, owner: string): Promise<void> {
  await sql`UPDATE job_lease SET expires_at = now() WHERE job = ${job} AND owner = ${owner}`;
}

/** Run `fn` only if this process holds the lease; the lease is renewed while `fn` runs. */
export async function runLeased<T>(
  sql: Sql,
  job: string,
  owner: string,
  ttlSec: number,
  fn: () => Promise<T>,
): Promise<{ ran: false } | { ran: true; result: T }> {
  if (!(await tryAcquire(sql, job, owner, ttlSec))) return { ran: false };
  const timer = setInterval(() => {
    renew(sql, job, owner, ttlSec).catch(() => {});
  }, Math.max(1000, (ttlSec * 1000) / 3));
  try {
    return { ran: true, result: await fn() };
  } finally {
    clearInterval(timer);
    await release(sql, job, owner).catch(() => {});
  }
}
