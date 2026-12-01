#!/bin/bash
# Rebuild and (re)start the simulator, optionally the audit service and/or a reseed.
#   scripts/dev/restart.sh [audit] [reseed]
# Reads AUDIT env from scripts/dev/audit.env (copy audit.env.example). Kills processes by working dir, not by name.
HERE=$(cd "$(dirname "$0")" && pwd); SIMDIR=$(cd "$HERE/../.." && pwd); AUDDIR=$(cd "$SIMDIR/../audit-service" && pwd)
LOG=${SIM_LOG_DIR:-/tmp/sim}; mkdir -p "$LOG"
PGPORT=${PGSIM_PORT:-55432}
killdir() { for p in $(ps -eo pid,args | grep '[n]ode dist/' | awk '{print $1}'); do [ "$(readlink /proc/$p/cwd)" = "$1" ] && kill $p 2>/dev/null; done; }
has() { for a in "$@"; do [ "$a" = "$WANT" ] && return 0; done; return 1; }
killdir "$SIMDIR"
if WANT=audit has "$@"; then killdir "$AUDDIR"; sleep 1
  (cd "$AUDDIR" && pnpm build >/dev/null && set -a && . "$HERE/audit.env" && set +a && setsid nohup node dist/main.js > "$LOG/audit.log" 2>&1 < /dev/null &)
  sleep 3
fi
cd "$SIMDIR" && pnpm build >/dev/null || exit 1
if WANT=reseed has "$@"; then
  node dist/seed-cli.js | tail -1
  psql -p $PGPORT -U postgres -h 127.0.0.1 -q audit -c "truncate audit_event, entity_head, access_log, event_flag"
fi
setsid nohup node dist/main.js > "$LOG/sim.log" 2>&1 < /dev/null &
sleep 5; tail -2 "$LOG/sim.log"
