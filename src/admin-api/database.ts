import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { initialAdminSchema } from './migrations/001-initial';
import { adminAssignments } from './migrations/002-assignments';
import { adminCatalog } from './migrations/003-catalog';
import { adminAccess } from './migrations/004-access';
import { adminOperations } from './migrations/005-operations';
import { adminFileAudit } from './migrations/006-file-audit';
import { adminInteractiveCredentials } from './migrations/007-interactive-credentials';
import type { AdminRepository } from './router';

export const adminMigrations = [
  { version: 1, sql: initialAdminSchema },
  { version: 2, sql: adminAssignments },
  { version: 3, sql: adminCatalog },
  { version: 4, sql: adminAccess },
  { version: 5, sql: adminOperations },
  { version: 6, sql: adminFileAudit },
  { version: 7, sql: adminInteractiveCredentials },
].map(({ version, sql }) => ({
  version,
  sql,
  checksum: createHash('sha256').update(sql).digest('hex'),
}));

interface MigrationRecord {
  version: number;
  checksum: string;
}

const history = (database: Pool | PoolClient) =>
  database.query<MigrationRecord>(`
    SELECT version, checksum
    FROM openscp_admin.schema_migrations
    ORDER BY version
  `);

const matchesHistory = (applied: readonly MigrationRecord[]) =>
  applied.length <= adminMigrations.length &&
  applied.every(
    ({ version, checksum }, index) =>
      adminMigrations[index]?.version === version && adminMigrations[index]?.checksum === checksum,
  );

export const migrateAdminDatabase = async (database: Pool): Promise<void> => {
  const client = await database.connect();
  let discardConnection = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query('SET LOCAL search_path TO pg_catalog');
    // Общая транзакционная блокировка сериализует миграции этой схемы в одной базе.
    await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [0x4f534350, 4]);
    await client.query('CREATE SCHEMA IF NOT EXISTS openscp_admin');
    const ownership = await client.query<{ owns_schema: boolean }>(`
      SELECT nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owns_schema
      FROM pg_namespace
      WHERE nspname = 'openscp_admin'
    `);
    if (!ownership.rows[0]?.owns_schema) {
      throw new Error('Admin migrations require the schema owner');
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS openscp_admin.schema_migrations (
        version integer PRIMARY KEY CHECK (version > 0),
        checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const applied = (await history(client)).rows;
    if (!matchesHistory(applied)) {
      throw new Error('Admin migration history does not match this build');
    }
    for (const migration of adminMigrations.slice(applied.length)) {
      await client.query(migration.sql);
      await client.query(
        'INSERT INTO openscp_admin.schema_migrations (version, checksum) VALUES ($1, $2)',
        [migration.version, migration.checksum],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discardConnection = true;
    }
    throw error;
  } finally {
    client.release(discardConnection);
  }
};

type Catalog = Awaited<ReturnType<AdminRepository['catalog']>>;
type Assignment = Awaited<ReturnType<AdminRepository['assignments']>>['items'][number];

interface AssignmentRow extends Omit<Assignment, 'validFrom' | 'validUntil'> {
  validFrom: Date | null;
  validUntil: Date | null;
}

export const createPostgresAdminRepository = (database: Pool): AdminRepository => ({
  ready: async () => {
    try {
      const applied = (await history(database)).rows;
      if (applied.length !== adminMigrations.length || !matchesHistory(applied)) return false;
      const result = await database.query<{ accessible: boolean }>(`
        SELECT bool_and(has_table_privilege(relation, 'SELECT') IS TRUE) AS accessible
        FROM unnest(ARRAY[
          to_regclass('openscp_admin.folders'),
          to_regclass('openscp_admin.connections'),
          to_regclass('openscp_admin.assignments'),
          to_regclass('openscp_admin.credentials'),
          to_regclass('openscp_admin.configuration'),
          to_regclass('openscp_admin.enterprise_sessions'),
          to_regclass('openscp_admin.access_audit_events'),
          to_regclass('openscp_admin.file_audit_policies'),
          to_regclass('openscp_admin.file_audit_retention'),
          to_regclass('openscp_admin.file_audit_events')
        ]) AS relations(relation)
      `);
      if (result.rows[0]?.accessible !== true) return false;
      const configuration = await database.query(`
        SELECT 1 FROM openscp_admin.configuration WHERE singleton
      `);
      return configuration.rowCount === 1;
    } catch {
      return false;
    }
  },

  catalog: async () => {
    const result = await database.query<Catalog>(`
      SELECT
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', id, 'parentId', parent_id, 'name', name)
                           ORDER BY name, id)
          FROM openscp_admin.folders
        ), '[]'::jsonb) AS folders,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', id, 'folderId', folder_id, 'name', name,
                                             'protocol', protocol, 'enabled', enabled,
                                             'inheritPermissions', inherit_permissions)
                           || CASE WHEN user_credentials IS NULL THEN '{}'::jsonb
                                   ELSE '{"requiresUserCredentials":true}'::jsonb END
                           ORDER BY name, id)
          FROM openscp_admin.connections
        ), '[]'::jsonb) AS connections
    `);
    const catalog = result.rows[0];
    if (!catalog) throw new Error('Missing Admin catalog');
    return catalog;
  },

  assignments: async () => {
    const result = await database.query<AssignmentRow>(`
      SELECT id, subject_type AS "subjectType", issuer, external_id AS "externalId",
             folder_id AS "folderId", connection_id AS "connectionId", permissions,
             valid_from AS "validFrom", valid_until AS "validUntil"
      FROM openscp_admin.assignments
      ORDER BY issuer, subject_type, external_id, id
    `);
    return {
      items: result.rows.map(({ validFrom, validUntil, ...assignment }) => ({
        ...assignment,
        validFrom: validFrom?.toISOString() ?? null,
        validUntil: validUntil?.toISOString() ?? null,
      })),
    };
  },

  configuration: async () => {
    const result = await database.query<{ revision: number }>(`
      SELECT revision FROM openscp_admin.configuration WHERE singleton
    `);
    const configuration = result.rows[0];
    if (!configuration) throw new Error('Missing Admin configuration');
    return configuration;
  },
});
