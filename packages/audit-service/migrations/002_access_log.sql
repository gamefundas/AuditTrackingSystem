-- Who asked for what through read channels such as MCP. Append-only by convention (grant INSERT/SELECT only).
-- Not partitioned yet: if this channel becomes high-volume, partition by month like audit_event.
CREATE TABLE access_log (
  id          uuid        PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  principal   text        NOT NULL,
  tenant_id   text,
  channel     text        NOT NULL,              -- 'mcp'
  operation   text        NOT NULL,              -- tool name
  args        jsonb,                             -- truncated to a few KB
  status      text        NOT NULL CHECK (status IN ('ok','error')),
  duration_ms integer,
  result_rows integer,
  error       text
);
CREATE INDEX access_log_ts_idx        ON access_log (ts DESC);
CREATE INDEX access_log_principal_idx ON access_log (principal, ts DESC);
