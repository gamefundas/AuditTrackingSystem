import type { AuditMcp } from "./mcp-client.js";

export interface AskDeps {
  mcp: AuditMcp;
  apiKey?: string;
  model: string;
  simNow: () => string;
  fetchImpl?: typeof fetch;
}
export interface AskStep { tool: string; args: unknown; ok: boolean; chars: number; ms: number }
export interface AskResult { answer: string; steps: AskStep[]; model: string }

/**
 * Natural-language questions: a Claude model is given the audit MCP tools and answers by calling them.
 * Nothing here interprets language itself; without an API key the endpoint says so.
 */
export async function ask(question: string, d: AskDeps): Promise<AskResult> {
  if (!d.apiKey) throw Object.assign(new Error("Set ANTHROPIC_API_KEY to enable the Ask box here, or connect Claude Desktop / Claude Code to the audit service's /mcp endpoint."), { status: 501 });
  const f = d.fetchImpl ?? fetch;
  const tools = (await d.mcp.tools()).map((t) => ({ name: t.name, description: `${t.title ? t.title + ". " : ""}${t.description ?? ""}`, input_schema: t.inputSchema }));
  const system = `${d.mcp.instructions}\n\nContext: this is a simulation of a firm's compliance-training system. The simulated clock currently reads ${d.simNow()} (UTC). Questions that mention dates or times mean SIMULATED time, which is what the 'occurredAt' field and the occurredFrom/occurredTo filters use. Audit 'ts' is real wall-clock receive time and is rarely what the user means. Answer concisely, name entities by id, and say when a result was truncated or capped.`;
  const messages: unknown[] = [{ role: "user", content: question }];
  const steps: AskStep[] = [];
  for (let turn = 0; turn < 10; turn++) {
    const res = await f("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": d.apiKey, "anthropic-version": "2023-06-01" },
      // current models think by default and thinking counts against max_tokens, so leave room for it
      body: JSON.stringify({ model: d.model, max_tokens: 16000, system, tools, messages }),
    });
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { content: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[]; stop_reason: string; stop_details?: { category?: string | null } | null };
    if (body.stop_reason === "refusal") {
      return { answer: `The model declined to answer this question${body.stop_details?.category ? ` (${body.stop_details.category})` : ""}. Try rephrasing it.`, steps, model: d.model };
    }
    if (body.stop_reason === "max_tokens") {
      return { answer: "The answer hit the output limit before it was complete; try a narrower question.", steps, model: d.model };
    }
    // the whole assistant turn goes back unchanged (thinking blocks included), as the API requires
    messages.push({ role: "assistant", content: body.content });
    const uses = body.content.filter((c) => c.type === "tool_use");
    if (body.stop_reason !== "tool_use" || !uses.length) {
      return { answer: body.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim(), steps, model: d.model };
    }
    const results = [];
    for (const u of uses) {
      const r = await d.mcp.call(u.name!, u.input ?? {});
      steps.push({ tool: u.name!, args: u.input, ok: !r.isError, chars: r.chars, ms: r.ms });
      results.push({ type: "tool_result", tool_use_id: u.id, is_error: r.isError, content: typeof r.data === "string" ? r.data : JSON.stringify(r.data) });
    }
    messages.push({ role: "user", content: results });
  }
  return { answer: "I could not finish within the tool-call limit; try a narrower question.", steps, model: d.model };
}
