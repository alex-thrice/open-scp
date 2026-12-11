export const adminOperations = `
CREATE TABLE openscp_admin.enterprise_sessions (
  id uuid PRIMARY KEY,
  gateway_id uuid NOT NULL,
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
  subject_id text NOT NULL CHECK (char_length(subject_id) BETWEEN 1 AND 512),
  connection_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL,
  lease_until timestamptz NOT NULL,
  closed_at timestamptz,
  close_requested_at timestamptz,
  close_reason text CHECK (close_reason IN ('closed', 'revoked', 'expired', 'logout', 'manual', 'lost')),
  terminal_open boolean NOT NULL DEFAULT false,
  transfer_count integer NOT NULL DEFAULT 0 CHECK (transfer_count BETWEEN 0 AND 1000),
  membership_hash text CHECK (membership_hash ~ '^[0-9a-f]{64}$'),
  file_audit_revision integer CHECK (file_audit_revision > 0),
  file_audit_available boolean,
  file_audit_lost bigint CHECK (file_audit_lost BETWEEN 0 AND 9007199254740991),
  CHECK (started_at <= checked_at AND checked_at <= lease_until),
  CHECK (lease_until <= checked_at + interval '60 seconds'),
  CHECK ((closed_at IS NULL) = (close_reason IS NULL)),
  CHECK (closed_at IS NULL OR closed_at >= started_at),
  CHECK (close_requested_at IS NULL OR close_requested_at >= started_at)
);

CREATE INDEX enterprise_sessions_history ON openscp_admin.enterprise_sessions
  (issuer, COALESCE(closed_at, lease_until));
CREATE INDEX enterprise_sessions_end ON openscp_admin.enterprise_sessions
  (LEAST(lease_until, closed_at));

CREATE TABLE openscp_admin.access_audit_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  request_id uuid NOT NULL,
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
  subject_id text CHECK (char_length(subject_id) BETWEEN 1 AND 512),
  action text NOT NULL CHECK (action IN (
    'login', 'logout', 'connect', 'disconnect', 'access_denied', 'catalog_change',
    'assignment_change', 'policy_change', 'terminate_session', 'audit_read', 'directory_change'
  )),
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'error')),
  target_id uuid,
  reason text CHECK (reason ~ '^[A-Za-z0-9._-]{1,96}$')
);

CREATE INDEX access_audit_history ON openscp_admin.access_audit_events
  (issuer, occurred_at DESC, id DESC);
`;
