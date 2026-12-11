export const adminCatalog = `
LOCK TABLE openscp_admin.folders IN ACCESS EXCLUSIVE MODE;

DO $check_flatten$
BEGIN
  IF EXISTS (SELECT name FROM openscp_admin.folders GROUP BY name HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Cannot flatten Admin catalog folders with duplicate names'
      USING HINT = 'Rename duplicate folder names before retrying the Admin migration';
  END IF;
END;
$check_flatten$;

UPDATE openscp_admin.folders SET parent_id = NULL WHERE parent_id IS NOT NULL;
ALTER TABLE openscp_admin.folders
  ADD CONSTRAINT folders_flat_check CHECK (parent_id IS NULL);

CREATE TABLE openscp_admin.credentials (
  id uuid PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('password', 's3')),
  version integer NOT NULL CHECK (version > 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  iv text NOT NULL CHECK (iv ~ '^[A-Za-z0-9_-]{16}$'),
  tag text NOT NULL CHECK (tag ~ '^[A-Za-z0-9_-]{22}$'),
  ciphertext text NOT NULL CHECK (ciphertext ~ '^[A-Za-z0-9_-]+$')
);

ALTER TABLE openscp_admin.connections
  ALTER COLUMN folder_id DROP NOT NULL,
  DROP CONSTRAINT connections_folder_id_name_key,
  ADD CONSTRAINT connections_folder_id_name_key UNIQUE NULLS NOT DISTINCT (folder_id, name),
  ADD COLUMN target jsonb CHECK (target IS NULL OR jsonb_typeof(target) = 'object'),
  ADD COLUMN credential_id uuid REFERENCES openscp_admin.credentials (id) ON DELETE RESTRICT,
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  ADD CONSTRAINT connections_target_credentials_check CHECK (
    (target IS NULL AND credential_id IS NULL)
    OR (
      target IS NOT NULL AND credential_id IS NOT NULL
      AND protocol IN ('sftp', 'scp', 'webdav', 's3')
      AND (target ->> 'protocol') IS NOT DISTINCT FROM protocol
    )
  );

CREATE INDEX connections_credential ON openscp_admin.connections (credential_id)
  WHERE credential_id IS NOT NULL;
`;
