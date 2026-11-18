import { AuditApiError, type AuditClient, type SubmitRequest } from "./client.js";

export interface OutboxRow {
  id: string | number;
  tenantId?: string | null;
  request: SubmitRequest;
}

export interface BatchOutcome {
  doneIds: (string | number)[];
  failed: { id: string | number; error: string }[];
}

/**
 * Storage abstraction for the client-side transactional outbox. `withBatch` must hand `work` the
 * pending rows in id order while holding an exclusive relay lock, and apply the returned outcome
 * in the same transaction (so a crash leaves rows pending, never lost).
 */
/**
 * Statuses that mean the relay's own credential is wrong (invalid key, missing scope, a tenant the key does not
 * cover), not that the row is bad. Every row behind would fail the same way, so the relay pauses and retries
 * instead of parking rows; delivery resumes on its own once the credential is fixed.
 */
const CREDENTIAL_STATUS = new Set([401, 403]);

/** True when the audit service rejected this row for its content, so retrying cannot help and it is parked. */
export function isRowRejection(e: unknown): e is AuditApiError {
  return e instanceof AuditApiError && !e.retryable && !CREDENTIAL_STATUS.has(e.status);
}

export interface OutboxStore {
  withBatch(limit: number, work: (rows: OutboxRow[]) => Promise<BatchOutcome>): Promise<number>;
}

export interface RelayOptions {
  batchSize?: number;
  idleDelayMs?: number;
  errorDelayMs?: number;
  onError?: (err: unknown) => void;
  onDelivered?: (row: OutboxRow) => void;
  onDeadLetter?: (row: OutboxRow, error: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Drains an outbox into the audit service, preserving order and stopping at the first transient failure. */
export class OutboxRelay {
  private running = false;
  /** Set when the last round stopped on an error, so the loop waits errorDelayMs before the next one. */
  private stalled = false;
  private loop: Promise<void> = Promise.resolve();
  private readonly o: Required<Omit<RelayOptions, "onError" | "onDelivered" | "onDeadLetter">> & Pick<RelayOptions, "onError" | "onDelivered" | "onDeadLetter">;

  constructor(
    private readonly store: OutboxStore,
    private readonly client: AuditClient,
    opts: RelayOptions = {},
  ) {
    this.o = { batchSize: 50, idleDelayMs: 500, errorDelayMs: 2000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...opts };
  }

  /** Process one batch. Returns the number of rows examined (0 = idle). */
  async drainOnce(): Promise<number> {
    this.stalled = false;
    return this.store.withBatch(this.o.batchSize, async (rows) => {
      const outcome: BatchOutcome = { doneIds: [], failed: [] };
      for (const row of rows) {
        try {
          // Stable key per outbox row: a retry after a crash can never create a second event.
          await this.client.submit({ ...row.request, tenantId: row.request.tenantId ?? row.tenantId ?? undefined, idempotencyKey: `outbox:${row.id}` });
          outcome.doneIds.push(row.id);
          this.o.onDelivered?.(row);
        } catch (e) {
          if (isRowRejection(e)) {
            // Poison message (validation, size...): park it so it cannot block the queue.
            outcome.failed.push({ id: row.id, error: `${e.status} ${e.code}: ${e.message}` });
            this.o.onDeadLetter?.(row, e.message);
            continue;
          }
          // Transient, or the relay's credential is rejected: stop to preserve order and retry the rest after
          // errorDelayMs. Nothing is parked, so fixing the key resumes delivery without re-queuing rows.
          this.stalled = true;
          this.o.onError?.(e);
          break;
        }
      }
      return outcome;
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        try {
          const n = await this.drainOnce();
          if (this.stalled) {
            // Without this a full batch (n == batchSize) would retry at once, in a tight loop.
            this.stalled = false;
            await this.o.sleep(this.o.errorDelayMs);
          } else if (n < this.o.batchSize) await this.o.sleep(this.o.idleDelayMs);
        } catch (e) {
          this.o.onError?.(e);
          await this.o.sleep(this.o.errorDelayMs);
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }
}
