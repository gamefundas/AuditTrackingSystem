DROP DATABASE IF EXISTS partbench;
CREATE DATABASE partbench;
\c partbench
\ir ../../packages/audit-service/migrations/001_init.sql
-- 84 monthly partitions for class 1 (standard) and class 3 (indefinite), 12 for class 2 (short)
DO $$
DECLARE c int; m int; months int; f timestamptz; parent text;
BEGIN
  FOR c IN 1..3 LOOP
    parent := 'audit_event_c' || c;
    EXECUTE format('CREATE TABLE %I PARTITION OF audit_event FOR VALUES IN (%s) PARTITION BY RANGE (ts)', parent, c);
    months := CASE c WHEN 2 THEN 12 ELSE 84 END;
    FOR m IN 0..months LOOP   -- one spare future month
      f := date_trunc('month', timestamptz '2026-11-01') - make_interval(months => months - 1 - m);
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent || '_' || to_char(f, 'YYYY_MM'), parent, f, f + interval '1 month');
    END LOOP;
  END LOOP;
END $$;
SELECT count(*) AS partitions FROM pg_inherits;
