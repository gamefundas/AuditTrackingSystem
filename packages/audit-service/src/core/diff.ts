import * as jdp from "jsondiffpatch";
import { canonicalize, type Json } from "./canonical.js";

export type Delta = Record<string, unknown>;

export interface Differ {
  /** undefined when there is no difference. */
  diff(left: Json, right: Json): Delta | undefined;
  /** Returns a new object; `left` is not mutated. */
  patch(left: Json, delta: Delta): Json;
}

const cache = new Map<string, Differ>();

/**
 * Differ whose array matching uses the first present key from `arrayKeys`
 * (e.g. ["id","sku"]) as item identity; items without any key match only when identical.
 * Strings are never text-diffed, so deltas always carry the old and new values.
 */
export function getDiffer(arrayKeys: readonly string[]): Differ {
  const cacheKey = arrayKeys.join("\u0000");
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const inst = jdp.create({
    objectHash: (item: object) => {
      const rec = item as Record<string, unknown>;
      for (const k of arrayKeys) {
        const v = rec[k];
        if (v !== undefined && v !== null) return `${k}=${String(v)}`;
      }
      return canonicalize(item);
    },
    // The base entry point has no text diffing (that is `jsondiffpatch/with-text-diffs`), so strings
    // are always replaced whole and deltas carry both the old and the new value.
    arrays: { detectMove: false, includeValueOnMove: false },
  });

  const differ: Differ = {
    diff: (l, r) => inst.diff(l, r) as Delta | undefined,
    patch: (l, d) => inst.patch(structuredClone(l), d as never) as Json,
  };
  cache.set(cacheKey, differ);
  return differ;
}

/**
 * Flatten a jsondiffpatch delta into searchable paths. Every ancestor path is included, so a
 * change to `address.city` yields ["address", "address.city"]; array elements use `[]`:
 * a change to `lines[sku=A].qty` yields ["lines", "lines[]", "lines[].qty"].
 */
export function changedPaths(delta: Delta | undefined): string[] {
  const out = new Set<string>();
  if (!delta) return [];
  walk(delta, [], out);
  return [...out].sort();
}

function add(segs: string[], out: Set<string>): void {
  for (let i = 1; i <= segs.length; i++) out.add(join(segs.slice(0, i)));
}

function join(segs: string[]): string {
  let s = "";
  for (const seg of segs) s += seg === "[]" ? "[]" : s ? "." + seg : seg;
  return s;
}

function walk(node: Record<string, unknown>, prefix: string[], out: Set<string>): void {
  const isArrayDelta = node["_t"] === "a";
  for (const [k, v] of Object.entries(node)) {
    if (k === "_t") continue;
    const segs = isArrayDelta ? [...prefix, "[]"] : [...prefix, k];
    if (Array.isArray(v)) add(segs, out); // added / modified / deleted / moved leaf
    else if (v && typeof v === "object") {
      add(segs, out);
      walk(v as Record<string, unknown>, segs, out);
    }
  }
}
