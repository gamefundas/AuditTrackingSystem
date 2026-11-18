-- AuditService initial schema.
--
-- audit_event: append-only history. LIST(retention_class) -> RANGE(ts, monthly).
--   Partitions are created by the maintenance role (see src/maintenance/partitions.ts),
--   NOT by this migration, and there is deliberately NO default partition
--   (DETACH PARTITION CONCURRENTLY is not allowed when one exists).
--
-- NOTE: unique constraints on a partitioned table must include the partition key
-- columns, so (entity, version) uniqueness is NOT enforced here. It is enforced by
-- the row lock on entity_head plus the version check in the write path.

CREATE TABLE audit_event (
  id              uuid        NOT NULL,                 -- UUIDv7 (time-ordered)
  tenant_id       text        NOT NULL,
  entity_type     text        NOT NULL,
  entity_id       text        NOT NULL,
  version         integer     NOT NULL,
  ts              timestamptz NOT NULL,                 -- server receive time (partition key)
  occurred_at     timestamptz,                          -- optional client-supplied event time
  action          text        NOT NULL,
  actor_id        text,
  actor_type      text,
  actor_name      text,                                 -- copied at write time
  source          text,
  correlation_id  text,
  reason          text,
  tags            text[]      NOT NULL DEFAULT '{}',
  event_kind      text        NOT NULL CHECK (event_kind IN ('CHANGED','UNCHANGED_RECORDED','EVENT_ONLY')),
  payload_kind    text        NOT NULL CHECK (payload_kind IN ('SNAPSHOT','DELTA','NONE')),
  snapshot        jsonb,
  delta           jsonb,
  payload_ref     text,                                 -- reserved: large payload offload (not implemented)
  changed_paths   text[]      NOT NULL DEFAULT '{}',
  content_hash    bytea       NOT NULL,
  prev_hash       bytea,
  row_hash        bytea       NOT NULL,
  schema_version  smallint    NOT NULL DEFAULT 1,
  retention_class smallint    NOT NULL,
  PRIMARY KEY (id, retention_class, ts)
) PARTITION BY LIST (retention_class);

-- Indexes declared on the parent are created on every partition.
CREATE INDEX audit_event_entity_idx  ON audit_event (tenant_id, entity_type, entity_id, version DESC);
CREATE INDEX audit_event_actor_idx   ON audit_event (tenant_id, actor_id, ts DESC) WHERE actor_id IS NOT NULL;
CREATE INDEX audit_event_tenant_ts   ON audit_event (tenant_id, ts DESC, id DESC);
CREATE INDEX audit_event_corr_idx    ON audit_event (tenant_id, correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX audit_event_ts_brin     ON audit_event USING brin (ts);
CREATE INDEX audit_event_paths_gin   ON audit_event USING gin (changed_paths);
CREATE INDEX audit_event_tags_gin    ON audit_event USING gin (tags);

-- entity_head: the only mutable table. One row per entity: latest version + latest payload.
-- Serializes writers per entity and gives O(1) no-change detection.
CREATE TABLE entity_head (
  tenant_id            text        NOT NULL,
  entity_type          text        NOT NULL,
  entity_id            text        NOT NULL,
  version              integer     NOT NULL,
  first_ts             timestamptz NOT NULL,
  last_ts              timestamptz NOT NULL,
  content_hash         bytea       NOT NULL,
  row_hash             bytea       NOT NULL,
  snapshot             jsonb       NOT NULL,
  last_bucket          text        NOT NULL,            -- '<retention_class>:<YYYY-MM>' of the latest event
  versions_since_snap  integer     NOT NULL DEFAULT 0,
  last_idempotency_key text,
  PRIMARY KEY (tenant_id, entity_type, entity_id)
) WITH (fillfactor = 80);

-- Optional (write-amplifying, therefore not created by default): search current state by content.
--   CREATE INDEX entity_head_snapshot_gin ON entity_head USING gin (snapshot jsonb_path_ops);

CREATE TABLE retention_class (
  id             smallint PRIMARY KEY,
  name           text     NOT NULL UNIQUE,
  retain_months  integer,                               -- NULL = keep forever
  archive        boolean  NOT NULL DEFAULT true         -- archive before dropping
);

-- Seed values are examples. Adjust to your real retention policy before enabling retention.
INSERT INTO retention_class (id, name, retain_months, archive) VALUES
  (1, 'standard',   84,   true),
  (2, 'short',      12,   true),
  (3, 'indefinite', NULL, true);

CREATE TABLE entity_type_config (
  tenant_id         text    NOT NULL DEFAULT '*',        -- '*' = applies to all tenants
  entity_type       text    NOT NULL,
  on_no_change      text    NOT NULL DEFAULT 'skip' CHECK (on_no_change IN ('skip','save','eventOnly')),
  ignore_paths      text[]  NOT NULL DEFAULT '{}',
  array_keys        text[]  NOT NULL DEFAULT '{id}',
  snapshot_every    integer NOT NULL DEFAULT 50 CHECK (snapshot_every >= 1),
  retention_class   smallint NOT NULL DEFAULT 1 REFERENCES retention_class(id),
  max_payload_bytes integer NOT NULL DEFAULT 1048576,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_type)
);

-- Lease table used for leader election of maintenance jobs (works through transaction poolers).
CREATE TABLE job_lease (
  job         text PRIMARY KEY,
  owner       text        NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- Record of purged partitions (evidence for retention and for hash-chain continuity).
CREATE TABLE purge_log (
  id             bigserial PRIMARY KEY,
  partition_name text        NOT NULL,
  retention_class smallint   NOT NULL,
  range_from     timestamptz NOT NULL,
  range_to       timestamptz NOT NULL,
  row_count      bigint      NOT NULL,
  archive_uri    text,
  archive_sha256 text,
  purged_at      timestamptz NOT NULL DEFAULT now()
);
