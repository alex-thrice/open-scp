export const adminFileAudit = `
CREATE TABLE openscp_admin.file_audit_policies (
  revision integer PRIMARY KEY CHECK (revision > 0),
  applied_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', statement_timestamp()),
  enabled boolean NOT NULL,
  actions text[] NOT NULL CHECK (
    cardinality(actions) <= 10 AND array_position(actions, NULL) IS NULL
    AND actions <@ ARRAY['upload', 'download', 'rename', 'move', 'copy', 'delete', 'mkdir', 'overwrite', 'list', 'preview']::text[]
  ),
  outcomes text[] NOT NULL CHECK (
    cardinality(outcomes) <= 3 AND array_position(outcomes, NULL) IS NULL
    AND outcomes <@ ARRAY['success', 'error', 'cancelled']::text[]
  ),
  retention_days integer NOT NULL CHECK (retention_days BETWEEN 1 AND 3650),
  CHECK (NOT enabled OR (cardinality(actions) > 0 AND cardinality(outcomes) > 0))
);

INSERT INTO openscp_admin.file_audit_policies (revision, enabled, actions, outcomes, retention_days)
SELECT revision, false, ARRAY['upload', 'download', 'rename', 'move', 'copy', 'delete', 'mkdir', 'overwrite'],
       ARRAY['success', 'error', 'cancelled'], 30
FROM openscp_admin.configuration WHERE singleton;

CREATE TABLE openscp_admin.file_audit_retention (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  discard_before timestamptz NOT NULL DEFAULT '-infinity'
);

INSERT INTO openscp_admin.file_audit_retention DEFAULT VALUES;

CREATE TABLE openscp_admin.file_audit_events (
  event_id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  policy_revision integer NOT NULL CHECK (policy_revision > 0),
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
  subject_id text NOT NULL CHECK (char_length(subject_id) BETWEEN 1 AND 512),
  connection_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES openscp_admin.enterprise_sessions (id) ON DELETE RESTRICT,
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  action text NOT NULL CHECK (action IN (
    'upload', 'download', 'rename', 'move', 'copy', 'delete', 'mkdir', 'overwrite', 'list', 'preview'
  )),
  side text NOT NULL CHECK (side IN ('both', 'source', 'destination')),
  source_path text CHECK (char_length(source_path) BETWEEN 1 AND 4096 AND source_path !~ '[[:cntrl:]]'),
  target_path text CHECK (char_length(target_path) BETWEEN 1 AND 4096 AND target_path !~ '[[:cntrl:]]'),
  size_bytes bigint CHECK (size_bytes BETWEEN 0 AND 9007199254740991),
  outcome text NOT NULL CHECK (outcome IN ('success', 'error', 'cancelled')),
  error_code text CHECK (error_code ~ '^[A-Za-z0-9._-]{1,96}$'),
  CHECK (side <> 'source' OR target_path IS NULL),
  CHECK (side <> 'destination' OR source_path IS NULL),
  CHECK (outcome <> 'success' OR error_code IS NULL)
);

CREATE INDEX file_audit_history ON openscp_admin.file_audit_events
  (issuer, occurred_at DESC, event_id DESC);
CREATE INDEX file_audit_operation ON openscp_admin.file_audit_events (issuer, operation_id);
CREATE INDEX file_audit_connection ON openscp_admin.file_audit_events
  (issuer, connection_id, occurred_at DESC);
CREATE INDEX file_audit_session ON openscp_admin.file_audit_events (session_id);
CREATE INDEX file_audit_expiry ON openscp_admin.file_audit_events (occurred_at);
`;
