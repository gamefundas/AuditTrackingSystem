import { randomUUID } from "node:crypto";

export interface SubmitRequest {
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
  tenantId?: string;
  action?: string;
  actor?: { id?: string; type?: string; name?: string };
  reason?: string;
  correlationId?: string;
  tags?: string[];
  source?: string;
  occurredAt?: Date | string;
  /** Generated automatically if omitted, and reused across retries of the same call. */
  idempotencyKey?: string;
  expectedVersion?: number;
  onNoChange?: "skip" | "save" | "eventOnly";
}

export interface SubmitResponse {
  eventId: string | null;
  version: number;
  changed: boolean | null;
  saved: boolean;
  deduplicated: boolean;
  eventKind: string | null;
  payloadKind: string | null;
  changedPaths: string[];
}

export class AuditApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "AuditApiError";
  }
}

export interface AuditClientOptions {
  baseUrl: string;
  /** Called per attempt so short-lived tokens (e.g. Entra ID) can be refreshed. */
  getToken: () => string | Promise<string>;
  /** Default tenant when the credential spans several tenants. */
  tenantId?: string;
  source?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export class AuditClient {
  private readonly o: Required<Omit<AuditClientOptions, "tenantId" | "source">> & Pick<AuditClientOptions, "tenantId" | "source">;

  constructor(opts: AuditClientOptions) {
    this.o = {
      maxRetries: 4,
      baseDelayMs: 200,
      maxDelayMs: 10_000,
      timeoutMs: 10_000,
      fetch: globalThis.fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...opts,
      baseUrl: opts.baseUrl.replace(/\/+$/, ""),
    };
  }

  /**
   * Submit an entity snapshot. Safe to retry: one idempotency key is used for every attempt.
   * NOTE: the server only deduplicates a replay of the *latest* write for that entity.
   */
  async submit(req: SubmitRequest): Promise<SubmitResponse> {
    const body = JSON.stringify({
      ...req,
      tenantId: req.tenantId ?? this.o.tenantId,
      source: req.source ?? this.o.source,
      idempotencyKey: req.idempotencyKey ?? randomUUID(),
      occurredAt: req.occurredAt instanceof Date ? req.occurredAt.toISOString() : req.occurredAt,
    });
    return this.request("POST", "/v1/audit", body);
  }

  private async request(method: string, path: string, body: string): Promise<SubmitResponse> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.o.maxRetries; attempt++) {
      let retryAfterMs: number | undefined;
      try {
        const res = await this.o.fetch(this.o.baseUrl + path, {
          method,
          headers: { "content-type": "application/json", authorization: `Bearer ${await this.o.getToken()}` },
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
        if (res.ok) return (await res.json()) as SubmitResponse;

        const parsed = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
        const retryable = RETRYABLE_STATUS.has(res.status);
        const err = new AuditApiError(res.status, parsed.error?.code ?? "http_error", parsed.error?.message ?? `HTTP ${res.status}`, retryable);
        if (!retryable) throw err;
        lastErr = err;
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
      } catch (e) {
        if (e instanceof AuditApiError && !e.retryable) throw e;
        lastErr = e; // network error, timeout, or retryable status
      }
      if (attempt === this.o.maxRetries) break;
      const backoff = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** attempt);
      await this.o.sleep(retryAfterMs ?? Math.random() * backoff); // full jitter
    }
    if (lastErr instanceof AuditApiError) throw lastErr;
    throw new AuditApiError(0, "network_error", (lastErr as Error)?.message ?? "request failed", true);
  }
}
