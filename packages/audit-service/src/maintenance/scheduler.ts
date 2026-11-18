import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import type { Sql } from "../db.js";
import type { Config } from "../config.js";
import { runLeased } from "./lease.js";
import { ensurePartitions } from "./partitions.js";
import { runRetention } from "./retention.js";
import { createArchiver, type Archiver } from "./archiver.js";

export interface MaintenanceHandle {
  runOnce(): Promise<void>;
  stop(): Promise<void>;
}

type Logger = { info: (o: object | string, m?: string) => void; error: (o: object | string, m?: string) => void };

/**
 * In-process scheduler (no Kubernetes CronJobs / pg_cron needed). Every pod runs this loop;
 * a database lease ensures only one pod executes each job at a time.
 */
export function startMaintenance(sql: Sql, cfg: Config, log: Logger, archiver: Archiver = createArchiver(cfg)): MaintenanceHandle {
  const owner = `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  let current: Promise<void> = Promise.resolve();

  async function runOnce(): Promise<void> {
    try {
      const parts = await runLeased(sql, "partitions", owner, 120, () =>
        ensurePartitions(sql, { monthsAhead: cfg.AUDIT_PARTITION_MONTHS_AHEAD }),
      );
      if (parts.ran && parts.result.created.length) log.info({ created: parts.result.created }, "partitions created");

      if (cfg.AUDIT_RETENTION_ENABLED) {
        const ret = await runLeased(sql, "retention", owner, 900, () =>
          runRetention({
            sql, archiver, dryRun: cfg.AUDIT_RETENTION_DRY_RUN,
            log: (m, x) => log.info(x ?? {}, m),
          }),
        );
        if (ret.ran && ret.result.considered.length) log.info({ report: ret.result }, "retention run");
      }
    } catch (err) {
      log.error({ err }, "maintenance run failed");
    }
  }

  function schedule(delayMs: number): void {
    if (stopping) return;
    timer = setTimeout(() => {
      current = runOnce().finally(() => schedule(cfg.AUDIT_MAINTENANCE_INTERVAL_SEC * 1000 + Math.random() * 5000));
    }, delayMs);
  }

  schedule(0);
  return {
    runOnce,
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
