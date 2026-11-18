import { loadRelayConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { jsonLogger, RelayService } from "./service.js";

const cfg = (() => {
  try {
    return loadRelayConfig();
  } catch (e) {
    jsonLogger("error", (e as Error).message);
    process.exit(1);
  }
})();

const svc = new RelayService(cfg);
svc.start();
const server = createHttpServer(svc);
server.listen(cfg.port, cfg.host, () => jsonLogger("info", "http listening", { host: cfg.host, port: cfg.port }));

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    jsonLogger("info", `received ${sig}, finishing current batches`);
    server.close();
    svc.stop().then(() => process.exit(0), () => process.exit(1));
  });
}
