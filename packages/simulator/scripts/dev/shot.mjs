// Dashboard screenshot helper (needs playwright + chromium). Usage:
//   PLAYWRIGHT_DIR=/path/to/node_modules/dir node shot.mjs http://127.0.0.1:4000 out.png "#audit" 1360 1900 0
import { createRequire } from "node:module";
const require = createRequire((process.env.PLAYWRIGHT_DIR ?? process.cwd()) + "/");
const { chromium } = require("playwright");
const [,, url, out, hash = "", w = "1360", h = "1900", dark = "0"] = process.argv;
const b = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined, args: ["--no-sandbox"] });
const p = await b.newPage({ viewport: { width: Number(w), height: Number(h) }, colorScheme: dark === "1" ? "dark" : "light" });
const errs = []; p.on("pageerror", (e) => errs.push(String(e))); p.on("console", (m) => m.type() === "error" && errs.push(m.text()));
await p.goto(url + hash); await p.waitForTimeout(2500);
await p.screenshot({ path: out, fullPage: true });
console.log("errors:", errs.slice(0, 5));
await b.close();
