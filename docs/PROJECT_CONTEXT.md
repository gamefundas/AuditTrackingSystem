# Project context

Everything needed to continue this work without the original chat. Sections: requirements (verbatim), decisions,
history, measurements, backlog.

## 1. Requirements

### 1a. Audit service (earlier in the project)
- Build their own Node.js service to store and track changes to **any entity**, after finding no suitable open-source option.
- Generic audit events; complex (nested) entities; search/filter on all criteria; compare to the previous version
  ("what changed since last time"); skip saving when unchanged unless configured to always save; natural-language
  querying; retention-based purge; fast writes and reads at huge volume.
- Platform: Azure, Postgres, packaged as a Node.js service on Kubernetes (the only host). K8s CronJobs not allowed, so
  scheduled jobs run inside the pods. pg_partman / pg_cron assumed unavailable.
- Azure Blob Storage available; audit store separate from the client microservices.
- Must capture activity inside stored procedures. Postgres.js preferred. Everything runnable from the pod.
- Then: "Lets go ahead and build the MCP server" (done, `POST /mcp`).

### 1b. Peripheral services and simulation (summary)
Simulate the compliance-training system of a large professional-services firm, as clients of the audit service, so
the whole flow produces realistic audit traffic:

- **Learning management system (LMS):** the source of course progress and completion events. A **Completion
  Service** polls it every 20 minutes and records completions against employees who have compliance commitments.
- **Courses and compliance items:** courses are created through the year from firm requirements: annual,
  need-based, new-hire (ethics, independence) and yearly commitments (professional certifications). A course is
  launched for a **population** defined by rules on business group, geography, job title and so on; a compliance
  item is then created for each person in it, with due and warning dates.
- **Notification Service:** announces launches and due dates, sends a reminder at the warning date and a
  confirmation on completion. Missed deadlines escalate in three levels: the immediate manager, then the career
  manager, then the business/service-line leader (the final, most serious step).
- **Notification templates:** authored and edited by Compliance Admins.
- **What must be audited:** course and compliance-item creation and every edit before and after activation;
  template authoring and every change to its attributes, structure and content; compliance-item state changes as
  completions arrive; and the LMS progress updates themselves, even though they are system activity.
- **Scale and realism:** about 250,000 employees and about 350 active courses, with a population mix across
  geographies, service lines and levels typical of a large global firm, simulating a regular working day.
- **Dashboard:** real-time view of the day's activity, plus a separate page showing the audit trail, to test the
  audit service, its MCP server and natural-language querying.

### 1c. Handoff instructions
"Store all information about this project in git along with other changes. I am looking to move this to Claude code for further development." (This file, `CLAUDE.md`, the dev scripts and the docs are the result.)

Later (2026-11-06), when moving development to the user's own computer: "save all artifacts, research, blueprints,
design decision etc made on this thread, including the history of conversation in git so that this project can be
developed locally on my computer as a new claude project". The result: `docs/DECISIONS-2026-11.md`,
`docs/history/`, `docs/blueprint/`, `docs/assets/` and `research/federation-benchmarks/`.

## 2. Decision log
See `docs/DESIGN.md` for the audit service. Simulator decisions:
- **Three databases**: `compliance` (employees, courses, items, completions, notifications, templates, admins), `lms` (enrollments, events), `audit` (audit service). LMS is a separate HTTP service (:4101, bearer `lms-sim-token`, pull API `GET /api/v1/events?after=&limit=`).
- **Deterministic**: seeded RNG (mulberry32), seeded org/catalog; the same `SIM_SCALE` gives the same population.
- **Accelerated clock**: `SimClock` anchors real->sim time; `SIM_SPEED` default 144 (1 sim day = 10 real min). Scheduler jobs never overlap themselves.
- **Learner model**: next-activity scheduling in local working hours Mon-Fri 08-18, weekends skipped, deadline-driven delay, 5% never act, 1.5% duplicate event delivery.
- **Audit shape**: entity types `compliance_item`, `course`, `notification_template`. Baseline-first. Actors: system (`svc-completion`, `svc-notification`, `svc-course`, `svc-hr-feed`, `svc-baseline`) and 8 Compliance Admins `ADM-001..008` (type USER). Tenant `compliance`.
- **AuditSink**: per-entity ordered queue, concurrency 24, max pending 20K with back-pressure.
- **Dashboard**: single self-contained HTML (no CDN), SSE once per second, dataviz palette with light/dark. Audit page built only on an MCP client with the read key. Optional "Ask" = Anthropic Messages API tool loop over the MCP tools (`ANTHROPIC_API_KEY`).
- **Catalog**: 350 courses = 144 annual, 44 yearly commitment, 21 new-hire (rolling, due hire+30), 141 need-based; forced boundary courses so due/warning/overdue states exist on day one.
- **occurredAt filters** added to REST search and MCP tools because audit `ts` is receive time while the sim runs in accelerated time.

