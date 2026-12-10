export const adminAccess = `
LOCK TABLE openscp_admin.assignments IN ACCESS EXCLUSIVE MODE;

CREATE TABLE openscp_admin.assignments_archive AS TABLE openscp_admin.assignments;
ALTER TABLE openscp_admin.assignments_archive ADD PRIMARY KEY (id);
DROP TABLE openscp_admin.assignments;

CREATE TABLE openscp_admin.assignments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'group')),
  issuer text NOT NULL CHECK (char_length(btrim(issuer)) BETWEEN 1 AND 2048),
  external_id text NOT NULL CHECK (char_length(btrim(external_id)) BETWEEN 1 AND 512),
  folder_id uuid REFERENCES openscp_admin.folders (id) ON DELETE CASCADE,
  connection_id uuid REFERENCES openscp_admin.connections (id) ON DELETE CASCADE,
  permissions text[] NOT NULL CHECK (
    cardinality(permissions) BETWEEN 1 AND 3
    AND array_ndims(permissions) = 1
    AND array_position(permissions, NULL) IS NULL
    AND permissions <@ ARRAY['read', 'edit', 'delete']::text[]
    AND cardinality(permissions) = (
      ('read' = ANY(permissions))::integer +
      ('edit' = ANY(permissions))::integer +
      ('delete' = ANY(permissions))::integer
    )
  ),
  valid_from timestamptz CHECK (isfinite(valid_from)),
  valid_until timestamptz CHECK (isfinite(valid_until)),
  CHECK (num_nonnulls(folder_id, connection_id) = 1),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_from < valid_until)
);

CREATE INDEX assignments_subject ON openscp_admin.assignments (issuer, subject_type, external_id);
CREATE INDEX assignments_folder ON openscp_admin.assignments (folder_id) WHERE folder_id IS NOT NULL;
CREATE INDEX assignments_connection ON openscp_admin.assignments (connection_id) WHERE connection_id IS NOT NULL;

ALTER TABLE openscp_admin.connections ADD COLUMN inherit_permissions boolean NOT NULL DEFAULT true;

CREATE FUNCTION openscp_admin.bump_catalog_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $catalog_revision$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD IS NOT DISTINCT FROM NEW THEN
      RETURN NULL;
    END IF;
  END IF;
  UPDATE openscp_admin.configuration SET revision = revision + 1 WHERE singleton;
  RETURN NULL;
END;
$catalog_revision$;

REVOKE ALL ON FUNCTION openscp_admin.bump_catalog_revision() FROM PUBLIC;

CREATE TRIGGER catalog_revision AFTER INSERT OR UPDATE OR DELETE ON openscp_admin.assignments
  FOR EACH ROW EXECUTE FUNCTION openscp_admin.bump_catalog_revision();
CREATE TRIGGER catalog_revision AFTER INSERT OR UPDATE OR DELETE ON openscp_admin.folders
  FOR EACH ROW EXECUTE FUNCTION openscp_admin.bump_catalog_revision();
CREATE TRIGGER catalog_revision AFTER INSERT OR UPDATE OR DELETE ON openscp_admin.connections
  FOR EACH ROW EXECUTE FUNCTION openscp_admin.bump_catalog_revision();
CREATE TRIGGER catalog_revision AFTER INSERT OR UPDATE OR DELETE ON openscp_admin.credentials
  FOR EACH ROW EXECUTE FUNCTION openscp_admin.bump_catalog_revision();
`;
