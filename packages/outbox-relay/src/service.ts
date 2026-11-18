import postgres from "postgres";
import { AuditApiError, AuditClient, OutboxRelay } from "@auditservice/client";
import { PostgresOutboxStore } from "@auditservice/client/postgres";
import type { RelayConfig, SourceConfig } from "./config.js";

export type Logger = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

export const jsonLogger: Logger = (level, msg, fields) =>
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }) + "\n");

export interface SourceStatus {
  name: string;
  table: string;
  /** Delivered / parked / transient errors since this process started. */
  delivered: number;
  deadLettered: number;
  errors: number;
  lastDeliveredAt: string | null;
  lastError: { at: string; message: string } | null;
  /** Read from the outbox table at status time; null when the database cannot be reached. */
  reachable: boolean;
  pending: number | null;
  failed: number | null;
  oldestPendingSeconds: number | null;
}

interface Running {
  cfg: SourceConfig;
  sql: postgres.Sql;
  store: PostgresOutboxStore;
  relay: OutboxRelay;
  stats: Omit<SourceStatus, "name" | "table" | "reachable" | "pending" | "failed" | "oldestPendingSeconds">;
  lastLogged: { message: string; at: number } | null;
}

export interface RelayServiceDeps {
  logger?: Logger;
  fetch?: typeof fetch;
}

/**
 * Runs one OutboxRelay per configured database. Several replicas of this service can run at once:
 * the relay's transaction-level advisory lock lets only one of them drain a given outbox per round.
 */
export class RelayService {
  private readonly sources: Running[] = [];
  private purgeTimer: NodeJS.Timeout | undefined;
  private started = false;
  private readonly log: Logger;

  constructor(private readonly cfg: RelayConfig, deps: RelayServiceDeps = {}) {
    this.log = deps.logger ?? jsonLogger;
    for (const s of cfg.sources) {
      const sql = postgres(s.databaseUrl, {
        max: s.poolMax, prepare: s.prepare, onnotice: () => {}, idle_timeout: 60, connect_timeout: 10,
        connection: { application_name: `outbox-relay:${s.name}` },
      });
      const store = new PostgresOutboxStore(sql, s.table);
      const client = new AuditClient({
        baseUrl: cfg.audit.url, getToken: () => cfg.audit.apiKey, tenantId: s.tenantId, source: s.source ?? `outbox:${s.name}`,
        timeoutMs: cfg.audit.timeoutMs, maxRetries: cfg.audit.maxRetries, ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      const run: Running = {
        cfg: s, sql, store, relay: undefined as unknown as OutboxRelay, lastLogged: null,
        stats: { delivered: 0, deadLettered: 0, errors: 0, lastDeliveredAt: null, lastError: null },
      };
      run.relay = new OutboxRelay(store, client, {
        batchSize: s.batchSize, idleDelayMs: s.idleDelayMs, errorDelayMs: s.errorDelayMs,
        onDelivered: () => { run.stats.delivered++; run.stats.lastDeliveredAt = new Date().toISOString(); },
        onDeadLetter: (row, error) => {
          run.stats.deadLettered++;
          this.log("warn", "outbox row parked (status=failed)", { source: s.name, outboxId: String(row.id), entityType: row.request.entityType, entityId: row.request.entityId, error });
        },
        onError: (e) => this.onError(run, e),
      });
      this.sources.push(run);
    }
  }

  /** Transient errors repeat every retry round; log a given message at most once a minute per source. */
  private onError(run: Running, e: unknown): void {
    // Keep the HTTP status in the message: "401 unauthorized: invalid token" says what to fix.
    const message = e instanceof AuditApiError ? `${e.status} ${e.code}: ${e.message}` : (e as Error)?.message ?? String(e);
    run.stats.errors++;
    run.stats.lastError = { at: new Date().toISOString(), message };
    const now = Date.now();
    if (!run.lastLogged || run.lastLogged.message !== message || now - run.lastLogged.at > 60_000) {
      run.lastLogged = { message, at: now };
      this.log("error", "outbox delivery paused; will retry", { source: run.cfg.name, error: message });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const r of this.sources) r.relay.start();
    this.purgeTimer = setInterval(() => void this.purgeOnce(), this.cfg.purgeIntervalMinutes * 60_000);
    this.purgeTimer.unref();
    this.log("info", "outbox relay started", { sources: this.sources.map((r) => r.cfg.name), auditUrl: this.cfg.audit.url });
  }

  /** Stops every relay after its current batch, then closes the database pools. */
  async stop(): Promise<void> {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    await Promise.all(this.sources.map((r) => r.relay.stop()));
    await Promise.all(this.sources.map((r) => r.sql.end({ timeout: 5 })));
    this.started = false;
    this.log("info", "outbox relay stopped");
  }

  /** Deletes delivered rows older than each source's purgeDoneAfterHours. Safe to run from every replica. */
  async purgeOnce(): Promise<Record<string, number | string>> {
    const out: Record<string, number | string> = {};
    for (const r of this.sources) {
      try {
        out[r.cfg.name] = await r.store.purgeDone(r.cfg.purgeDoneAfterHours);
      } catch (e) {
        out[r.cfg.name] = `error: ${(e as Error).message}`;
      }
    }
    return out;
  }

  async status(): Promise<{ started: boolean; sources: SourceStatus[] }> {
    const sources = await Promise.all(this.sources.map(async (r): Promise<SourceStatus> => {
      const base = { name: r.cfg.name, table: r.cfg.table, ...r.stats };
      try {
        const [q] = await Promise.race([
          r.sql.unsafe(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
                               count(*) FILTER (WHERE status = 'failed')::int AS failed,
                               extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'pending'))::float8 AS oldest
                          FROM ${r.cfg.table}`),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("status query timed out")), 3000).unref()),
        ]);
        return { ...base, reachable: true, pending: q!.pending, failed: q!.failed, oldestPendingSeconds: q!.oldest === null ? null : Math.round(q!.oldest) };
      } catch {
        return { ...base, reachable: false, pending: null, failed: null, oldestPendingSeconds: null };
      }
    }));
    return { started: this.started, sources };
  }
}
