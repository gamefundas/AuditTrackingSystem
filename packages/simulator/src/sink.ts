import type { AuditClient, SubmitRequest, SubmitResponse } from "@auditservice/client";
import type { Metrics } from "./metrics.js";
import type { SimClock } from "./clock.js";

export interface AuditStats {
  submitted: number; created: number; unchanged: number; deduplicated: number; errors: number;
  inflight: number; queued: number; p50: number; p95: number; perSecond: number;
  lastErrors: string[];
}

/**
 * Bounded-concurrency submitter that keeps submissions for the same entity strictly ordered (so versions
 * are assigned in the order the owning service made the changes) and applies back-pressure to producers.
 */
export class AuditSink {
  private active = 0;
  private waiting: (() => void)[] = [];
  private tails = new Map<string, Promise<void>>();
  private pending = 0;
  private drainWaiters: (() => void)[] = [];
  private lat: number[] = [];
  private stamps: number[] = [];
  stats = { submitted: 0, created: 0, unchanged: 0, deduplicated: 0, errors: 0 };
  lastErrors: string[] = [];

  constructor(
    private client: AuditClient,
    private clock: SimClock,
    private metrics: Metrics,
    private opts: { concurrency: number; maxPending: number },
  ) {}

  /** Resolves once the request has been accepted into the queue (not when it has been stored). */
  async enqueue(req: SubmitRequest): Promise<void> {
    while (this.pending >= this.opts.maxPending) await new Promise<void>((r) => this.drainWaiters.push(r));
    this.pending++;
    const key = `${req.entityType}\u0000${req.entityId}`;
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.run(req));
    this.tails.set(key, run);
    void run.finally(() => {
      if (this.tails.get(key) === run) this.tails.delete(key);
      this.pending--;
      this.drainWaiters.shift()?.();
    });
  }

  /** Submit several requests for the same entity in order. */
  async enqueueAll(reqs: SubmitRequest[]): Promise<void> { for (const r of reqs) await this.enqueue(r); }

  async flush(): Promise<void> {
    while (this.pending > 0) await new Promise((r) => setTimeout(r, 25));
  }

  private async acquire(): Promise<void> {
    if (this.active < this.opts.concurrency) { this.active++; return; }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.active--;
  }

  private async run(req: SubmitRequest): Promise<void> {
    await this.acquire();
    const t0 = performance.now();
    let res: SubmitResponse | undefined;
    try {
      res = await this.client.submit(req);
    } catch (e) {
      this.stats.errors++;
      this.metrics.inc("audit.errors", this.clock.now());
      this.lastErrors.unshift(`${req.entityType}/${req.entityId}: ${(e as Error).message}`);
      this.lastErrors.length = Math.min(this.lastErrors.length, 10);
    } finally {
      this.release();
    }
    const ms = performance.now() - t0;
    if (!res) return;
    this.stats.submitted++;
    this.lat.push(ms); if (this.lat.length > 500) this.lat.shift();
    this.stamps.push(Date.now()); if (this.stamps.length > 6000) this.stamps.shift();
    const now = this.clock.now();
    if (res.deduplicated) this.stats.deduplicated++;
    else if (res.saved) { this.stats.created++; this.metrics.inc("audit.created", now); this.metrics.inc(`audit.created.${req.entityType}`, now); }
    else { this.stats.unchanged++; this.metrics.inc("audit.unchanged", now); }
    this.metrics.feed("audit", {
      t: now.toISOString(), kind: res.saved ? "saved" : "skipped",
      text: `${req.action ?? "UPSERT"} ${req.entityType} ${req.entityId}`,
      meta: { version: res.version, changedPaths: res.changedPaths.slice(0, 6), ms: Math.round(ms), actor: req.actor?.name },
    }, 80);
  }

  snapshot(): AuditStats {
    const sorted = [...this.lat].sort((a, b) => a - b);
    const q = (p: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!) : 0);
    const recent = this.stamps.filter((t) => t > Date.now() - 5000).length;
    return { ...this.stats, inflight: this.active, queued: this.pending, p50: q(0.5), p95: q(0.95), perSecond: Math.round((recent / 5) * 10) / 10, lastErrors: this.lastErrors };
  }
}
