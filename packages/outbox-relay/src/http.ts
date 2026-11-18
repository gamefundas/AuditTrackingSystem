import { createServer, type Server } from "node:http";
import type { RelayService } from "./service.js";

/** /healthz: the process is up. /readyz: relays are running. /status: per-source counters and backlog. */
export function createHttpServer(svc: RelayService): Server {
  return createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET") return send(405, { error: "method not allowed" });
    if (path === "/healthz") return send(200, { status: "ok" });
    if (path === "/readyz" || path === "/status") {
      svc.status().then(
        (s) => (path === "/readyz" ? send(s.started ? 200 : 503, { status: s.started ? "ready" : "stopped" }) : send(200, s)),
        (e) => send(500, { error: (e as Error).message }),
      );
      return;
    }
    send(404, { error: "not found" });
  });
}
