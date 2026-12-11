import type { Pool } from 'pg';
import type {
  CatalogCredential,
  CatalogFolder,
  CatalogInteractiveCredentials,
  CatalogProtocol,
  CatalogTarget,
} from '../shared/admin-catalog';
import type { SecretEnvelope } from './catalog-vault';

export type CredentialMetadata = CatalogCredential;
export type EncryptedCredential = SecretEnvelope;

export interface ConnectionData {
  folderId: string | null;
  name: string;
  protocol: CatalogProtocol | 'ftp';
  enabled: boolean;
  inheritPermissions?: boolean | undefined;
  target: CatalogTarget | null;
  credentialId: string | null;
  userCredentials?: CatalogInteractiveCredentials | undefined;
}

export interface ConnectionRecord extends ConnectionData {
  inheritPermissions: boolean;
  id: string;
  revision: number;
}

export interface ConnectionRow extends Omit<ConnectionRecord, 'userCredentials'> {
  userCredentials: CatalogInteractiveCredentials | null;
}

export const connectionRecord = ({
  userCredentials,
  ...fields
}: ConnectionRow): ConnectionRecord => ({
  ...fields,
  ...(userCredentials && { userCredentials }),
});

export interface CredentialRecord extends CredentialMetadata {
  revision: number;
  envelope: EncryptedCredential;
}

export interface CatalogRepository {
  createFolder(name: string): Promise<CatalogFolder>;
  updateFolder(id: string, name: string): Promise<CatalogFolder | null>;
  deleteFolder(id: string): Promise<boolean>;
  createConnection(input: ConnectionData): Promise<ConnectionRecord>;
  getConnection(id: string): Promise<ConnectionRecord | null>;
  getConnectionForCheck(
    id: string,
  ): Promise<{ connection: ConnectionRecord; credential: CredentialRecord | null } | null>;
  updateConnection(
    id: string,
    expectedRevision: number,
    input: ConnectionData,
  ): Promise<ConnectionRecord | null>;
  deleteConnection(id: string): Promise<boolean>;
  listCredentials(): Promise<CredentialMetadata[]>;
  createCredential(input: Omit<CredentialRecord, 'revision'>): Promise<CredentialMetadata>;
  getCredential(id: string): Promise<CredentialRecord | null>;
  updateCredential(
    id: string,
    expectedRevision: number,
    input: { name: string; replacement?: EncryptedCredential },
  ): Promise<CredentialMetadata | null>;
  deleteCredential(id: string): Promise<boolean>;
}

export type CatalogRepositoryErrorCode =
  | 'name_conflict'
  | 'folder_not_found'
  | 'credential_not_found'
  | 'folder_in_use'
  | 'connection_in_use'
  | 'credential_in_use'
  | 'invalid_catalog_data';

export class CatalogRepositoryError extends Error {
  constructor(public readonly code: CatalogRepositoryErrorCode) {
    super(code);
    this.name = 'CatalogRepositoryError';
  }
}

const nameConstraints = new Set([
  'folders_parent_id_name_key',
  'connections_folder_id_name_key',
  'credentials_name_key',
]);

type ForeignKeyFailures = Readonly<Record<string, CatalogRepositoryErrorCode>>;

const connectionReferences: ForeignKeyFailures = {
  connections_folder_id_fkey: 'folder_not_found',
  connections_credential_id_fkey: 'credential_not_found',
};

const catalogWrite = async <Result>(
  query: () => Promise<Result>,
  foreignKeyFailures: ForeignKeyFailures = {},
): Promise<Result> => {
  try {
    return await query();
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error)) throw error;
    if ('constraint' in error && typeof error.constraint === 'string') {
      if (error.code === '23505' && nameConstraints.has(error.constraint)) {
        throw new CatalogRepositoryError('name_conflict');
      }
      if (error.code === '23503' && Object.hasOwn(foreignKeyFailures, error.constraint)) {
        const failure = foreignKeyFailures[error.constraint];
        if (failure) throw new CatalogRepositoryError(failure);
      }
    }
    if (error.code === '23514' || error.code === '23502' || error.code === '22P02') {
      throw new CatalogRepositoryError('invalid_catalog_data');
    }
    throw error;
  }
};

const inserted = <Row>(rows: Row[]): Row => {
  const row = rows[0];
  if (!row) throw new Error('Missing inserted Admin catalog record');
  return row;
};

const folderFields = 'id, parent_id AS "parentId", name';
export const connectionFields = `
  id, folder_id AS "folderId", name, protocol, enabled, target, credential_id AS "credentialId", revision,
  inherit_permissions AS "inheritPermissions", user_credentials AS "userCredentials"
`;
export const usableCatalogConnection = `
  c.enabled AND c.target IS NOT NULL AND (
    (
      c.user_credentials IS NOT NULL AND c.credential_id IS NULL
      AND c.protocol IN ('sftp', 'scp', 'webdav')
    )
    OR (
      c.user_credentials IS NULL AND EXISTS (
        SELECT 1 FROM openscp_admin.credentials attached
        WHERE attached.id = c.credential_id
          AND attached.kind = CASE WHEN c.protocol = 's3' THEN 's3' ELSE 'password' END
      )
    )
  )
`;

const credentialFields = 'id, name, kind, version';
export const credentialRecordFields = `${credentialFields}, revision, key_id AS "keyId", iv, tag, ciphertext`;

const connectionValues = (input: ConnectionData) => [
  input.folderId,
  input.name,
  input.protocol,
  input.enabled,
  input.target,
  input.credentialId,
  input.inheritPermissions ?? null,
  input.userCredentials ?? null,
];

export interface CredentialRow extends CredentialMetadata, EncryptedCredential {
  revision: number;
}

