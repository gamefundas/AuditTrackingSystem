import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AuditError } from "../errors.js";

/** audit-admin: flag events invalid / reinstate them, and read invalidated events. */
export type Scope = "write" | "read" | "admin" | "audit-admin";

export interface Principal {
  name: string;
  tenants: Set<string>; // "*" = any tenant
  scopes: Set<Scope>;
}

const keySchema = z.array(
  z.object({
    name: z.string().min(1),
    key: z.string().min(16, "API keys must be at least 16 characters"),
    tenants: z.array(z.string().min(1)).min(1),
    scopes: z.array(z.enum(["write", "read", "admin", "audit-admin"])).min(1),
  }),
);

/**
 * Static API-key authentication. Good enough to bootstrap and for tests; for production,
 * replace with validation of Microsoft Entra ID access tokens (JWT) mapped to the same Principal.
 */
export class ApiKeyAuth {
  private readonly entries: { digest: Buffer; principal: Principal }[];

  constructor(json: string) {
    const parsed = keySchema.parse(JSON.parse(json));
    this.entries = parsed.map((k) => ({
      digest: createHash("sha256").update(k.key).digest(),
      principal: { name: k.name, tenants: new Set(k.tenants), scopes: new Set(k.scopes) },
    }));
  }

  authenticate(header: string | undefined): Principal {
    const m = header?.match(/^Bearer\s+(.+)$/i);
    if (!m) throw new AuditError(401, "unauthorized", "missing bearer token");
    const digest = createHash("sha256").update(m[1]!).digest();
    let found: Principal | undefined;
    for (const e of this.entries) if (timingSafeEqual(e.digest, digest)) found = e.principal; // no early exit
    if (!found) throw new AuditError(401, "unauthorized", "invalid token");
    return found;
  }
}

export function requireScope(p: Principal, scope: Scope): void {
  if (!p.scopes.has(scope)) throw new AuditError(403, "forbidden", `scope '${scope}' required`);
}

/** Tenant always comes from the principal's grant; a request may only narrow it. */
export function resolveTenant(p: Principal, requested: string | undefined): string {
  if (requested) {
    if (!p.tenants.has("*") && !p.tenants.has(requested)) {
      throw new AuditError(403, "forbidden", "no access to that tenant");
    }
    return requested;
  }
  if (p.tenants.size === 1) {
    const only = [...p.tenants][0]!;
    if (only !== "*") return only;
  }
  throw new AuditError(400, "tenant_required", "tenantId is required for this credential");
}
