import { describe, expect, it } from "vitest";
import { generateEmployees, LEVELS } from "../src/org.js";
import { buildCatalog } from "../src/catalog.js";
import { activityDelayMs, nextWorkingTime } from "../src/behavior.js";
import { Rng } from "../src/rng.js";
import { chooseTemplate, defaultBody, render } from "../src/templates.js";
import { AuditSink } from "../src/sink.js";
import { Metrics } from "../src/metrics.js";
import { SimClock, Scheduler } from "../src/clock.js";
import { ask } from "../src/dashboard/ask.js";

describe("org generator", () => {
  const emps = generateEmployees(5000, 1, "2026-10-19");
  it("is deterministic", () => {
    expect(generateEmployees(200, 7, "2026-10-19")).toEqual(generateEmployees(200, 7, "2026-10-19"));
  });
  it("gives almost everyone a more senior manager, career manager and service line leader", () => {
    const byId = new Map(emps.map((e) => [e.id, e]));
    let withMgr = 0, senior = 0;
    for (const e of emps) {
      if (e.level < 6) {
        if (e.managerId) { withMgr++; if (byId.get(e.managerId)!.level > e.level) senior++; }
        expect(e.careerManagerId).not.toBeNull();
        expect(e.sllId).not.toBeNull();
      }
      expect(e.managerId).not.toBe(e.id);
    }
    const below = emps.filter((e) => e.level < 6).length;
    expect(withMgr / below).toBeGreaterThan(0.99);
    expect(senior / withMgr).toBeGreaterThan(0.98);
  });
  it("keeps the level pyramid and a US/India-heavy geography", () => {
    const lv = LEVELS.map((l) => emps.filter((e) => e.level === l.n).length / emps.length);
    expect(lv[0]).toBeGreaterThan(lv[5]!);
    const us = emps.filter((e) => e.country === "US").length / emps.length;
    expect(us).toBeGreaterThan(0.3); expect(us).toBeLessThan(0.42);
  });
});

describe("course catalog", () => {
  const c = buildCatalog(3);
  it("has 350 unique active-ready courses covering every kind", () => {
    expect(c).toHaveLength(350);
    expect(new Set(c.map((x) => x.code)).size).toBe(350);
    for (const k of ["ANNUAL", "NEED_BASED", "NEW_HIRE", "YEARLY_COMMITMENT"]) expect(c.some((x) => x.kind === k)).toBe(true);
    expect(c.every((x) => x.launchOffset < 0)).toBe(true);
  });
  it("places courses on every escalation boundary on day one", () => {
    const offs = new Set(c.map((x) => x.dueOffset));
    for (const o of [-3, -10, -17, 14]) expect(offs.has(o)).toBe(true);
  });
  it("new-hire courses are rolling", () => {
    for (const x of c.filter((y) => y.kind === "NEW_HIRE")) { expect(x.dueOffset).toBeNull(); expect(x.rollingDays).toBeGreaterThan(0); }
  });
});

describe("learner behaviour", () => {
  it("moves activity into the local working window and off weekends", () => {
    const rng = new Rng(1);
    for (let i = 0; i < 300; i++) {
      const off = [-300, 330, 540][i % 3]!;
      const t = Date.UTC(2026, 9, 19, 0, 0) + i * 3_600_000 * 7;
      const w = nextWorkingTime(t, off, rng);
      const local = new Date(w + off * 60_000);
      expect(local.getUTCHours()).toBeGreaterThanOrEqual(8);
      expect(local.getUTCHours()).toBeLessThan(18);
      expect([0, 6]).not.toContain(local.getUTCDay());
    }
  });
  it("acts sooner when the deadline is close", () => {
    const rng = new Rng(2); const now = Date.UTC(2026, 9, 19);
    const mean = (due: number) => Array.from({ length: 2000 }, () => activityDelayMs(rng, now, due)).reduce((a, b) => a + b, 0) / 2000;
    expect(mean(now + 2 * 86_400_000)).toBeLessThan(mean(now + 200 * 86_400_000) / 5);
  });
});

describe("templates", () => {
  it("renders placeholders and falls back to en-US", () => {
    expect(render("Hi {{employee.firstName}} {{x}}", { "employee.firstName": "Una" })).toBe("Hi Una {{x}}");
    const m = new Map([["LAUNCH|en-US", 1], ["LAUNCH|en-GB", 2], ["LAUNCH|de-DE", 3]]);
    expect(chooseTemplate(m, "LAUNCH", "de-DE")).toBe(3);
    expect(chooseTemplate(m, "LAUNCH", "en-AU")).toBe(2);
    expect(chooseTemplate(m, "LAUNCH", "en-CA")).toBe(1);
    expect(chooseTemplate(m, "LAUNCH", "ja-JP")).toBe(1);
  });
  it("final escalation names the leader and cc's the chain", () => {
    const b = defaultBody("ESCALATION_3", "en-US");
    expect(b.recipients).toEqual({ to: "SERVICE_LINE_LEADER", cc: ["CAREER_MANAGER", "MANAGER"] });
    expect(b.blocks.some((x) => /terminat/i.test(x.text))).toBe(true);
  });
});

