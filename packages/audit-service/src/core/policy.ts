export type OnNoChange = "skip" | "save" | "eventOnly";

export interface EntityPolicy {
  onNoChange: OnNoChange;
  ignorePaths: string[];
  arrayKeys: string[];
  snapshotEvery: number;
  retentionClass: number;
  maxPayloadBytes: number;
}

export const BUILTIN_POLICY: EntityPolicy = {
  onNoChange: "skip",
  ignorePaths: [],
  arrayKeys: ["id"],
  snapshotEvery: 50,
  retentionClass: 1,
  maxPayloadBytes: 1_048_576,
};

/** Precedence: per-request override > stored entity-type config (tenant, then '*') > built-in default. */
export function resolvePolicy(
  stored: Partial<EntityPolicy> | undefined,
  requestOnNoChange: OnNoChange | undefined,
  globalDefault: OnNoChange,
): EntityPolicy {
  const base: EntityPolicy = { ...BUILTIN_POLICY, onNoChange: globalDefault, ...stored };
  if (requestOnNoChange) base.onNoChange = requestOnNoChange;
  return base;
}

/** Bucket = the physical partition an event lands in. Keyframes are forced at bucket boundaries. */
export function bucketOf(retentionClass: number, ts: Date): string {
  const y = ts.getUTCFullYear();
  const m = String(ts.getUTCMonth() + 1).padStart(2, "0");
  return `${retentionClass}:${y}-${m}`;
}
