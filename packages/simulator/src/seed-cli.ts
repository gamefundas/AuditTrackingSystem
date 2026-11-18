import { loadSimConfig } from "./config.js";
import { seedAll } from "./seed.js";

seedAll(loadSimConfig()).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
