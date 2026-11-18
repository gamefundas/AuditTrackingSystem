import { createHash, randomBytes } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/**
 * Deterministic JSON serialization (key order sorted by UTF-16 code units, as in RFC 8785;
 * numbers use the ECMAScript serialization). `undefined` object members are omitted.
 * Throws on NaN/Infinity/functions/symbols/bigint.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new Error("Non-finite number is not valid JSON");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return "[" + value.map((v) => (v === undefined ? "null" : canonicalize(v))).join(",") + "]";
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
    }
    default:
      throw new Error(`Unsupported value type: ${typeof value}`);
  }
}

export function sha256(data: string | Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

/**
 * Return a deep copy of `value` with the given paths removed.
 * Paths use dots for properties and `[]` to traverse arrays, e.g. "meta.updatedAt", "lines[].etag".
 */
export function stripPaths<T>(value: T, paths: readonly string[]): T {
  if (paths.length === 0) return value;
  const copy = structuredClone(value);
  for (const p of paths) {
    const segs = p.split(".").filter(Boolean);
    removeAt(copy, segs);
  }
  return copy;
}

function removeAt(node: unknown, segs: string[]): void {
  if (segs.length === 0 || node === null || typeof node !== "object") return;
  const [head, ...rest] = segs as [string, ...string[]];
  const isArr = head.endsWith("[]");
  const key = isArr ? head.slice(0, -2) : head;
  const obj = node as Record<string, unknown>;
  if (rest.length === 0) {
    delete obj[key];
    return;
  }
  const child = obj[key];
  if (isArr) {
    if (Array.isArray(child)) for (const el of child) removeAt(el, rest);
  } else {
    removeAt(child, rest);
  }
}

/** RFC 9562 UUIDv7: 48-bit unix ms timestamp + random. Time-ordered for index locality. */
export function uuidv7(now: number = Date.now()): string {
  const b = randomBytes(16);
  b[0] = (now / 2 ** 40) & 0xff;
  b[1] = (now / 2 ** 32) & 0xff;
  b[2] = (now / 2 ** 24) & 0xff;
  b[3] = (now / 2 ** 16) & 0xff;
  b[4] = (now / 2 ** 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
