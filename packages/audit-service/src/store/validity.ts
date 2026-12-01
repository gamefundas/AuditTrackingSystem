import type { Sql } from "../db.js";

/**
 * How a read treats events an admin flagged invalid. Default `include`: they are returned like any other event,
 * each carrying an `invalidated` marker. `exclude` leaves them out; `only` returns just them.
 */
export type InvalidFilter = "include" | "exclude" | "only";
export const INVALID_FILTERS = ["include", "exclude", "only"] as const;

/**
 * "This event is currently invalid": an INVALIDATE flag exists for it with no later flag (a REINSTATE) after it.
 * For queries whose FROM is `audit_event` without an alias.
 *
 * Written as EXISTS / NOT EXISTS on purpose: Postgres plans it as a hash (anti-)join that reads event_flag once per
 * query. A correlated "latest flag per row" subquery costs ~30 µs per row, which turned a 100k-row capped count
 * from 28 ms into 3.2 s; this form measured 39 ms (research/partition-history benchmark database).
 */
const currentlyInvalid = (sql: Sql) => sql`EXISTS (
    SELECT 1 FROM event_flag f
     WHERE f.tenant_id = audit_event.tenant_id AND f.event_id = audit_event.id AND f.action = 'INVALIDATE'
       AND NOT EXISTS (SELECT 1 FROM event_flag g
                        WHERE g.tenant_id = f.tenant_id AND g.event_id = f.event_id AND g.id > f.id))`;

/** WHERE fragment for an InvalidFilter, or null when nothing needs filtering (`include`). */
export function invalidCond(sql: Sql, filter: InvalidFilter | undefined) {
  if (filter === "exclude") return sql`NOT ${currentlyInvalid(sql)}`;
  if (filter === "only") return currentlyInvalid(sql);
  return null;
}
