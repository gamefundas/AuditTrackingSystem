#!/bin/bash
# Throwaway Postgres for development (fsync off: never use for real data). Needs postgres binaries (v14+, tested on 16).
# Usage: scripts/dev/local-postgres.sh start|stop   (data in $PGSIM_DIR, port $PGSIM_PORT)
set -e
PGBIN=${PGBIN:-/usr/lib/postgresql/16/bin}
DIR=${PGSIM_DIR:-$HOME/pgsim}; PORT=${PGSIM_PORT:-55432}
case "$1" in
  start)
    [ -d "$DIR/data" ] || { mkdir -p "$DIR"; $PGBIN/initdb -D "$DIR/data" -U postgres --auth=trust >/dev/null; }
    $PGBIN/pg_ctl -D "$DIR/data" -l "$DIR/pg.log" -w start -o "-p $PORT -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c shared_buffers=512MB -c max_connections=200"
    for db in audit audit_test compliance lms; do psql -h 127.0.0.1 -p $PORT -U postgres -tc "select 1 from pg_database where datname='$db'" | grep -q 1 || createdb -h 127.0.0.1 -p $PORT -U postgres $db; done ;;
  stop) $PGBIN/pg_ctl -D "$DIR/data" -m fast stop ;;
  *) echo "usage: $0 start|stop"; exit 1 ;;
esac
