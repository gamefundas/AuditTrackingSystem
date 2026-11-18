-- Client-side transactional outbox for auditing changes made INSIDE stored procedures.
-- Run in the CLIENT service's database (not the audit store). Create the table first with
-- outboxDdl() from "@auditservice/client/postgres".
--
-- Why an outbox: the audit record is written in the SAME transaction as the business change, so the
-- two commit or roll back together. A relay inside the client service (OutboxRelay) then delivers rows
-- to the audit service over HTTP, in order, with a stable idempotency key per row.
--
-- ORDERING RULE: call audit_outbox_add() AFTER the statement that updates the entity row. That UPDATE
-- holds the row lock until commit, so two transactions touching the same entity cannot interleave, and
-- outbox ids for one entity are therefore in commit order.

CREATE OR REPLACE FUNCTION audit_outbox_add(
  p_entity_type text,
  p_entity_id   text,
  p_payload     jsonb,
  p_action      text   DEFAULT NULL,
  p_reason      text   DEFAULT NULL,
  p_tags        text[] DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO audit_outbox
    (tenant_id, entity_type, entity_id, payload, action, reason, tags, actor_id, actor_name, actor_type, correlation_id)
  VALUES
    (nullif(current_setting('app.audit_tenant', true), ''),
     p_entity_type, p_entity_id, p_payload, p_action, p_reason, p_tags,
     nullif(current_setting('app.audit_actor_id', true), ''),
     nullif(current_setting('app.audit_actor_name', true), ''),
     nullif(current_setting('app.audit_actor_type', true), ''),
     nullif(current_setting('app.audit_correlation_id', true), ''))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- The application sets the actor per transaction (SET LOCAL is pooler-safe):
--   BEGIN;
--   SELECT set_config('app.audit_actor_id', 'u-123', true), set_config('app.audit_actor_type', 'USER', true),
--          set_config('app.audit_tenant', 'tenantA', true);
--   CALL approve_policy(42);
--   COMMIT;

-- ---- EXAMPLE (replace with your own tables/procedures) ----
CREATE TABLE IF NOT EXISTS example_policy (
  id          bigint PRIMARY KEY,
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'DRAFT',
  approved_at timestamptz
);

CREATE OR REPLACE PROCEDURE example_approve_policy(p_policy_id bigint)
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE example_policy SET status = 'APPROVED', approved_at = now() WHERE id = p_policy_id;
  PERFORM audit_outbox_add(
    'policy', p_policy_id::text,
    (SELECT to_jsonb(p) - 'approved_at' FROM example_policy p WHERE id = p_policy_id),  -- drop volatile fields
    'APPROVE', 'approved via stored procedure');
END $$;
