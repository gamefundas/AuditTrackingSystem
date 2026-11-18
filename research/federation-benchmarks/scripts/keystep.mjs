import { DuckDBInstance } from "@duckdb/node-api";
const inst = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false", autoload_known_extensions: "false" });
const con = await inst.connect(); const q = async (s) => (await con.runAndReadAll(s)).getRowObjectsJson();
await q(`LOAD '${process.argv[2]}'`); await q(`ATTACH 'host=127.0.0.1 port=55432 user=postgres dbname=compliance' AS compliance (TYPE postgres, READ_ONLY)`);
const t = async (label, sql) => { await q(sql); const a = []; for (let i = 0; i < 5; i++) { const t0 = performance.now(); await q(sql); a.push(performance.now() - t0); } a.sort((x, y) => x - y); console.log(label, Math.round(a[2]), "ms"); };
await t("key fetch, text filter (Tax Services / ZA / 6)", `SELECT list(id) FROM compliance.public.employee e WHERE e.service_line='Tax Services' AND e.country='ZA' AND e.level=6`);
await t("key fetch, date filter (recent hires)", `SELECT list(id) FROM compliance.public.employee e WHERE e.hire_date >= DATE '2026-10-05'`);
