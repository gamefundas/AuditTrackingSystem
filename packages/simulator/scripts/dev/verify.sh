#!/bin/bash
# Reseed at scale 0.1 and run one simulated day headless; prints the progress table. Run detached (setsid nohup ... &).
cd "$(dirname "$0")/../.." || exit 1
pnpm build >/dev/null || exit 1
SIM_SCALE=${SIM_SCALE:-0.1} node dist/seed-cli.js | tail -1
psql -p ${PGSIM_PORT:-55432} -U postgres -h 127.0.0.1 -q audit -c "truncate audit_event, entity_head, access_log, event_flag"
SIM_SCALE=${SIM_SCALE:-0.1} SIM_SPEED=${SIM_SPEED:-288} SIM_DAYS=1 node dist/headless.js 2>&1 | tail -25