## 3. History of notable defects (all fixed)
Rollover reset charts after the final day; overdue seed completion share too high so L2/L3 escalations were unrealistically many (now decays with days overdue); 10:00 notification run stamped events with finish time (now `withOpTime`); dashboard HTML cached; speed changes made the clock jump; audit overview null guard; throughput gauge ring size.

## 4. Measurements (2-core sandbox, Postgres 16 with fsync off; not a benchmark)
- Full scale (250K employees): seed 122 s (7.42M items, 3.54M enrollments). One simulated day: ~399K audit events stored, ~309K emails, 0 errors. Audit HTTP ingest ~800-880 events/s. MCP queries mostly <300 ms at ~400K events.
- Scale 0.1 (25K): seed 14 s; one day ~41.6K audit events; escalations L1/L2/L3 = 820/262/126.

## 5. Backlog (prioritized)
1. Entra ID (JWT) auth mapped to the principal/tenant model; MCP OAuth discovery.
2. Run the Ask box against the live Anthropic API (only tested with a faked fetch); consider a prompt/eval set of natural-language questions with expected tool calls.
3. Exercise Dockerfile, CI workflow and Azure Blob archiver on real infrastructure (none were run in the authoring sandbox).
4. Signed hash-chain checkpoints in immutable Blob storage.
5. MCP per-key rate limiting; `access_log` partitioning/purge.
6. `search_current_state` for RETIRED courses returned empty once (unverified): reproduce and check.
7. Escalation audit events (42) vs L3 emails (126) at scale 0.1: confirm that repeated daily emails to already-L3 items intentionally don't change item state; document or adjust.
8. ~~docker-compose for local sim+audit+Postgres~~ written (`docker-compose.yml`), needs a first real `docker compose up`; dashboard replay/export for sharing.
9. Large-payload offload (`payload_ref`), per-tenant retention / legal hold, outbox relay lanes.
10. Integration patterns (agreed design, see `docs/CLIENT-GUIDE.md`): ~~standalone relay service~~ and ~~`AuditOutbox.enqueue`~~ done;
    next a generic row-change trigger + delete convention in `outbox.sql`, an ADF staging-and-merge procedure template with
    `pipeline_run` / `dataset_load` conventions, a batch submit endpoint with relay batching, an OpenAPI spec for non-Node clients.

## 6. Environment notes from the authoring sandbox
Linux container, Node 22, pnpm 10, Postgres 16 under `/usr/lib/postgresql/16/bin`. Outbound network limited to package registries and GitHub.
No container runtime. Repo: `github.com/gamefundas/AuditTrackingSystem`. Branches: `main`, `feature/mcp-server`, `feature/compliance-simulator`.
The original chat that built the first version is not committed (size, tool noise); this file replaces it.
The Claude Code session of 2026-10-18 to 2026-11-06 is kept, without tool output, in
`docs/history/2026-10-18-to-2026-11-06-claude-session.md`; its decisions are in `docs/DECISIONS-2026-11.md`.
Later sessions had a container runtime (Docker) but could not download packages inside image builds (TLS proxy),
nor DuckDB extensions from extensions.duckdb.org.
