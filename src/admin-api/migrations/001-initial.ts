export const initialAdminSchema = `
CREATE TABLE openscp_admin.folders (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  parent_id uuid REFERENCES openscp_admin.folders (id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  CHECK (parent_id IS DISTINCT FROM id),
  UNIQUE NULLS NOT DISTINCT (parent_id, name)
);

CREATE TABLE openscp_admin.connections (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  folder_id uuid NOT NULL REFERENCES openscp_admin.folders (id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  protocol text NOT NULL CHECK (protocol IN ('sftp', 'scp', 'webdav', 's3', 'ftp')),
  enabled boolean NOT NULL DEFAULT false,
  UNIQUE (folder_id, name)
);

CREATE TABLE openscp_admin.configuration (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO openscp_admin.configuration DEFAULT VALUES;
`;
