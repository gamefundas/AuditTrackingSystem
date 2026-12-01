import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import type { Sql } from "../db.js";
import { AuditError } from "../errors.js";
import type { Config } from "../config.js";
import { ApiKeyAuth, requireScope, resolveTenant, type Principal, type Scope } from "./auth.js";
import { PolicyStore } from "../store/policy-store.js";
import { submit } from "../store/write.js";
import * as read from "../store/read.js";
import * as flags from "../store/flags.js";
import { INVALID_FILTERS } from "../store/validity.js";
import { registerMcp } from "../mcp/server.js";

const jsonObject = z.record(z.any());

const submitBody = z.object({
  tenantId: z.string().min(1).optional(),
  entityType: z.string().min(1).max(200),
  entityId: z.string().min(1).max(500),
  payload: jsonObject,
  action: z.string().min(1).max(100).optional(),
  actor: z.object({ id: z.string().optional(), type: z.string().optional(), name: z.string().optional() }).optional(),
  reason: z.string().max(2000).optional(),
  correlationId: z.string().max(200).optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  source: z.string().max(200).optional(),
  occurredAt: z.coerce.date().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
  expectedVersion: z.number().int().min(0).optional(),
  onNoChange: z.enum(["skip", "save", "eventOnly"]).optional(),
});

const searchBody = z.object({
  tenantId: z.string().optional(),
  filters: z
    .object({
      entityType: z.string().optional(),
      entityId: z.string().optional(),
      actions: z.array(z.string()).optional(),
      actorId: z.string().optional(),
      correlationId: z.string().optional(),
      tags: z.array(z.string()).optional(),
      eventKind: z.enum(["CHANGED", "UNCHANGED_RECORDED", "EVENT_ONLY"]).optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
      occurredFrom: z.coerce.date().optional(),
      occurredTo: z.coerce.date().optional(),
      changedPathsAny: z.array(z.string()).optional(),
      invalid: z.enum(INVALID_FILTERS).optional(),
    })
    .default({}),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().optional(),
  includeDelta: z.boolean().optional(),
});

const currentSearchBody = z.object({
  tenantId: z.string().optional(),
  entityType: z.string().min(1),
  contains: jsonObject,
  limit: z.number().int().min(1).max(500).optional(),
  afterEntityId: z.string().optional(),
});

const configBody = z.object({
  tenantId: z.string().min(1).optional(),
  onNoChange: z.enum(["skip", "save", "eventOnly"]).optional(),
  ignorePaths: z.array(z.string()).optional(),
  arrayKeys: z.array(z.string()).optional(),
  snapshotEvery: z.number().int().min(1).optional(),
  retentionClass: z.number().int().min(0).optional(),
  maxPayloadBytes: z.number().int().min(1024).max(16_777_216).optional(),
});

const flagBody = z.object({
  tenantId: z.string().min(1).optional(),
  reason: z.string().trim().min(10, "reason must be at least 10 characters").max(2000),
  ticket: z.string().max(200).optional(),
  onBehalfOf: z.string().max(200).optional(),
});
const eventParams = z.object({ id: z.string().uuid() });

const entityParams = z.object({ type: z.string().min(1), id: z.string().min(1) });
const tenantQuery = z.object({ tenantId: z.string().optional() });

export interface ServerDeps {
  sql: Sql;
  cfg: Config;
  auth?: ApiKeyAuth;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { sql, cfg } = deps;
  const auth = deps.auth ?? new ApiKeyAuth(cfg.AUDIT_API_KEYS);
  const policies = new PolicyStore(sql, cfg.AUDIT_CONFIG_CACHE_TTL_SEC * 1000);
  const rd: read.ReadDeps = { sql, policies, defaultOnNoChange: cfg.AUDIT_DEFAULT_ON_NO_CHANGE };
  const wd = { sql, policies, defaultOnNoChange: cfg.AUDIT_DEFAULT_ON_NO_CHANGE };

