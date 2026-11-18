// Minimal Trino REST client: POST the statement, follow nextUri until done, collect rows as objects.
export async function trino(sql, { url = "http://127.0.0.1:8090", session = {} } = {}) {
  const headers = { "X-Trino-User": "bench", "Content-Type": "text/plain" };
  const sess = Object.entries(session).map(([k, v]) => `${k}=${v}`).join(",");
  if (sess) headers["X-Trino-Session"] = sess;
  let res = await (await fetch(`${url}/v1/statement`, { method: "POST", headers, body: sql })).json();
  let cols, rows = [];
  for (;;) {
    if (res.error) throw new Error(`Trino: ${res.error.message}`);
    if (res.columns) cols = res.columns.map((c) => c.name);
    if (res.data) rows.push(...res.data);
    if (!res.nextUri) break;
    res = await (await fetch(res.nextUri, { headers })).json();
  }
  return rows.map((r) => Object.fromEntries(r.map((v, i) => [cols[i], v])));
}

if (process.argv[2] === "explain") {
  const SMALL = `e.service_line = 'Tax Services' AND e.country = 'ZA' AND e.level = 6`;
  for (const [name, sql] of [
    ["S2 cross-database join", `SELECT e.id, count(*) n FROM compliance.public.employee e JOIN lms.public.enrollment en ON en.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`],
    ["S6 same-database join", `SELECT e.id, count(*) n FROM compliance.public.employee e JOIN compliance.public.compliance_item i ON i.employee_id = e.id WHERE ${SMALL} GROUP BY e.id`],
  ]) {
    const plan = (await trino(`EXPLAIN ${sql}`))[0]["Query Plan"];
    console.log(`\n===== ${name}\n` + plan.split("\n").filter((l) => /TableScan|ScanFilter|Join|dynamicFilter|query=|DynamicFilter|Aggregat|Fragment|table = |constraint/i.test(l)).map((l) => l.slice(0, 230)).join("\n"));
  }
}
