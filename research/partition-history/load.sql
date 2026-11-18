\timing on
-- class 1: 200,000 long-lived entities x 25 versions, spread evenly over 84 months (5M rows)
INSERT INTO audit_event (id, tenant_id, entity_type, entity_id, version, ts, action, actor_id, event_kind, payload_kind,
                         delta, changed_paths, content_hash, row_hash, retention_class)
SELECT gen_random_uuid(), 't1', 'employee', 'emp-' || (g % 200000), (g / 200000) + 1,
       timestamptz '2019-12-01' + ((g / 200000) * interval '1 day' * 2555 / 25) + (g % 200000) * interval '1 second' * 3,
       'UPDATE', 'user-' || (g % 5000), 'CHANGED', 'DELTA', '{"status":["a","b"]}', '{status}',
       '\x00', '\x00', 1
FROM generate_series(0, 4999999) g;
-- class 1: 20,000 recent entities x 10 versions, all in October 2026
INSERT INTO audit_event (id, tenant_id, entity_type, entity_id, version, ts, action, actor_id, event_kind, payload_kind,
                         delta, changed_paths, content_hash, row_hash, retention_class)
SELECT gen_random_uuid(), 't1', 'employee', 'new-' || (g % 20000), (g / 20000) + 1,
       timestamptz '2026-10-01' + (g / 20000) * interval '2 days' + (g % 20000) * interval '1 second',
       'UPDATE', 'user-' || (g % 5000), 'CHANGED', 'DELTA', '{"status":["a","b"]}', '{status}', '\x00', '\x00', 1
FROM generate_series(0, 199999) g;
-- class 3: other entity types, 2M rows over 84 months; class 2: 600K rows over 12 months
INSERT INTO audit_event (id, tenant_id, entity_type, entity_id, version, ts, action, event_kind, payload_kind,
                         changed_paths, content_hash, row_hash, retention_class)
SELECT gen_random_uuid(), 't1', 'policy', 'pol-' || (g % 100000), (g / 100000) + 1,
       timestamptz '2019-12-01' + (g / 100000) * interval '127 days' + (g % 100000) * interval '1 second' * 30,
       'UPDATE', 'CHANGED', 'NONE', '{}', '\x00', '\x00', 3 FROM generate_series(0, 1999999) g;
INSERT INTO audit_event (id, tenant_id, entity_type, entity_id, version, ts, action, event_kind, payload_kind,
                         changed_paths, content_hash, row_hash, retention_class)
SELECT gen_random_uuid(), 't1', 'login', 'ses-' || (g % 300000), (g / 300000) + 1,
       timestamptz '2025-12-01' + (g / 300000) * interval '150 days' + (g % 300000) * interval '1 second' * 20,
       'LOGIN', 'EVENT_ONLY', 'NONE', '{}', '\x00', '\x00', 2 FROM generate_series(0, 599999) g;
INSERT INTO entity_head (tenant_id, entity_type, entity_id, version, first_ts, last_ts, content_hash, row_hash, snapshot, last_bucket)
SELECT tenant_id, entity_type, entity_id, max(version), min(ts), max(ts), '\x00', '\x00', '{}', ''
FROM audit_event WHERE entity_id IN ('emp-12345','new-777') GROUP BY 1,2,3;
VACUUM ANALYZE audit_event;
SELECT pg_size_pretty(sum(pg_total_relation_size(relid))) FROM pg_partition_tree('audit_event');
