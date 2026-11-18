import { DuckDBInstance } from "@duckdb/node-api";
const inst = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false", autoload_known_extensions: "false" });
const con = await inst.connect();
const q = async (s) => (await con.runAndReadAll(s)).getRowObjectsJson();
console.log((await q("SELECT version() v, current_setting('allow_unsigned_extensions') unsigned_allowed"))[0]);
await q(`LOAD '${process.argv[2]}'`);
console.log(await q("SELECT extension_name, loaded, extension_version, install_mode FROM duckdb_extensions() WHERE extension_name='postgres_scanner'"));
