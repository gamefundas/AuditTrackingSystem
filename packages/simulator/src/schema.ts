export const COMPLIANCE_DDL = `
CREATE TABLE IF NOT EXISTS employee (
  id               integer PRIMARY KEY,
  first_name       text NOT NULL,
  last_name        text NOT NULL,
  email            text NOT NULL,
  service_line     text NOT NULL,
  country          text NOT NULL,
  region           text NOT NULL,
  locale           text NOT NULL,
  utc_offset_min   smallint NOT NULL,
  level            smallint NOT NULL,
  title            text NOT NULL,
  hire_date        date NOT NULL,
  manager_id       integer,
  career_manager_id integer,
  sll_id           integer,
  is_cpa           boolean NOT NULL DEFAULT false,
  status           text NOT NULL DEFAULT 'ACTIVE'
);
CREATE INDEX IF NOT EXISTS employee_pop_idx ON employee (service_line, country, level);
CREATE INDEX IF NOT EXISTS employee_hire_idx ON employee (hire_date);

CREATE TABLE IF NOT EXISTS course (
  code             text PRIMARY KEY,
  name             text NOT NULL,
  category         text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('ANNUAL','NEED_BASED','NEW_HIRE','YEARLY_COMMITMENT')),
  status           text NOT NULL CHECK (status IN ('DRAFT','ACTIVE','RETIRED')),
  rules            jsonb NOT NULL,
  rolling          boolean NOT NULL DEFAULT false,      -- new-hire courses: due = hire date + rolling_days
  rolling_days     integer,
  launch_date      date,
  due_date         date,
  warn_days        integer NOT NULL DEFAULT 14,
  steps            integer NOT NULL DEFAULT 1,
  duration_min     integer NOT NULL DEFAULT 30,
  owner_id         text NOT NULL,
  description      text NOT NULL DEFAULT '',
  rule_version     integer NOT NULL DEFAULT 1,
  audit_started    boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS compliance_item (
  id               bigserial PRIMARY KEY,
  course_code      text NOT NULL REFERENCES course(code),
  employee_id      integer NOT NULL,
  status           text NOT NULL CHECK (status IN ('ASSIGNED','IN_PROGRESS','COMPLETE','OUT_OF_SCOPE','WAIVED')),
  progress         smallint NOT NULL DEFAULT 0,
  assigned_at      timestamptz NOT NULL,
  due_date         date NOT NULL,
  warn_date        date NOT NULL,
  completed_at     timestamptz,
  score            smallint,
  escalation_level smallint NOT NULL DEFAULT 0,
  escalated_at     timestamptz,
  reminded_at      timestamptz,
  launch_notified_at     timestamptz,
  completion_notified_at timestamptz,
  audited          boolean NOT NULL DEFAULT false,
  rule_version     integer NOT NULL DEFAULT 1,
  UNIQUE (course_code, employee_id)
);
CREATE INDEX IF NOT EXISTS item_employee_idx ON compliance_item (employee_id);
CREATE INDEX IF NOT EXISTS item_open_due_idx ON compliance_item (due_date) WHERE status IN ('ASSIGNED','IN_PROGRESS');
CREATE INDEX IF NOT EXISTS item_open_warn_idx ON compliance_item (warn_date) WHERE status IN ('ASSIGNED','IN_PROGRESS') AND reminded_at IS NULL;
CREATE INDEX IF NOT EXISTS item_launch_notify_idx ON compliance_item (course_code) WHERE launch_notified_at IS NULL;
CREATE INDEX IF NOT EXISTS item_completion_notify_idx ON compliance_item (completed_at) WHERE status = 'COMPLETE' AND completion_notified_at IS NULL;

CREATE TABLE IF NOT EXISTS completion (
  id               bigserial PRIMARY KEY,
  item_id          bigint NOT NULL,
  employee_id      integer NOT NULL,
  course_code      text NOT NULL,
  completed_at     timestamptz NOT NULL,
  score            smallint,
  lms_event_seq   bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS completion_item_idx ON completion (item_id);

CREATE TABLE IF NOT EXISTS poll_state (name text PRIMARY KEY, last_seq bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS notification_template (
  id               text PRIMARY KEY,
  kind             text NOT NULL,
  locale           text NOT NULL,
  name             text NOT NULL,
  status           text NOT NULL CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  version          integer NOT NULL DEFAULT 1,
  body             jsonb NOT NULL,
  updated_by       text NOT NULL,
  audit_started    boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification (
  id               bigserial PRIMARY KEY,
  sent_at          timestamptz NOT NULL,
  kind             text NOT NULL,
  level            smallint,
  employee_id      integer NOT NULL,
  recipient_id     integer NOT NULL,
  item_id          bigint,
  course_code      text,
  template_id      text,
  subject          text
);
CREATE INDEX IF NOT EXISTS notification_sent_idx ON notification (sent_at);
CREATE INDEX IF NOT EXISTS notification_item_idx ON notification (item_id);

CREATE TABLE IF NOT EXISTS compliance_admin (
  id text PRIMARY KEY, name text NOT NULL, region text NOT NULL
);
`;

export const LMS_DDL = `
CREATE TABLE IF NOT EXISTS enrollment (
  id               bigserial PRIMARY KEY,
  employee_id      integer NOT NULL,
  course_code      text NOT NULL,
  assigned_at      timestamptz NOT NULL,
  due_date         date NOT NULL,
  progress         smallint NOT NULL DEFAULT 0,
  status           text NOT NULL DEFAULT 'ASSIGNED',
  steps            smallint NOT NULL DEFAULT 1,
  utc_offset_min   smallint NOT NULL DEFAULT 0,
  next_activity_at timestamptz,
  UNIQUE (employee_id, course_code)
);
CREATE INDEX IF NOT EXISTS enrollment_next_idx ON enrollment (next_activity_at) WHERE status <> 'COMPLETED' AND next_activity_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS event (
  seq              bigserial PRIMARY KEY,
  enrollment_id    bigint NOT NULL,
  employee_id      integer NOT NULL,
  course_code      text NOT NULL,
  type             text NOT NULL CHECK (type IN ('PROGRESS','COMPLETED')),
  progress         smallint NOT NULL,
  score            smallint,
  occurred_at      timestamptz NOT NULL
);
`;
