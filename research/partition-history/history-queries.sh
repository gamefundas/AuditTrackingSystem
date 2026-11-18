#!/bin/bash
# Entity-history query cost across 183 partitions. Run setup.sql then load.sql first (from this directory).
# Prints, per query shape: rows, partitions scanned, buffers touched, planning ms, median execution ms (5 runs).
set -e
P="psql -h ${PGHOST:-127.0.0.1} -p ${PGPORT:-55432} -U ${PGUSER:-postgres} -d partbench -At"
T=$(mktemp -d)
run() { # label entity extra-where limit
  local q="SELECT id, version, ts, action FROM audit_event WHERE tenant_id='t1' AND entity_type='employee' AND entity_id='$2' $3 ORDER BY version DESC LIMIT $4"
  $P -c "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) $q" > "$T/plan.json"
  for i in 1 2 3 4 5; do $P -c "EXPLAIN (ANALYZE, FORMAT JSON) $q"; done > "$T/times.json"
  node -e '
    const fs = require("fs"); const [label, dir] = process.argv.slice(1);
    const plan = JSON.parse(fs.readFileSync(dir + "/plan.json", "utf8"))[0];
    const t = fs.readFileSync(dir + "/times.json", "utf8").trim().split(/\n(?=\[)/).map((s) => JSON.parse(s)[0]["Execution Time"]).sort((a, b) => a - b);
    let scans = 0; const walk = (n) => { if (/Index|Seq/.test(n["Node Type"])) scans++; (n.Plans || []).forEach(walk); }; walk(plan.Plan);
    console.log([label, "rows=" + plan.Plan["Actual Rows"], "partitions_scanned=" + scans,
      "buffers=" + (plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"]),
      "plan_ms=" + plan["Planning Time"].toFixed(2), "exec_ms_median=" + t[2].toFixed(2)].join("  "));
  ' "$1" "$T"
}
FT=$($P -c "select first_ts from entity_head where entity_id='emp-12345'")
FN=$($P -c "select first_ts from entity_head where entity_id='new-777'")
run "long-lived, no ts bound            " emp-12345 "" 50
run "long-lived, ts>=first_ts (as code) " emp-12345 "AND ts >= '$FT'" 50
run "long-lived, + retention_class=1    " emp-12345 "AND ts >= '$FT' AND retention_class=1" 50
run "recent, no ts bound                " new-777 "" 50
run "recent, ts>=first_ts (as code)     " new-777 "AND ts >= '$FN'" 50

echo "--- prepared statement, default plan_cache_mode (one connection, 10 calls, different entities) ---"
{ echo "PREPARE h(text, text, text, timestamptz) AS SELECT id, version, ts FROM audit_event WHERE tenant_id=\$1 AND entity_type=\$2 AND entity_id=\$3 AND ts >= \$4 ORDER BY version DESC LIMIT 50;"
  for i in $(seq 1 10); do echo "EXPLAIN (ANALYZE, SUMMARY ON, TIMING OFF) EXECUTE h('t1','employee','emp-$((i*7))','2019-12-01');"; done
} | $P | grep -E "Planning|Execution" | paste - -
rm -rf "$T"
