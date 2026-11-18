/**
 * Size-capping for tool output. Large results waste the model's context and can crowd out the
 * answer, so lists are trimmed (with a corrected resume token) and oversized single payloads are replaced
 * by a hint instead of being silently cut mid-JSON.
 */
export interface ToolOutput {
  data: Record<string, unknown>;
  /** Key holding the list that may be trimmed. */
  listKey?: "items" | "events";
  /** Called with the kept list items; returns fields to overwrite (e.g. a corrected cursor). */
  resume?: (kept: any[]) => Record<string, unknown>;
  rows?: number;
}

export function capOutput(out: ToolOutput, maxChars: number): { text: string; truncated: boolean } {
  let text = JSON.stringify(out.data);
  if (text.length <= maxChars) return { text, truncated: false };

  const key = out.listKey;
  const list = key ? out.data[key] : undefined;
  if (key && Array.isArray(list) && list.length > 1) {
    let kept = list;
    let data: Record<string, unknown> = out.data;
    while (kept.length > 1) {
      kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)));
      data = {
        ...out.data, [key]: kept, ...(out.resume ? out.resume(kept) : {}),
        truncated: true,
        truncationNote: `Result exceeded ${maxChars} characters; showing the first ${kept.length} of ${list.length} items. Continue from the resume token or narrow the filters.`,
      };
      text = JSON.stringify(data);
      if (text.length <= maxChars) return { text, truncated: true };
    }
  }
  return {
    text: JSON.stringify({
      truncated: true,
      sizeChars: text.length,
      note: `Result is larger than the ${maxChars}-character limit and was not returned. Request a narrower view (fewer fields via list_fields + compare_versions, a smaller limit, or without includeDelta).`,
    }),
    truncated: true,
  };
}