describe("audit sink", () => {
  it("keeps submissions for one entity strictly ordered under concurrency", async () => {
    const seen: string[] = [];
    const client = { submit: async (r: { entityId: string; payload: { n: number } }) => { await new Promise((res) => setTimeout(res, Math.random() * 15)); seen.push(`${r.entityId}:${r.payload.n}`); return { saved: true, version: r.payload.n, changed: true, deduplicated: false, changedPaths: [] }; } };
    const sink = new AuditSink(client as never, new SimClock(new Date(), 1), new Metrics(), { concurrency: 8, maxPending: 50 });
    for (let n = 1; n <= 20; n++) for (const id of ["a", "b", "c"]) await sink.enqueue({ entityType: "t", entityId: id, payload: { n } });
    await sink.flush();
    for (const id of ["a", "b", "c"]) expect(seen.filter((s) => s.startsWith(id)).map((s) => Number(s.split(":")[1]))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(sink.snapshot().created).toBe(60);
  });
  it("applies back-pressure instead of growing without bound", async () => {
    let inflight = 0, peak = 0;
    const client = { submit: async () => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 5)); inflight--; return { saved: true, version: 1, changed: true, deduplicated: false, changedPaths: [] }; } };
    const sink = new AuditSink(client as never, new SimClock(new Date(), 1), new Metrics(), { concurrency: 4, maxPending: 10 });
    let maxPending = 0;
    for (let i = 0; i < 100; i++) { await sink.enqueue({ entityType: "t", entityId: String(i), payload: {} }); maxPending = Math.max(maxPending, sink.snapshot().queued); }
    await sink.flush();
    expect(peak).toBeLessThanOrEqual(4); expect(maxPending).toBeLessThanOrEqual(10);
  });
});

describe("clock and scheduler", () => {
  it("changing speed does not move the clock", () => {
    const c = new SimClock(new Date("2026-10-19T00:00:00Z"), 1000);
    const before = c.now().getTime(); c.setSpeed(10); const after = c.now().getTime();
    expect(Math.abs(after - before)).toBeLessThan(2000);
    c.pause(); const p = c.now().getTime(); expect(c.now().getTime()).toBe(p);
  });
  it("runs one-off jobs at their sim time and never overlaps a job with itself", async () => {
    const clock = new SimClock(new Date("2026-10-19T00:00:00Z"), 100_000);
    const errs: unknown[] = []; const s = new Scheduler(clock, (_n, e) => errs.push(e));
    let runs = 0, concurrent = 0, maxConc = 0;
    s.every("tick", 1, async () => { concurrent++; maxConc = Math.max(maxConc, concurrent); runs++; await new Promise((r) => setTimeout(r, 400)); concurrent--; });
    let once = 0; s.at("once", new Date("2026-10-19T00:05:00Z"), async () => { once++; });
    s.start(); await new Promise((r) => setTimeout(r, 1500)); s.stop();
    expect(maxConc).toBe(1); expect(runs).toBeGreaterThan(1); expect(once).toBe(1); expect(errs).toEqual([]);
  });
});

describe("natural-language ask", () => {
  const mcp = { instructions: "audit tools", tools: async () => [{ name: "count_events", description: "count", inputSchema: { type: "object" } }], call: async (n: string, a: unknown) => ({ isError: false, data: { count: 42, echoed: a, n }, ms: 3, chars: 20 }) };
  it("refuses politely without an API key", async () => {
    await expect(ask("hi", { mcp: mcp as never, model: "m", simNow: () => "x" })).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });
  it("runs the tool loop until the model answers", async () => {
    const calls: unknown[] = [];
    const script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "count_events", input: { actorId: "svc-notification" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "There were 42 events." }] },
    ];
    const fetchImpl = (async (_u: string, init: { body: string }) => { const b = JSON.parse(init.body); calls.push(b); return new Response(JSON.stringify(script.shift()), { status: 200 }); }) as never;
    const r = await ask("how many?", { mcp: mcp as never, apiKey: "k", model: "m", simNow: () => "2026-10-19T10:00:00Z", fetchImpl });
    expect(r.answer).toBe("There were 42 events.");
    expect(r.steps).toEqual([expect.objectContaining({ tool: "count_events", ok: true })]);
    const second = calls[1] as { messages: { role: string; content: unknown }[] };
    expect(JSON.stringify(second.messages[2])).toContain("tool_result");
    expect((calls[0] as { system: string }).system).toContain("2026-10-19T10:00:00Z");
  });
  it("explains a truncated or declined answer instead of returning an empty one", async () => {
    for (const [reply, re] of [
      [{ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "" }] }, /output limit/],
      [{ stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] }, /declined.*cyber/],
    ] as const) {
      const fetchImpl = (async () => new Response(JSON.stringify(reply), { status: 200 })) as unknown as typeof fetch;
      const r = await ask("q", { mcp: mcp as never, apiKey: "k", model: "m", simNow: () => "x", fetchImpl });
      expect(r.answer).toMatch(re);
    }
  });
});
