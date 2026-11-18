# Sending audit events: which path to use

Every audit event ends up as one `POST /v1/audit` call to the audit service. What differs is **who makes that
call and when**, and that decides whether the audit entry is atomic with your change.

| The change… | Use | Who calls the audit API |
|---|---|---|
| is written to your service's own Postgres and must be audited | **Outbox**: `AuditOutbox.enqueue()` in the same transaction | the relay |
| is made by a stored procedure or a data-changing function | **Outbox**: `audit_outbox_add()` in the same transaction | the relay |
| is written to Postgres by an ADF pipeline | **Outbox**, from the merge procedure the pipeline calls | the relay |
| is not in your Postgres (an external API, Blob, a message) | **Direct**: `AuditClient.submit()` after the work succeeds | your service |
| is low-stakes, where a rare missed entry is acceptable | **Direct**: `AuditClient.submit()` | your service |

Two rules:

1. **Never both for one change.** Calling `enqueue()` / `audit_outbox_add()` *and* `submit()` for the same change
   records it twice.
2. **Mixing within a service is fine.** A service can use the outbox for its database changes and `submit()` for
   things that are not stored there, such as "notification email sent".

Whichever path you use, send the entity's **full current state** as `payload`, not the change. The audit service
works out what changed, skips identical submissions (per the entity type's `onNoChange` policy) and keeps the history.

## Direct: `AuditClient.submit()`

```ts
import { AuditClient } from "@auditservice/client";

const audit = new AuditClient({
  baseUrl: process.env.AUDIT_URL!,
  getToken: () => process.env.AUDIT_API_KEY!,   // called per attempt, so short-lived tokens can be refreshed
  tenantId: "compliance",
  source: "course-service",
});

await sql.begin(async (tx) => {
  await tx`UPDATE course SET due_days = ${days} WHERE code = ${code}`;
});
const course = await loadCourse(code);
await audit.submit({
  entityType: "course", entityId: code, payload: course,
  action: "DUE_DATE_EXTENDED", actor: { id: user.id, name: user.name, type: "USER" },
  correlationId: requestId,
});
```

- Retries timeouts, 408/425/429 and 5xx with jittered backoff (5 attempts by default), reusing one idempotency key.
- The entry is visible as soon as the call returns.
- **Not atomic with your commit.** If the audit service stays unavailable through every retry, `submit()` throws
  and the change has no audit entry unless you handle it.
- When the call can be repeated by your platform (a Function retry, a redelivered message), pass an
  `idempotencyKey` derived from that message's id, so the repeat is recognised. The service only recognises a
  repeat of the entity's **latest** write.
- Use `expectedVersion` for optimistic concurrency; it is only available on this path.

## Outbox: `AuditOutbox.enqueue()` and `audit_outbox_add()`

### One-time setup in each client database

```ts
import { outboxDdl } from "@auditservice/client/postgres";
await sql.unsafe(outboxDdl());          // audit_outbox table; re-running it also upgrades older tables
```

For stored procedures, also run [`docs/outbox.sql`](outbox.sql), which creates `audit_outbox_add()`. It lives in
the client's database, never in the audit store.

### From application code

```ts
import { AuditOutbox } from "@auditservice/client/postgres";
const outbox = new AuditOutbox({ tenantId: "compliance" });

await sql.begin(async (tx) => {
  await tx`UPDATE course SET due_days = ${days} WHERE code = ${code}`;
  const [c] = await tx`SELECT to_jsonb(c) AS state FROM course c WHERE code = ${code}`;
  await outbox.enqueue(tx, {
    entityType: "course", entityId: code, payload: c!.state,
    action: "DUE_DATE_EXTENDED", actor: { id: user.id, name: user.name, type: "USER" },
    correlationId: requestId, reason: "extended by admin",
  });
});   // the change and its audit row commit together, or neither does
```

- Pass the **transaction** (`tx`), not the pool. With the pool the row still reaches the outbox, but it is no longer
  atomic with the change.
- `enqueue` takes the same fields as `submit()` except `idempotencyKey` (the relay uses `outbox:<id>`),
  `expectedVersion`, `onNoChange` and `source` (set per database in the relay config).
- Call it **after** the statement that changes the entity row: that row's lock keeps changes to one entity in order.

### From stored procedures and functions

```sql
-- the caller sets who and why, once per transaction (pooler-safe):
SELECT set_config('app.audit_actor_id', 'u-123', true),
       set_config('app.audit_actor_type', 'USER', true),
       set_config('app.audit_tenant', 'compliance', true),
       set_config('app.audit_correlation_id', 'req-42', true);

-- inside the procedure, after the change:
UPDATE policy SET status = 'APPROVED' WHERE id = p_id;
PERFORM audit_outbox_add('policy', p_id::text,
        (SELECT to_jsonb(p) FROM policy p WHERE id = p_id),   -- full current state
        'APPROVE', 'approved by committee');
```

- One business entity can span several tables (a policy and its clauses). Build one JSON document for it, so the
  trail reads per policy, not per table row.
- A function can call `audit_outbox_add()` too, if it is `VOLATILE` and runs in a read-write transaction.

## Delivering the outbox: the relay

Rows reach the audit service through `OutboxRelay`, which reads pending rows in id order, sends each with the key
`outbox:<id>`, marks it `done`, parks a row the service rejects as `failed`, and stops at the first temporary
failure so order is kept. If the audit service rejects the relay's own credential (401 or 403: a wrong or expired
key, a key without the `write` scope, or a tenant the key doesn't cover), the relay treats that like a temporary
failure: it parks nothing, waits `errorDelayMs` and tries again, and delivery resumes by itself once the key is
fixed. Run it one of two ways.

**In your own Node service**, if it owns the database:

```ts
import { AuditClient, OutboxRelay } from "@auditservice/client";
import { PostgresOutboxStore } from "@auditservice/client/postgres";
new OutboxRelay(new PostgresOutboxStore(sql), audit).start();
```

**As the standalone relay service** (`packages/outbox-relay`, image `docker/outbox-relay.Dockerfile`), for
databases with no Node service of their own: stored-procedure databases, shared or legacy databases, ADF targets.
One deployment serves any number of databases.

### Relay configuration

Set `RELAY_CONFIG_FILE` (path to a JSON file, e.g. a mounted ConfigMap) or `RELAY_CONFIG` (inline JSON). Secrets
are referenced by environment-variable name (`…Env`), which Kubernetes fills from a Secret:

```json
{
  "audit": { "url": "http://audit-service:8080", "apiKeyEnv": "AUDIT_API_KEY" },
  "port": 8081,
  "sources": [
    { "name": "policy-db", "databaseUrlEnv": "POLICY_DB_URL", "tenantId": "compliance", "source": "policy-db" },
    { "name": "hr-db", "databaseUrlEnv": "HR_DB_URL", "tenantId": "compliance", "table": "audit.audit_outbox", "prepare": false }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `audit.url`, `audit.apiKey` / `audit.apiKeyEnv` | required | Audit service base URL and its write key |
| `audit.timeoutMs`, `audit.maxRetries` | 10000, 4 | Per-call timeout and retries before a round pauses |
| `port`, `host` | 8081, 0.0.0.0 | HTTP endpoints below |
| `purgeIntervalMinutes` | 60 | How often delivered rows are deleted |
| `sources[].name` | required | Unique name, used in logs, `/status` and the default `source` |
| `sources[].databaseUrl` / `databaseUrlEnv` | required | Connection to that client database |
| `sources[].table` | `audit_outbox` | Outbox table; schema-qualify it when several sources share one database |
| `sources[].tenantId` | none | Tenant for rows that do not carry one |
| `sources[].source` | `outbox:<name>` | Recorded as each event's `source` |
| `sources[].batchSize`, `idleDelayMs`, `errorDelayMs` | 50, 500, 2000 | Rows per round; wait when idle; wait after an error |
| `sources[].purgeDoneAfterHours` | 24 | Age at which delivered rows are deleted |
| `sources[].poolMax`, `prepare` | 2, true | Connections per database; `false` behind a transaction-mode pooler |

### Running it

- **Replicas:** run two or more for availability. Each round takes a transaction-level advisory lock per outbox, so
  only one replica drains a given outbox at a time and another takes over if it dies. Delivery stays in order and
  each row is sent once.
- **Database role:** the relay needs only `SELECT, UPDATE, DELETE` on the outbox table, plus `USAGE` on its schema.
- **Network:** the relay needs to reach every configured database and the audit service.
- **Endpoints:** `/healthz` (process up, for liveness), `/readyz` (relays running, for readiness), and `/status`:
  per database, rows delivered, parked and failed-transiently since start, the last error, and from the table
  itself the `pending` and `failed` counts and the age of the oldest pending row (`reachable: false` if the
  database cannot be queried).
- **Alert on:** `oldestPendingSeconds` growing (the audit service or a database is unreachable, or the relay's key
  is rejected: `lastError` then starts with `401` or `403`), `failed` above 0 (a parked row needs attention), and
  `reachable: false`.
- **Shutdown:** on SIGTERM it finishes the current batch for each database, then exits.
- **Logs:** one JSON object per line on stdout. A repeating error is logged at most once a minute per database.

Kubernetes sketch:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: outbox-relay }
spec:
  replicas: 2
  selector: { matchLabels: { app: outbox-relay } }
  template:
    metadata: { labels: { app: outbox-relay } }
    spec:
      containers:
        - name: relay
          image: <registry>/auditservice-outbox-relay:<tag>
          env:
            - { name: RELAY_CONFIG_FILE, value: /config/relay.json }
            - { name: AUDIT_API_KEY, valueFrom: { secretKeyRef: { name: outbox-relay, key: audit-api-key } } }
            - { name: POLICY_DB_URL, valueFrom: { secretKeyRef: { name: outbox-relay, key: policy-db-url } } }
          ports: [{ containerPort: 8081 }]
          livenessProbe: { httpGet: { path: /healthz, port: 8081 } }
          readinessProbe: { httpGet: { path: /readyz, port: 8081 } }
          volumeMounts: [{ name: config, mountPath: /config }]
      volumes: [{ name: config, configMap: { name: outbox-relay } }]
```

### Handling a parked row

A row the audit service rejects for its content (bad payload, too large) is marked `failed` with the reason in
`last_error`, and the rows behind it keep flowing. Credential errors are not parked (see above). One consequence:
a row whose `tenant_id` the relay's key doesn't cover gets 403 and holds up the rows behind it in that outbox until
the key is given that tenant, or until you park the row yourself
(`UPDATE audit_outbox SET status = 'failed', last_error = 'tenant not covered' WHERE id = …`). That entity's history is missing the change until the row is
fixed and resent:

```sql
SELECT id, entity_type, entity_id, last_error FROM audit_outbox WHERE status = 'failed';
-- fix the cause (or the row's payload), then:
UPDATE audit_outbox SET status = 'pending' WHERE id = 12345;
```

## Limits to know

- **One relay per outbox at a time.** That keeps strict order, and caps throughput per database at what one
  sequential stream of HTTP calls can do (about 800-880 events/s measured in the authoring sandbox). A batch
  endpoint and parallel lanes are planned.
- **Repeat detection checks the latest write only.** A resend that arrives after a newer write to the same entity
  is stored again.
- **Outbox rows created before `actor_type` existed** need `outboxDdl()` re-run once, which adds the column.
  Re-run `outbox.sql` too, so `audit_outbox_add()` records `app.audit_actor_type`.