  const app = Fastify({ logger: { level: cfg.AUDIT_LOG_LEVEL }, bodyLimit: 4 * 1024 * 1024 });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuditError) {
      if (err.status === 401) reply.header("www-authenticate", "Bearer");
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: "bad_request", message: "validation failed", details: err.issues } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "bad_request", message: (err as Error).message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal", message: "internal error" } });
  });

  const guard = (req: FastifyRequest, scope: Scope): Principal => {
    const p = auth.authenticate(req.headers.authorization);
    requireScope(p, scope);
    return p;
  };

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await sql`SELECT 1`;
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "db_unavailable" });
    }
  });

  app.post("/v1/audit", async (req, reply) => {
    const p = guard(req, "write");
    const b = submitBody.parse(req.body);
    const result = await submit(wd, {
      ...b,
      tenantId: resolveTenant(p, b.tenantId),
      payload: b.payload as never,
    });
    return reply.status(result.saved ? 201 : 200).send(result);
  });

  const entityRef = (req: FastifyRequest, p: Principal): read.EntityRef => {
    const { type, id } = entityParams.parse(req.params);
    const { tenantId } = tenantQuery.parse(req.query);
    return { tenantId: resolveTenant(p, tenantId), entityType: type, entityId: id };
  };

  app.get("/v1/entities/:type/:id", async (req) => {
    const e = entityRef(req, guard(req, "read"));
    const q = z.object({ version: z.coerce.number().int().min(1).optional(), asOf: z.coerce.date().optional() }).parse(req.query);
    return read.getState(sql, e, q);
  });

  app.get("/v1/entities/:type/:id/versions", async (req) => {
    const e = entityRef(req, guard(req, "read"));
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        beforeVersion: z.coerce.number().int().min(1).optional(),
        includeDelta: z.enum(["true", "false"]).optional(),
        invalid: z.enum(INVALID_FILTERS).optional(),
      })
      .parse(req.query);
    const items = await read.listVersions(sql, e, { ...q, includeDelta: q.includeDelta === "true" });
    return { items, nextBeforeVersion: items.length === (q.limit ?? 50) ? items[items.length - 1]?.version ?? null : null };
  });

  app.get("/v1/entities/:type/:id/changes", async (req) => {
    const e = entityRef(req, guard(req, "read"));
    const q = z.object({ sinceVersion: z.coerce.number().int().min(0).optional(), since: z.coerce.date().optional(), invalid: z.enum(INVALID_FILTERS).optional() }).parse(req.query);
    return read.changesSince(rd, e, { version: q.sinceVersion, ts: q.since }, { invalid: q.invalid });
  });

  app.get("/v1/entities/:type/:id/compare", async (req) => {
    const e = entityRef(req, guard(req, "read"));
    const q = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) }).parse(req.query);
    return read.compare(rd, e, q.from, q.to);
  });

  app.get("/v1/entities/:type/:id/verify", async (req) => {
    const e = entityRef(req, guard(req, "read"));
    const q = z.object({ deep: z.enum(["true", "false"]).optional() }).parse(req.query);
    return read.verifyChain(sql, e, { deep: q.deep === "true" });
  });

  app.post("/v1/search", async (req) => {
    const p = guard(req, "read");
    const b = searchBody.parse(req.body);
    return read.search(sql, resolveTenant(p, b.tenantId), b.filters, b);
  });

  app.post("/v1/search/current", async (req) => {
    const p = guard(req, "read");
    const b = currentSearchBody.parse(req.body);
    return read.searchCurrent(sql, resolveTenant(p, b.tenantId), b.entityType, b.contains as never, b);
  });

  app.put("/v1/config/entity-types/:type", async (req) => {
    const p = guard(req, "admin");
    const { type } = z.object({ type: z.string().min(1) }).parse(req.params);
    const b = configBody.parse(req.body);
    const tenant = b.tenantId ?? "*";
    if (tenant !== "*") resolveTenant(p, tenant); // must have access to that tenant
    else if (!p.tenants.has("*")) throw new AuditError(403, "forbidden", "global ('*') config requires a wildcard-tenant credential");
    await policies.put(tenant, type, b);
    return { tenantId: tenant, entityType: type, ...b };
  });

  // ---- admin flags: mark an event invalid / reinstate it. The event itself is never changed. ----
  const flagRoute = (action: flags.FlagAction) => async (req: FastifyRequest, reply: FastifyReply) => {
    const p = guard(req, "audit-admin");
    const { id } = eventParams.parse(req.params);
    const b = flagBody.parse(req.body);
    const flag = await flags.flagEvent(sql, {
      tenantId: resolveTenant(p, b.tenantId), eventId: id, action, reason: b.reason, ticket: b.ticket,
      actorId: p.name, onBehalfOf: b.onBehalfOf,
    });
    return reply.status(201).send(flag);
  };
  app.post("/v1/admin/events/:id/invalidate", flagRoute("INVALIDATE"));
  app.post("/v1/admin/events/:id/reinstate", flagRoute("REINSTATE"));

  app.get("/v1/admin/events/:id", async (req) => {
    const p = guard(req, "audit-admin");
    const { id } = eventParams.parse(req.params);
    const { tenantId } = tenantQuery.parse(req.query);
    return flags.getEventForAdmin(sql, resolveTenant(p, tenantId), id);
  });

  app.get("/v1/admin/invalid-events", async (req) => {
    const p = guard(req, "audit-admin");
    const q = z.object({
      tenantId: z.string().optional(), entityType: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(), beforeFlagId: z.string().regex(/^\d+$/).optional(),
    }).parse(req.query);
    return flags.listInvalidEvents(sql, resolveTenant(p, q.tenantId), q);
  });

  app.get("/v1/admin/flags", async (req) => {
    const p = guard(req, "audit-admin");
    const q = z.object({
      tenantId: z.string().optional(), eventId: z.string().uuid().optional(), entityType: z.string().optional(),
      entityId: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional(),
      beforeFlagId: z.string().regex(/^\d+$/).optional(),
    }).parse(req.query);
    return flags.listFlags(sql, resolveTenant(p, q.tenantId), q);
  });

  // Deep-verify many entities (rebuild and re-hash every version). Call repeatedly with `after` to sweep a tenant.
  app.post("/v1/admin/verify-sweep", async (req) => {
    const p = guard(req, "audit-admin");
    const b = z.object({
      tenantId: z.string().min(1).optional(), entityType: z.string().min(1).optional(),
      after: z.object({ entityType: z.string().min(1), entityId: z.string().min(1) }).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }).parse(req.body ?? {});
    return read.verifySweep(sql, resolveTenant(p, b.tenantId), b);
  });

  app.get("/v1/admin/flags/verify", async (req) => {
    const p = guard(req, "audit-admin");
    const { tenantId } = tenantQuery.parse(req.query);
    return flags.verifyFlagChain(sql, resolveTenant(p, tenantId));
  });

  if (cfg.AUDIT_MCP_ENABLED) registerMcp(app, { sql, cfg, auth, policies });

  return app;
}
