export const adminAssignments = `
CREATE TABLE openscp_admin.assignments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'group')),
  issuer text NOT NULL CHECK (char_length(btrim(issuer)) BETWEEN 1 AND 2048),
  external_id text NOT NULL CHECK (char_length(btrim(external_id)) BETWEEN 1 AND 512),
  folder_id uuid REFERENCES openscp_admin.folders (id) ON DELETE RESTRICT,
  connection_id uuid REFERENCES openscp_admin.connections (id) ON DELETE RESTRICT,
  permissions text[] NOT NULL CHECK (
    cardinality(permissions) BETWEEN 1 AND 5
    AND array_ndims(permissions) = 1
    AND array_position(permissions, NULL) IS NULL
    AND permissions <@ ARRAY['view', 'read', 'write', 'full', 'terminal']::text[]
  ),
  valid_from timestamptz CHECK (isfinite(valid_from)),
  valid_until timestamptz CHECK (isfinite(valid_until)),
  CHECK (num_nonnulls(folder_id, connection_id) = 1),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_from < valid_until)
);

CREATE INDEX assignments_subject ON openscp_admin.assignments (issuer, subject_type, external_id);
CREATE INDEX assignments_folder ON openscp_admin.assignments (folder_id) WHERE folder_id IS NOT NULL;
CREATE INDEX assignments_connection ON openscp_admin.assignments (connection_id) WHERE connection_id IS NOT NULL;
`;