export const credentialRecord = ({
  keyId,
  iv,
  tag,
  ciphertext,
  ...metadata
}: CredentialRow): CredentialRecord => ({ ...metadata, envelope: { keyId, iv, tag, ciphertext } });

export const createPostgresCatalogRepository = (database: Pool): CatalogRepository => ({
  createFolder: async (name) =>
    catalogWrite(async () => {
      const result = await database.query<CatalogFolder>(
        `INSERT INTO openscp_admin.folders (name) VALUES ($1) RETURNING ${folderFields}`,
        [name],
      );
      return inserted(result.rows);
    }),

  updateFolder: async (id, name) =>
    catalogWrite(async () => {
      const result = await database.query<CatalogFolder>(
        `UPDATE openscp_admin.folders SET name = $2 WHERE id = $1 RETURNING ${folderFields}`,
        [id, name],
      );
      return result.rows[0] ?? null;
    }),

  deleteFolder: async (id) =>
    catalogWrite(
      async () => {
        const result = await database.query('DELETE FROM openscp_admin.folders WHERE id = $1', [
          id,
        ]);
        return result.rowCount === 1;
      },
      {
        connections_folder_id_fkey: 'folder_in_use',
        assignments_folder_id_fkey: 'folder_in_use',
      },
    ),

  createConnection: async (input) =>
    catalogWrite(async () => {
      const result = await database.query<ConnectionRow>(
        `
          INSERT INTO openscp_admin.connections (folder_id, name, protocol, enabled, target, credential_id, inherit_permissions, user_credentials)
          VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, true), $8)
          RETURNING ${connectionFields}
        `,
        connectionValues(input),
      );
      return connectionRecord(inserted(result.rows));
    }, connectionReferences),

  getConnection: async (id) => {
    const result = await database.query<ConnectionRow>(
      `SELECT ${connectionFields} FROM openscp_admin.connections WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? connectionRecord(row) : null;
  },

  getConnectionForCheck: async (id) => {
    const result = await database.query<{
      connection: ConnectionRow;
      credential: CredentialRow | null;
    }>(
      `
        SELECT to_jsonb(profile) AS connection, to_jsonb(credential) AS credential
        FROM (
          SELECT ${connectionFields} FROM openscp_admin.connections WHERE id = $1
        ) AS profile
        LEFT JOIN (
          SELECT ${credentialRecordFields} FROM openscp_admin.credentials
        ) AS credential ON credential.id = profile."credentialId"
      `,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      connection: connectionRecord(row.connection),
      credential: row.credential ? credentialRecord(row.credential) : null,
    };
  },

  updateConnection: async (id, expectedRevision, input) =>
    catalogWrite(async () => {
      const result = await database.query<ConnectionRow>(
        `
          UPDATE openscp_admin.connections
          SET folder_id = $1, name = $2, protocol = $3, enabled = $4, target = $5, credential_id = $6,
              inherit_permissions = COALESCE($7, inherit_permissions), user_credentials = $8,
              revision = revision + 1
          WHERE id = $9 AND revision = $10
          RETURNING ${connectionFields}
        `,
        [...connectionValues(input), id, expectedRevision],
      );
      const row = result.rows[0];
      return row ? connectionRecord(row) : null;
    }, connectionReferences),

  deleteConnection: async (id) =>
    catalogWrite(
      async () => {
        const result = await database.query('DELETE FROM openscp_admin.connections WHERE id = $1', [
          id,
        ]);
        return result.rowCount === 1;
      },
      { assignments_connection_id_fkey: 'connection_in_use' },
    ),

  listCredentials: async () => {
    const result = await database.query<CredentialMetadata>(
      `SELECT ${credentialFields} FROM openscp_admin.credentials ORDER BY name, id`,
    );
    return result.rows;
  },

  createCredential: async ({ id, name, kind, version, envelope }) =>
    catalogWrite(async () => {
      const result = await database.query<CredentialMetadata>(
        `
          INSERT INTO openscp_admin.credentials (id, name, kind, version, key_id, iv, tag, ciphertext)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING ${credentialFields}
        `,
        [id, name, kind, version, envelope.keyId, envelope.iv, envelope.tag, envelope.ciphertext],
      );
      return inserted(result.rows);
    }),

  getCredential: async (id) => {
    const result = await database.query<CredentialRow>(
      `
        SELECT ${credentialRecordFields}
        FROM openscp_admin.credentials
        WHERE id = $1
      `,
      [id],
    );
    const credential = result.rows[0];
    return credential ? credentialRecord(credential) : null;
  },

  updateCredential: async (id, expectedRevision, { name, replacement }) =>
    catalogWrite(async () => {
      const result = await database.query<CredentialMetadata>(
        `
          UPDATE openscp_admin.credentials
          SET name = $3, revision = revision + 1,
              version = version + CASE WHEN $4::text IS NULL THEN 0 ELSE 1 END,
              key_id = COALESCE($4, key_id), iv = COALESCE($5, iv),
              tag = COALESCE($6, tag), ciphertext = COALESCE($7, ciphertext)
          WHERE id = $1 AND revision = $2
          RETURNING ${credentialFields}
        `,
        [
          id,
          expectedRevision,
          name,
          replacement?.keyId,
          replacement?.iv,
          replacement?.tag,
          replacement?.ciphertext,
        ],
      );
      return result.rows[0] ?? null;
    }),

  deleteCredential: async (id) =>
    catalogWrite(
      async () => {
        const result = await database.query('DELETE FROM openscp_admin.credentials WHERE id = $1', [
          id,
        ]);
        return result.rowCount === 1;
      },
      { connections_credential_id_fkey: 'credential_in_use' },
    ),
});
