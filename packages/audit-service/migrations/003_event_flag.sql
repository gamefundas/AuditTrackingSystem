-- Admin decisions about recorded events ("this event is invalid", "reinstate it"). audit_event is never
-- modified: a flag is a separate, append-only row that points at the event. The latest flag for an event
-- decides whether it is currently invalid. Grant the app role INSERT/SELECT only, as for audit_event.
CREATE TABLE event_flag (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,  -- also the order of decisions
  tenant_id       text        NOT NULL,
  event_id        uuid        NOT NULL,
  -- copied from the event at flag time: locate it in its partition and show it without a join
  event_ts        timestamptz NOT NULL,
  retention_class smallint    NOT NULL,
  entity_type     text        NOT NULL,
  entity_id       text        NOT NULL,
  event_version   integer     NOT NULL,
  action          text        NOT NULL CHECK (action IN ('INVALIDATE', 'REINSTATE')),
  reason          text        NOT NULL CHECK (length(btrim(reason)) >= 10),
  ticket          text,                                  -- optional incident / change reference
  actor_id        text        NOT NULL,                  -- authenticated principal that made the decision
  on_behalf_of    text,                                  -- person named by the caller (not verified by the service)
  ts              timestamptz NOT NULL,
  prev_hash       bytea,                                 -- previous flag's row_hash for this tenant
  row_hash        bytea       NOT NULL
);

-- Latest decision per event: used by every read that hides invalidated events.
CREATE INDEX event_flag_event_idx  ON event_flag (tenant_id, event_id, id DESC);
CREATE INDEX event_flag_ts_idx     ON event_flag (tenant_id, id DESC);
CREATE INDEX event_flag_entity_idx ON event_flag (tenant_id, entity_type, entity_id, id DESC);
