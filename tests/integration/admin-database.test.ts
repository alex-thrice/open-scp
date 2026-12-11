import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createPostgresEnterpriseOperations } from '../../src/admin-api/enterprise-operations-store';
import {
  defaultFileAuditPolicy,
  type FileAuditEvent,
  type FileAuditPolicy,
} from '../../src/shared/enterprise-operations';
import { createPostgresCatalogAccess } from '../../src/admin-api/catalog-access';
import type { IdentityDirectory } from '../../src/admin-api/identity-directory';
import type { DirectoryQuery } from '../../src/shared/admin-directory';
import {
  adminMigrations,
  createPostgresAdminRepository,
  migrateAdminDatabase,
} from '../../src/admin-api/database';
import {
  createPostgresCatalogRepository,
  type ConnectionData,
} from '../../src/admin-api/catalog-repository';
import { createCatalogVault } from '../../src/admin-api/catalog-vault';
import { createCatalogManager } from '../../src/admin-api/catalog-manager';

const connectionString = process.env.OPENSCP_ADMIN_TEST_DATABASE_URL;

const databaseName = (type: 'db' | 'role') =>
  'openscp_admin_test_' + type + '_' + randomUUID().replaceAll('-', '').slice(0, 20);

const quote = (name: string) => {
  if (!/^openscp_admin_test_(db|role)_[a-f0-9]{20}$/u.test(name)) {
    throw new Error('Unexpected Admin test identifier');
  }
  return `"${name}"`;
};

const withDatabase = async (
  run: (pool: Pool, url: string, control: Pool) => Promise<void>,
): Promise<void> => {
  if (!connectionString) throw new Error('Set OPENSCP_ADMIN_TEST_DATABASE_URL');
  const name = databaseName('db');
  const url = new URL(connectionString);
  url.pathname = '/' + name;
  const control = new Pool({ connectionString });
  try {
    await control.query(`CREATE DATABASE ${quote(name)}`);
    const pool = new Pool({ connectionString: url.href });
    try {
      await run(pool, url.href, control);
    } finally {
      await pool.end();
      await control.query(`DROP DATABASE ${quote(name)}`);
    }
  } finally {
    await control.end();
  }
};

const provisionPreviousVersion = async (database: Pool, version = 1) => {
  await database.query('CREATE SCHEMA openscp_admin');
  await database.query(`
    CREATE TABLE openscp_admin.schema_migrations (
      version integer PRIMARY KEY CHECK (version > 0),
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  for (const previous of adminMigrations.slice(0, version)) {
    await database.query(previous.sql);
    await database.query(
      'INSERT INTO openscp_admin.schema_migrations (version, checksum) VALUES ($1, $2)',
      [previous.version, previous.checksum],
    );
  }
};

const provisionOperationProfile = async (database: Pool) => {
  const catalog = createPostgresCatalogRepository(database);
  const credential = await catalog.createCredential({
    id: randomUUID(),
    kind: 'password',
    name: 'Operation fixture account',
    version: 1,
    envelope: { keyId: 'fixture', iv: 'A'.repeat(16), tag: 'A'.repeat(22), ciphertext: 'AAA' },
  });
  return catalog.createConnection({
    folderId: null,
    name: 'Operation fixture profile',
    protocol: 'sftp',
    enabled: true,
    credentialId: credential.id,
    target: {
      protocol: 'sftp',
      host: 'files.example.test',
      port: 22,
      fingerprint: 'SHA256:' + 'A'.repeat(43),
    },
  });
};

const databaseTime = async (database: Pool, offset = 0) => {
  const result = await database.query<{ now: Date }>(
    "SELECT date_trunc('milliseconds', clock_timestamp()) + ($1 * interval '1 second') AS now",
    [offset],
  );
  const now = result.rows[0]?.now;
  if (!now) throw new Error('Missing PostgreSQL timestamp');
  return now.toISOString();
};

describe.skipIf(!connectionString)('Admin PostgreSQL migrations', () => {
  it('initializes an empty database and serializes concurrent and repeated runs', async () => {
    await withDatabase(async (database) => {
      const repository = createPostgresAdminRepository(database);
      expect(await repository.ready()).toBe(false);

      await Promise.all([migrateAdminDatabase(database), migrateAdminDatabase(database)]);
      expect(await repository.ready()).toBe(true);
      expect(await repository.catalog()).toEqual({ folders: [], connections: [] });
      expect(await repository.assignments()).toEqual({ items: [] });
      expect(await repository.configuration()).toEqual({ revision: 1 });

      const ledger = 'SELECT * FROM openscp_admin.schema_migrations ORDER BY version';
      const original = (await database.query(ledger)).rows;
      expect(original).toHaveLength(adminMigrations.length);
      await migrateAdminDatabase(database);
      expect((await database.query(ledger)).rows).toEqual(original);

      await database.query(
        "UPDATE openscp_admin.schema_migrations SET checksum = repeat('0', 64) WHERE version = 1",
      );
      expect(await repository.ready()).toBe(false);
      await expect(migrateAdminDatabase(database)).rejects.toThrow('migration history');
    });
  });

  it('preserves previous catalog and configuration on upgrade and rollback', async () => {
    await withDatabase(async (database) => {
      await provisionPreviousVersion(database);
      const repository = createPostgresAdminRepository(database);
      const folderId = randomUUID();
      const connectionId = randomUUID();
      await database.query('INSERT INTO openscp_admin.folders (id, name) VALUES ($1, $2)', [
        folderId,
        'Engineering',
      ]);
      await database.query(
        'INSERT INTO openscp_admin.connections (id, folder_id, name, protocol) VALUES ($1, $2, $3, $4)',
        [connectionId, folderId, 'SFTP files', 'sftp'],
      );
      await database.query('UPDATE openscp_admin.configuration SET revision = 12');
      expect(await repository.ready()).toBe(false);

      // Индекс второй миграции конфликтует с тестовой таблицей после создания назначений.
      await database.query('CREATE TABLE openscp_admin.assignments_subject (sentinel integer)');
      await expect(migrateAdminDatabase(database)).rejects.toMatchObject({ code: '42P07' });
      const { rows } = await database.query(
        "SELECT to_regclass('openscp_admin.assignments') AS relation",
      );
      expect(rows).toEqual([{ relation: null }]);
      expect(
        (await database.query('SELECT version FROM openscp_admin.schema_migrations')).rows,
      ).toEqual([{ version: 1 }]);
      expect(await repository.configuration()).toEqual({ revision: 12 });

      await database.query('DROP TABLE openscp_admin.assignments_subject');
      await migrateAdminDatabase(database);
      expect(await repository.ready()).toBe(true);
      expect(await repository.configuration()).toEqual({ revision: 12 });
      expect(await repository.catalog()).toEqual({
        folders: [{ id: folderId, parentId: null, name: 'Engineering' }],
        connections: [
          {
            id: connectionId,
            folderId,
            name: 'SFTP files',
            protocol: 'sftp',
            enabled: false,
            inheritPermissions: true,
          },
        ],
      });
    });
  });

  it('flattens an older catalog without changing profile or assignment references', async () => {
    await withDatabase(async (database) => {
      await provisionPreviousVersion(database, 2);
      const parentId = randomUUID();
      const folderId = randomUUID();
      const connectionId = randomUUID();
      await database.query('INSERT INTO openscp_admin.folders (id, name) VALUES ($1, $2)', [
        parentId,
        'Root',
      ]);
      await database.query(
        'INSERT INTO openscp_admin.folders (id, parent_id, name) VALUES ($1, $2, $3)',
        [folderId, parentId, 'Nested'],
      );
      await database.query(
        'INSERT INTO openscp_admin.connections (id, folder_id, name, protocol) VALUES ($1, $2, $3, $4)',
        [connectionId, folderId, 'Legacy connection', 'ftp'],
      );
      await database.query(
        `
          INSERT INTO openscp_admin.assignments
            (subject_type, issuer, external_id, folder_id, permissions)
          VALUES ('group', 'https://identity.example.test/realms/catalog', 'test-group', $1, '{read}')
        `,
        [folderId],
      );

      await migrateAdminDatabase(database);
      const base = createPostgresAdminRepository(database);
      const catalog = createPostgresCatalogRepository(database);
      expect((await base.catalog()).folders).toEqual([
        { id: folderId, parentId: null, name: 'Nested' },
        { id: parentId, parentId: null, name: 'Root' },
      ]);
      expect(await catalog.getConnection(connectionId)).toEqual({
        id: connectionId,
        folderId,
        name: 'Legacy connection',
        protocol: 'ftp',
        enabled: false,
        target: null,
        credentialId: null,
        revision: 1,
        inheritPermissions: true,
      });
      expect(await catalog.getConnectionForCheck(connectionId)).toEqual({
        connection: await catalog.getConnection(connectionId),
        credential: null,
      });
      expect(await catalog.getConnectionForCheck(randomUUID())).toBeNull();
      expect(await base.assignments()).toEqual({ items: [] });
      expect(
        (await database.query('SELECT folder_id FROM openscp_admin.assignments_archive')).rows,
      ).toEqual([{ folder_id: folderId }]);
      await expect(
        database.query('INSERT INTO openscp_admin.folders (parent_id, name) VALUES ($1, $2)', [
          parentId,
          'New child',
        ]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'folders_flat_check' });
      expect(await catalog.deleteConnection(connectionId)).toBe(true);
      expect(await catalog.deleteFolder(folderId)).toBe(true);
      expect(
        (await database.query('SELECT folder_id FROM openscp_admin.assignments_archive')).rows,
      ).toEqual([{ folder_id: folderId }]);
    });
  });

  it('rolls back a catalog upgrade if flattening would create a duplicate name', async () => {
    await withDatabase(async (database) => {
      await provisionPreviousVersion(database, 2);
      const parentId = randomUUID();
      const childId = randomUUID();
      await database.query('INSERT INTO openscp_admin.folders (id, name) VALUES ($1, $2)', [
        parentId,
        'Repeated name',
      ]);
      await database.query(
        'INSERT INTO openscp_admin.folders (id, parent_id, name) VALUES ($1, $2, $3)',
        [childId, parentId, 'Repeated name'],
      );
      await expect(migrateAdminDatabase(database)).rejects.toThrow('duplicate names');
      expect(
        (
          await database.query('SELECT parent_id FROM openscp_admin.folders WHERE id = $1', [
            childId,
          ])
        ).rows,
      ).toEqual([{ parent_id: parentId }]);
      expect(
        (
          await database.query(
            'SELECT max(version) AS version FROM openscp_admin.schema_migrations',
          )
        ).rows,
      ).toEqual([{ version: 2 }]);
      expect(
        (await database.query("SELECT to_regclass('openscp_admin.credentials') AS relation")).rows,
      ).toEqual([{ relation: null }]);
    });
  });

  it('serializes competing catalog writes and persists only encrypted reusable credentials', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const catalog = createPostgresCatalogRepository(database);
      const folder = await catalog.createFolder('Departments');
      await expect(catalog.createFolder('Departments')).rejects.toMatchObject({
        code: 'name_conflict',
      });
      const renamed = await catalog.updateFolder(folder.id, 'Engineering');
      expect(renamed).toEqual({ ...folder, name: 'Engineering' });

      const key = Buffer.alloc(32, 7).toString('base64url');
      const vault = createCatalogVault(JSON.stringify({ catalog: key }), 'catalog');
      if (!vault) throw new Error('Missing test vault');
      const credential = { id: randomUUID(), kind: 'password', version: 1 } as const;
      const secret = {
        kind: 'password',
        username: 'test-account',
        password: 'stage-six-test-value',
      } as const;
      const envelope = vault.seal(credential, secret);
      const metadata = { ...credential, name: 'SFTP account' };

      expect(await catalog.createCredential({ ...metadata, envelope })).toEqual(metadata);
      expect(await catalog.listCredentials()).toEqual([metadata]);
      const rawCred = await database.query(
        'SELECT * FROM openscp_admin.credentials WHERE id = $1',
        [credential.id],
      );
      expect(JSON.stringify(rawCred.rows).includes(secret.password)).toBe(false);

      const connection = {
        folderId: null,
        name: 'Files',
        protocol: 'sftp',
        enabled: true,
        target: {
          protocol: 'sftp',
          host: 'files.example.test',
          port: 22,
          fingerprint: 'SHA256:' + 'A'.repeat(43),
        },
        credentialId: credential.id,
      } satisfies ConnectionData;
      const invalidWrites: [string, object | null, string | null][] = [
        ['sftp', connection.target, null],
        ['sftp', null, credential.id],
        ['sftp', {}, credential.id],
        ['sftp', { protocol: null }, credential.id],
        ['sftp', { protocol: 'scp' }, credential.id],
        ['ftp', { protocol: 'ftp' }, credential.id],
      ];
      for (const values of invalidWrites) {
        await expect(
          database.query(
            `
              INSERT INTO openscp_admin.connections (name, protocol, target, credential_id)
              VALUES ('Invalid target', $1, $2, $3)
            `,
            values,
          ),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'connections_target_credentials_check',
        });
      }

      const [attempt1, attempt2] = await Promise.allSettled([
        catalog.createConnection(connection),
        catalog.createConnection(connection),
      ]);
      const winner = [attempt1, attempt2].find((attempt) => attempt.status === 'fulfilled');
      const loser = [attempt1, attempt2].find((attempt) => attempt.status === 'rejected');
      if (!winner) throw new Error('Missing winning connection write');
      expect(loser?.reason).toMatchObject({ code: 'name_conflict' });
      const inRoot = winner.value;
      expect(inRoot).toMatchObject({ ...connection, revision: 1 });

      const inFolder = await catalog.createConnection({ ...connection, folderId: folder.id });
      await expect(catalog.deleteFolder(folder.id)).rejects.toMatchObject({
        code: 'folder_in_use',
      });
      await expect(catalog.deleteCredential(credential.id)).rejects.toMatchObject({
        code: 'credential_in_use',
      });
      await expect(
        catalog.createConnection({ ...connection, name: 'Detached', folderId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'folder_not_found' });
      await expect(
        catalog.createConnection({
          ...connection,
          name: 'Bad reference',
          credentialId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'credential_not_found' });
      await expect(
        catalog.updateConnection(inRoot.id, inRoot.revision, {
          ...connection,
          folderId: folder.id,
        }),
      ).rejects.toMatchObject({ code: 'name_conflict' });
      const moved = await catalog.updateConnection(inRoot.id, inRoot.revision, {
        ...connection,
        name: 'Mirror',
        folderId: folder.id,
      });
      expect(moved).toMatchObject({ folderId: folder.id, revision: 2 });
      expect(await catalog.getConnection(inRoot.id)).toEqual(moved);
      expect(await catalog.updateConnection(inRoot.id, inRoot.revision, connection)).toBeNull();

      const stored = await catalog.getCredential(credential.id);
      if (!stored) throw new Error('Missing stored credential');
      expect(vault.open(stored, stored.envelope)).toEqual(secret);
      const rotatedSecret = { ...secret, password: 'stage-six-updated-value' };
      const replacement = vault.seal({ ...credential, version: 2 }, rotatedSecret);
      const rotated = await catalog.updateCredential(credential.id, stored.revision, {
        name: metadata.name,
        replacement,
      });
      expect(rotated).toEqual({ ...metadata, version: 2 });
      expect(
        await catalog.updateCredential(credential.id, stored.revision, {
          name: 'Stale update',
          replacement,
        }),
      ).toBeNull();
      const current = await catalog.getCredential(credential.id);
      if (!current) throw new Error('Missing rotated credential');
      expect(vault.open(current, current.envelope)).toEqual(rotatedSecret);
      expect(await catalog.getConnectionForCheck(inRoot.id)).toEqual({
        connection: moved,
        credential: current,
      });
      expect(
        await catalog.updateCredential(credential.id, current.revision, { name: 'Renamed' }),
      ).toEqual({ ...metadata, name: 'Renamed', version: 2 });
      expect((await catalog.getConnection(inRoot.id))?.credentialId).toBe(credential.id);
      expect((await catalog.getConnection(inFolder.id))?.credentialId).toBe(credential.id);

      const disabled = await catalog.updateConnection(inRoot.id, 2, {
        ...connection,
        enabled: false,
      });
      expect(disabled).toMatchObject({ folderId: null, enabled: false, revision: 3 });
      expect(await catalog.deleteConnection(inFolder.id)).toBe(true);
      expect(await catalog.deleteFolder(folder.id)).toBe(true);
      expect(await catalog.deleteConnection(inRoot.id)).toBe(true);
      expect(await catalog.deleteCredential(credential.id)).toBe(true);
      expect(await catalog.deleteCredential(credential.id)).toBe(false);
    });
  });

  it('unions scoped grants, clips hidden folders, and reads only permitted active snapshots', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const catalog = createPostgresCatalogRepository(database);
      const access = createPostgresCatalogAccess(database);
      const issuer = 'https://id.example.test/realms/catalog';
      const otherIssuer = issuer + '-other';
      const user = 'catalog-user';
      const folder = await catalog.createFolder('Scoped folder');
      const credential = await catalog.createCredential({
        id: randomUUID(),
        name: 'Scope credential',
        kind: 'password',
        version: 1,
        envelope: { keyId: 'catalog', iv: 'A'.repeat(16), tag: 'A'.repeat(22), ciphertext: 'AAA' },
      });
      const data = {
        folderId: folder.id,
        name: 'Scoped target',
        protocol: 'sftp',
        enabled: true,
        target: {
          protocol: 'sftp',
          host: 'files.example.test',
          port: 22,
          fingerprint: 'SHA256:' + 'A'.repeat(43),
        },
        credentialId: credential.id,
      } satisfies ConnectionData;
      const profile = await catalog.createConnection(data);
      const connection = { folderId: null, connectionId: profile.id };
      const insideFolder = { folderId: folder.id, connectionId: null };
      const principal = {
        subjectType: 'user',
        externalId: user,
        validFrom: null,
        validUntil: null,
      } as const;

      const initial = await access.userCatalog(issuer, user);
      expect(initial).toMatchObject({ folders: [], connections: [] });
      expect(await access.resolveAccess(issuer, user, profile.id)).toBeNull();

      const edit = await access.saveAssignment(issuer, {
        ...principal,
        ...insideFolder,
        permissions: ['edit'],
      });
      if (!edit) throw new Error('Missing folder assignment');
      expect(await access.resolveAccess(issuer, user, profile.id)).toBeNull();
      const direct = await access.saveAssignment(issuer, {
        ...principal,
        ...connection,
        permissions: ['read'],
      });
      if (!direct) throw new Error('Missing connection assignment');
      await access.saveAssignment(issuer, {
        ...principal,
        ...connection,
        permissions: ['delete'],
        validUntil: '2000-01-01T00:00:00Z',
      });
      await access.saveAssignment(issuer, {
        ...principal,
        ...connection,
        permissions: ['delete'],
        validFrom: '9999-01-01T00:00:00Z',
      });
      expect(await access.assignments(otherIssuer)).toEqual({ items: [] });
      expect(await access.deleteAssignment(otherIssuer, direct.id)).toBe(false);
      expect(
        await access.saveAssignment(
          otherIssuer,
          { ...principal, ...connection, permissions: ['delete'] },
          direct.id,
        ),
      ).toBeNull();
      expect(await access.effective(issuer, user, connection)).toMatchObject({
        permissions: ['read', 'edit'],
        sources: expect.arrayContaining([
          expect.objectContaining({
            assignmentId: edit.id,
            permission: 'edit',
            folderId: folder.id,
          }),
          expect.objectContaining({ assignmentId: direct.id, permission: 'read', folderId: null }),
        ]),
      });
      const filtered = await access.userCatalog(issuer, user);
      expect(filtered.revision).toBeGreaterThan(initial.revision);
      expect(filtered.folders).toEqual([]);
      expect(filtered.connections).toEqual([
        { id: profile.id, folderId: null, name: profile.name, protocol: 'sftp', enabled: true },
      ]);
      expect(await access.checkAccess(issuer, user, profile.id)).toEqual({
        allowed: true,
        revision: filtered.revision,
      });
      expect(await access.resolveAccess(issuer, user, profile.id)).toMatchObject({
        revision: filtered.revision,
        snapshot: { connection: profile, credential },
      });
      expect(await access.resolveAccess(otherIssuer, user, profile.id)).toBeNull();

      const updated = await catalog.updateConnection(profile.id, profile.revision, {
        ...data,
        inheritPermissions: false,
        enabled: false,
      });
      if (!updated) throw new Error('Missing updated profile');
      expect((await access.effective(issuer, user, connection)).permissions).toEqual(['read']);
      expect((await access.scopedCatalog(issuer, user)).connections).toHaveLength(1);
      expect((await access.userCatalog(issuer, user)).connections).toEqual([]);
      expect((await access.checkAccess(issuer, user, profile.id)).allowed).toBe(false);
      expect(await access.resolveAccess(issuer, user, profile.id)).toBeNull();
      expect(await access.deleteAssignment(issuer, direct.id)).toBe(true);
      expect((await access.effective(issuer, user, connection)).permissions).toEqual([]);

      await access.saveAssignment(issuer, { ...principal, ...connection, permissions: ['delete'] });
      await access.saveAssignment(issuer, {
        ...principal,
        ...insideFolder,
        permissions: ['delete'],
      });
      expect((await access.effective(issuer, user, connection)).permissions).toEqual(['delete']);
      expect((await access.effective(issuer, user, insideFolder)).permissions).toEqual([
        'edit',
        'delete',
      ]);

      await expect(catalog.deleteFolder(folder.id)).rejects.toMatchObject({
        code: 'folder_in_use',
      });
      expect(await catalog.deleteConnection(profile.id)).toBe(true);
      expect((await access.assignments(issuer)).items).toHaveLength(2);
      expect(await catalog.deleteFolder(folder.id)).toBe(true);
      expect(await access.assignments(issuer)).toEqual({ items: [] });
    });
  });

  it('uses live paginated group and ancestor IDs and closes access on directory failures', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const issuer = 'https://id.example.test/realms/catalog';
      const catalog = createPostgresCatalogRepository(database);
      const folder = await catalog.createFolder('Inheritable group folder');
      const ancestor = {
        issuer,
        externalId: 'parent',
        name: 'Parent',
        path: '/Parent',
        parentId: null,
      };
      const nested = {
        issuer,
        externalId: 'child',
        name: 'Child',
        path: '/Parent/Child',
        parentId: ancestor.externalId,
      };
      let hasMembership = true;
      let errorOnGroup = false;
      const directory = {
        resolveSubject: async (_issuer: string, externalId: string) => ({
          item: {
            issuer,
            externalId,
            username: externalId,
            enabled: true,
            email: null,
            firstName: null,
            lastName: null,
          },
          refreshedAt: '2026-01-01T00:00:00Z',
        }),
        group: async (id: string) => {
          if (errorOnGroup) throw new Error('Directory offline');
          return id === ancestor.externalId
            ? { item: ancestor, refreshedAt: '2026-01-01T00:00:00Z' }
            : null;
        },
        userGroups: async (_id: string, { offset, limit }: DirectoryQuery) => ({
          offset,
          limit,
          hasMore: hasMembership && offset === 0,
          items: !hasMembership
            ? []
            : offset === 0
              ? Array.from({ length: 100 }, (_, index) => ({
                  issuer,
                  externalId: String(index),
                  name: String(index),
                  path: null,
                  parentId: null,
                }))
              : [nested],
          refreshedAt: '2026-01-01T00:00:00Z',
        }),
        listUsers: async () => {
          throw new Error('Unexpected directory query');
        },
        listGroups: async () => {
          throw new Error('Unexpected directory query');
        },
        user: async () => {
          throw new Error('Unexpected directory query');
        },
        groupMembers: async () => {
          throw new Error('Unexpected directory query');
        },
        groupChildren: async () => {
          throw new Error('Unexpected directory query');
        },
      } satisfies IdentityDirectory;
      const access = createPostgresCatalogAccess(database, directory);
      const target = { folderId: folder.id, connectionId: null };
      await access.saveAssignment(issuer, {
        ...target,
        subjectType: 'group',
        externalId: ancestor.externalId,
        permissions: ['read'],
        validFrom: null,
        validUntil: null,
      });
      expect((await access.effective(issuer, 'user', target)).permissions).toEqual(['read']);
      expect((await access.userCatalog(issuer, 'user')).folders).toEqual([folder]);

      errorOnGroup = true;
      await expect(access.userCatalog(issuer, 'user')).rejects.toThrow('offline');
      errorOnGroup = false;
      hasMembership = false;
      expect((await access.userCatalog(issuer, 'user')).folders).toEqual([]);
      await expect(
        createPostgresCatalogAccess(database).userCatalog(issuer, 'user'),
      ).rejects.toThrow('unavailable');
    });
  });

  it('upgrades a stored profile and manages SSH and WebDAV user credential prompts without storing passwords', async () => {
    await withDatabase(async (database) => {
      await provisionPreviousVersion(database, 6);
      const issuer = 'https://identity.example.test/realms/prompt-profiles';
      const subject = 'pilot-user';
      const credentialId = randomUUID();
      const existingId = randomUUID();
      const legacyId = randomUUID();
      const target = {
        protocol: 'sftp',
        host: 'archive.example.test',
        port: 22,
        fingerprint: 'SHA256:' + 'A'.repeat(43),
      } as const;
      await database.query(
        'INSERT INTO openscp_admin.credentials (id, name, kind, version, key_id, iv, tag, ciphertext) VALUES ($1, $2, $3, 1, $4, $5, $6, $7)',
        [
          credentialId,
          'Existing credential',
          'password',
          'key-id',
          'A'.repeat(16),
          'A'.repeat(22),
          'ABC',
        ],
      );
      await database.query(
        'INSERT INTO openscp_admin.connections (id, name, protocol, target, credential_id, enabled) VALUES ($1, $2, $3, $4, $5, true)',
        [existingId, 'Existing stored profile', 'sftp', target, credentialId],
      );
      await database.query(
        'INSERT INTO openscp_admin.connections (id, name, protocol) VALUES ($1, $2, $3)',
        [legacyId, 'Unconfigured legacy record', 'sftp'],
      );
      await migrateAdminDatabase(database);

      const repository = createPostgresCatalogRepository(database);
      let checks = 0;
      const manager = createCatalogManager({
        repository,
        gateway: async () => {
          checks++;
          return { ok: true };
        },
      });
      const existing = await manager.getConnection(existingId);
      expect(existing).toMatchObject({ credentialId, target, enabled: true });
      expect(existing).not.toHaveProperty('userCredentials');
      await expect(manager.getConnection(legacyId)).rejects.toMatchObject({
        code: 'connection_unconfigured',
      });

      const prompt = { mode: 'password', username: 'fixed-login' } as const;
      const switchable = await manager.createConnection({
        name: 'SSH password prompt',
        folderId: null,
        enabled: true,
        target,
        credentialId: null,
        userCredentials: prompt,
      });
      expect(await manager.getConnection(switchable.id)).toEqual(switchable);
      const copy = await manager.copyConnection(switchable.id, {
        name: 'SSH username and password prompt',
        folderId: null,
        credentialId: null,
        userCredentials: { mode: 'username-password' },
      });
      expect(copy).toMatchObject({
        userCredentials: { mode: 'username-password' },
        credentialId: null,
        target,
        enabled: false,
      });
      const webdav = await manager.createConnection({
        name: 'HTTPS WebDAV prompt',
        folderId: null,
        enabled: true,
        target: { protocol: 'webdav', url: 'https://dav.example.test/files' },
        credentialId: null,
        userCredentials: { mode: 'username-password' },
        inheritPermissions: false,
      });
      expect(await manager.getConnection(webdav.id)).toEqual(webdav);
      await expect(manager.checkConnection(switchable.id, 'Bearer fixture')).rejects.toMatchObject({
        status: 409,
        code: 'user_credentials_required',
      });
      expect(checks).toBe(0);
      await expect(
        manager.createConnection({
          name: 'Invalid S3 prompt',
          folderId: null,
          enabled: true,
          target: { protocol: 's3', region: 'us-east-1', bucket: 'fixture-bucket' },
          userCredentials: { mode: 'username-password' },
          credentialId: null,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

      const access = createPostgresCatalogAccess(database);
      for (const id of [switchable.id, copy.id, existingId, legacyId, webdav.id]) {
        await access.saveAssignment(issuer, {
          subjectType: 'user',
          externalId: subject,
          folderId: null,
          connectionId: id,
          permissions: ['read'],
          validFrom: null,
          validUntil: null,
        });
      }
      const scoped = (await access.scopedCatalog(issuer, subject)).connections;
      const entry = scoped.find(({ id }) => id === switchable.id);
      expect(entry).toMatchObject({
        requiresUserCredentials: true,
        address: 'archive.example.test:22',
      });
      expect(entry).not.toHaveProperty('userCredentials');
      expect(entry).not.toHaveProperty('target');
      expect(scoped.find(({ id }) => id === existingId)).toMatchObject({
        address: 'archive.example.test:22',
        credentialName: 'Existing credential',
      });
      expect(scoped.find(({ id }) => id === webdav.id)).toMatchObject({
        address: 'dav.example.test',
        inheritPermissions: false,
      });
      const userConnections = (await access.userCatalog(issuer, subject)).connections;
      expect(userConnections.map(({ id }) => id).sort()).toEqual(
        [existingId, switchable.id, webdav.id].sort(),
      );
      for (const connection of userConnections) {
        expect(connection).not.toHaveProperty('address');
        expect(connection).not.toHaveProperty('credentialName');
      }
      await expect(access.resolveAccess(issuer, subject, switchable.id)).resolves.toMatchObject({
        snapshot: { connection: { credentialId: null, userCredentials: prompt }, credential: null },
      });
      await expect(
        access.checkAccess(issuer, 'unassigned-user', switchable.id),
      ).resolves.toMatchObject({
        allowed: false,
      });
      const sessionKey = { id: randomUUID(), gatewayId: randomUUID() };
      const operations = createPostgresEnterpriseOperations(database);
      await expect(
        operations.register({
          ...sessionKey,
          issuer,
          subject,
          connectionId: switchable.id,
        }),
      ).resolves.toMatchObject({ connectionId: switchable.id });
      await expect(
        operations.renew(sessionKey, { terminalOpen: false, transferCount: 0 }),
      ).resolves.toMatchObject({ connectionId: switchable.id });

      await expect(
        manager.updateConnection(switchable.id, { credentialId, userCredentials: prompt }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      await expect(
        database.query('UPDATE openscp_admin.connections SET user_credentials = $1 WHERE id = $2', [
          { mode: 'password', username: 'fixed-login', password: 'forbidden-column-data' },
          switchable.id,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
      const stored = await manager.updateConnection(switchable.id, { credentialId });
      expect(stored.credentialId).toBe(credentialId);
      expect(stored).not.toHaveProperty('userCredentials');
      const interactive = await manager.updateConnection(switchable.id, {
        credentialId: null,
        userCredentials: { mode: 'username-password' },
      });
      expect(interactive).toMatchObject({
        credentialId: null,
        userCredentials: { mode: 'username-password' },
      });
    });
  });

  it('fences session renewal by gateway, issuer, expiration, and a pending close', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const profile = await provisionOperationProfile(database);
      const store = createPostgresEnterpriseOperations(database);
      const key = { id: randomUUID(), gatewayId: randomUUID() };
      const issuer = 'https://id.example.test/realms/sessions';
      const otherIssuer = issuer + '-other';
      const subject = 'web-user';
      const membershipHash = 'a'.repeat(64);
      const started = await store.register({
        ...key,
        issuer,
        subject,
        connectionId: profile.id,
        membershipHash,
      });
      if (!started) throw new Error('Missing registered session');
      expect(Date.parse(started.leaseUntil) - Date.parse(started.checkedAt)).toBe(60_000);
      expect(await store.register({ ...key, issuer, subject, connectionId: profile.id })).toEqual(
        started,
      );
      const foreign = { ...key, gatewayId: randomUUID() };
      expect(
        await store.register({ ...foreign, issuer, subject, connectionId: profile.id }),
      ).toBeNull();
      expect(await store.find(foreign)).toBeNull();
      expect(await store.listSessions(otherIssuer)).toEqual({ items: [] });
      expect((await store.listSessions(issuer)).items[0]).not.toHaveProperty('membershipHash');
      expect(await store.requestClose(key.id, otherIssuer)).toBe(false);

      const telemetry = { terminalOpen: true, transferCount: 2 };
      const auditTelemetry = { fileAuditRevision: 7, fileAuditAvailable: false, fileAuditLost: 0 };
      expect(await store.renew(key, { ...telemetry, ...auditTelemetry })).toMatchObject(
        auditTelemetry,
      );
      expect((await store.listSessions(issuer)).items[0]).toMatchObject(auditTelemetry);
      expect(await store.renew(foreign, telemetry)).toBeNull();
      expect(await store.renew(key, telemetry)).toMatchObject({ ...telemetry, membershipHash });
      expect(await store.renew(key, telemetry, 'b'.repeat(64))).toMatchObject({
        ...telemetry,
        membershipHash: 'b'.repeat(64),
      });
      const [requested] = await Promise.all([
        store.requestClose(key.id, issuer),
        store.renew(key, telemetry),
      ]);
      expect(requested).toBe(true);
      expect(await store.renew(key, telemetry)).toBeNull();
      expect(
        await store.register({ ...key, issuer, subject, connectionId: profile.id }),
      ).toBeNull();
      expect(await store.finish(foreign, 'manual')).toBeNull();
      const closed = await store.finish(key, 'manual');
      expect(closed).toMatchObject({
        closedAt: expect.any(String),
        closeReason: 'manual',
        terminalOpen: false,
        transferCount: 0,
      });
      expect(await store.finish(key, 'logout')).toEqual(closed);
      expect((await store.listSessions(issuer)).items).toMatchObject([
        {
          id: key.id,
          closeRequestedAt: expect.any(String),
          closedAt: expect.any(String),
          closeReason: 'manual',
        },
      ]);

      const expiredKey = { ...key, id: randomUUID() };
      expect(
        await store.register({ ...expiredKey, issuer, subject, connectionId: profile.id }),
      ).not.toBeNull();
      await database.query(
        `UPDATE openscp_admin.enterprise_sessions
         SET started_at = statement_timestamp() - interval '62 seconds',
             checked_at = statement_timestamp() - interval '61 seconds',
             lease_until = statement_timestamp() - interval '1 second'
         WHERE id = $1`,
        [expiredKey.id],
      );
      expect(await store.renew(expiredKey, telemetry)).toBeNull();
      const activeKey = { ...key, id: randomUUID() };
      await store.register({ ...activeKey, issuer, subject, connectionId: profile.id });
      const sessions = (await store.listSessions(issuer)).items;
      expect(sessions[0]).toMatchObject({ id: activeKey.id });
      const unconfirmed = sessions.find(({ id }) => id === expiredKey.id);
      expect(unconfirmed).toMatchObject({ closedAt: null, closeReason: null });
      expect(Date.parse(unconfirmed?.leaseUntil ?? '')).toBeLessThan(
        Date.parse(await databaseTime(database)),
      );

      const access = {
        issuer,
        subject,
        requestId: randomUUID(),
        action: 'connect',
        outcome: 'denied',
        targetId: profile.id,
        reason: 'permission_denied',
      } as const;
      await store.appendAccess(access);
      await store.appendAccess({ ...access, issuer: otherIssuer });
      expect(
        await store.listAccess(issuer, { action: 'connect', connectionId: profile.id }),
      ).toEqual({
        items: [{ ...access, id: expect.any(String), occurredAt: expect.any(String) }],
      });
      expect(await store.listAccess(issuer, { outcome: 'success' })).toEqual({ items: [] });
    });
  });

  it('admits only corporate events from the right lease and policy generation, with exact deduplication', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const profile = await provisionOperationProfile(database);
      const store = createPostgresEnterpriseOperations(database);
      const key = { id: randomUUID(), gatewayId: randomUUID() };
      const issuer = 'https://id.example.test/realms/file-audit';
      const subject = 'audited-user';
      expect(
        await store.register({ ...key, issuer, subject, connectionId: profile.id }),
      ).not.toBeNull();
      const disabled = await store.readPolicy();
      expect(disabled.fileAudit).toEqual(defaultFileAuditPolicy);
      const event: FileAuditEvent = {
        eventId: randomUUID(),
        operationId: randomUUID(),
        policyRevision: disabled.revision,
        user: { iss: issuer, sub: subject },
        sessionId: key.id,
        connectionId: profile.id,
        occurredAt: await databaseTime(database),
        action: 'copy',
        side: 'source',
        sourcePath: '/corporate/report.csv',
        sizeBytes: 8192,
        outcome: 'success',
        errorCode: null,
      };
      expect(await store.appendFileEvents(key.gatewayId, [event])).toEqual({ accepted: [] });
      const policy: FileAuditPolicy = {
        enabled: true,
        actions: ['copy'],
        outcomes: ['success'],
        retentionDays: 30,
      };
      const enabled = await store.updatePolicy(disabled.revision, policy);
      if (!enabled) throw new Error('Missing enabled audit policy');
      expect(await store.updatePolicy(disabled.revision, policy)).toBeNull();
      expect(await store.updatePolicy(enabled.revision, policy)).toEqual(enabled);
      const activeEvent = {
        ...event,
        policyRevision: enabled.revision,
        occurredAt: await databaseTime(database),
      };
      expect(await store.appendFileEvents(randomUUID(), [activeEvent])).toEqual({ accepted: [] });
      expect(
        await store.appendFileEvents(key.gatewayId, [
          { ...activeEvent, user: { iss: issuer, sub: 'other' } },
        ]),
      ).toEqual({ accepted: [] });
      expect(
        await store.appendFileEvents(key.gatewayId, [{ ...activeEvent, sessionId: randomUUID() }]),
      ).toEqual({ accepted: [] });
      expect(
        await store.appendFileEvents(key.gatewayId, [
          { ...activeEvent, targetPath: '/private/path' },
        ]),
      ).toEqual({ accepted: [] });
      expect(
        await store.appendFileEvents(key.gatewayId, [
          { ...activeEvent, occurredAt: await databaseTime(database, 90) },
        ]),
      ).toEqual({ accepted: [] });
      expect(
        await store.appendFileEvents(key.gatewayId, [
          activeEvent,
          { ...activeEvent, sourcePath: '/conflicting' },
        ]),
      ).toEqual({ accepted: [] });

      const accepted = { accepted: [activeEvent.eventId] };
      const confirmations = await Promise.all([
        store.appendFileEvents(key.gatewayId, [activeEvent, activeEvent]),
        store.appendFileEvents(key.gatewayId, [activeEvent]),
      ]);
      expect(confirmations).toEqual([accepted, accepted]);
      expect(
        await store.appendFileEvents(key.gatewayId, [{ ...activeEvent, sizeBytes: 2 }]),
      ).toEqual({ accepted: [] });
      expect(await store.listFileEvents(issuer + '-other', {})).toEqual({ items: [] });
      expect(await store.listFileEvents(issuer, { operationId: activeEvent.operationId })).toEqual({
        items: [activeEvent],
      });
      expect(await store.listFileEvents(issuer, { action: 'upload' })).toEqual({ items: [] });

      const queued = { ...activeEvent, eventId: randomUUID() };
      await store.finish(key, 'revoked');
      expect(await store.appendFileEvents(key.gatewayId, [queued])).toEqual({
        accepted: [queued.eventId],
      });
      const stopped = await store.updatePolicy(enabled.revision, { ...policy, enabled: false });
      if (!stopped) throw new Error('Missing disabled audit policy');
      const reenabled = await store.updatePolicy(stopped.revision, policy);
      if (!reenabled) throw new Error('Missing new audit generation');
      expect(
        await store.appendFileEvents(key.gatewayId, [{ ...queued, eventId: randomUUID() }]),
      ).toEqual({ accepted: [] });
      expect((await store.listFileEvents(issuer, {})).items).toHaveLength(2);
    });
  });

  it('admits a cancellation shortly after revocation only with a proven operation start', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const profile = await provisionOperationProfile(database);
      const store = createPostgresEnterpriseOperations(database);
      const key = { id: randomUUID(), gatewayId: randomUUID() };
      const issuer = 'https://id.example.test/realms/audit-lease';
      const subject = 'audited-user';
      const current = await store.readPolicy();
      const policy = await store.updatePolicy(current.revision, {
        enabled: true,
        actions: ['upload'],
        outcomes: ['success', 'error', 'cancelled'],
        retentionDays: 30,
      });
      if (!policy) throw new Error('Missing enabled audit policy');
      await store.register({ ...key, issuer, subject, connectionId: profile.id });
      await store.finish(key, 'revoked');

      const closed = Date.parse(await databaseTime(database, -30));
      const at = (offset: number) => new Date(closed + offset * 1000).toISOString();
      await database.query(
        `UPDATE openscp_admin.enterprise_sessions
         SET started_at = $1, checked_at = $1, lease_until = $1::timestamptz + interval '60 seconds',
             closed_at = $2 WHERE id = $3`,
        [at(-30), at(0), key.id],
      );
      await database.query(
        'UPDATE openscp_admin.file_audit_policies SET applied_at = $1 WHERE revision = $2',
        [at(-31), policy.revision],
      );

      const event: FileAuditEvent = {
        eventId: randomUUID(),
        operationId: randomUUID(),
        policyRevision: policy.revision,
        user: { iss: issuer, sub: subject },
        sessionId: key.id,
        connectionId: profile.id,
        startedAt: at(-3),
        occurredAt: at(1),
        action: 'upload',
        side: 'destination',
        targetPath: '/corporate/revoked.dat',
        sizeBytes: null,
        outcome: 'cancelled',
        errorCode: 'revoked',
      };
      expect(await store.appendFileEvents(key.gatewayId, [event])).toEqual({
        accepted: [event.eventId],
      });

      const boundary = { ...event, eventId: randomUUID(), occurredAt: at(10) };
      expect(await store.appendFileEvents(key.gatewayId, [boundary])).toEqual({
        accepted: [boundary.eventId],
      });
      const legacy = { ...event };
      delete legacy.startedAt;
      const denied: FileAuditEvent[] = [
        { ...event, eventId: randomUUID(), occurredAt: at(11) },
        { ...event, eventId: randomUUID(), startedAt: at(1) },
        { ...event, eventId: randomUUID(), startedAt: at(-31) },
        { ...event, eventId: randomUUID(), occurredAt: at(-5) },
        { ...event, eventId: randomUUID(), outcome: 'success', errorCode: null },
        { ...event, eventId: randomUUID(), outcome: 'error' },
        { ...legacy, eventId: randomUUID() },
      ];
      expect(await store.appendFileEvents(key.gatewayId, denied)).toEqual({ accepted: [] });
      const history = (await store.listFileEvents(issuer, {})).items;
      expect(history.map(({ eventId }) => eventId)).toEqual([boundary.eventId, event.eventId]);
      for (const item of history) expect(item).not.toHaveProperty('startedAt');
    });
  });

  it('does not re-admit purged events after increasing file-audit retention', async () => {
    await withDatabase(async (database) => {
      await migrateAdminDatabase(database);
      const profile = await provisionOperationProfile(database);
      const store = createPostgresEnterpriseOperations(database);
      const key = { id: randomUUID(), gatewayId: randomUUID() };
      const issuer = 'https://id.example.test/realms/retention';
      const subject = 'audit-user';
      const before = await store.readPolicy();
      const policy: FileAuditPolicy = {
        enabled: true,
        actions: ['upload'],
        outcomes: ['success'],
        retentionDays: 30,
      };
      const enabled = await store.updatePolicy(before.revision, policy);
      if (!enabled) throw new Error('Missing enabled audit policy');
      await store.register({ ...key, issuer, subject, connectionId: profile.id });
      await database.query(
        `UPDATE openscp_admin.file_audit_policies
         SET applied_at = statement_timestamp() - interval '3 days' WHERE revision = $1`,
        [enabled.revision],
      );
      await database.query(
        `UPDATE openscp_admin.enterprise_sessions
         SET started_at = $1, checked_at = $1, lease_until = $1::timestamptz + interval '60 seconds'
         WHERE id = $2`,
        [await databaseTime(database, -2 * 24 * 60 * 60), key.id],
      );
      const event: FileAuditEvent = {
        eventId: randomUUID(),
        operationId: randomUUID(),
        policyRevision: enabled.revision,
        user: { iss: issuer, sub: subject },
        sessionId: key.id,
        connectionId: profile.id,
        occurredAt: await databaseTime(database, -2 * 24 * 60 * 60 + 10),
        action: 'upload',
        side: 'destination',
        targetPath: '/corporate/retained.dat',
        sizeBytes: null,
        outcome: 'success',
        errorCode: null,
      };
      expect(await store.appendFileEvents(key.gatewayId, [event])).toEqual({
        accepted: [event.eventId],
      });
      await store.appendAccess({
        issuer,
        subject,
        requestId: randomUUID(),
        action: 'login',
        outcome: 'success',
        targetId: null,
        reason: null,
      });
      const shorter = await store.updatePolicy(enabled.revision, { ...policy, retentionDays: 1 });
      if (!shorter) throw new Error('Missing reduced retention policy');
      await store.prune();
      expect(await store.listFileEvents(issuer, {})).toEqual({ items: [] });
      const cut = await database.query<{ retained: boolean }>(
        'SELECT discard_before > $1 AS retained FROM openscp_admin.file_audit_retention WHERE singleton',
        [event.occurredAt],
      );
      expect(cut.rows).toEqual([{ retained: true }]);
      expect(await store.find(key)).toBeNull();
      expect(await store.updatePolicy(shorter.revision, policy)).not.toBeNull();
      expect(await store.appendFileEvents(key.gatewayId, [event])).toEqual({ accepted: [] });
      expect((await store.listAccess(issuer, {})).items).toHaveLength(1);
    });
  });

  it('enforces relationships and grants the runtime role only required audit access', async () => {
    await withDatabase(async (database, url, control) => {
      await migrateAdminDatabase(database);
      const folderId = randomUUID();
      const connectionId = randomUUID();
      await database.query('INSERT INTO openscp_admin.folders (id, name) VALUES ($1, $2)', [
        folderId,
        'Root',
      ]);
      const addConnection =
        'INSERT INTO openscp_admin.connections (id, folder_id, name, protocol) VALUES ($1, $2, $3, $4)';
      await expect(
        database.query(addConnection, [connectionId, randomUUID(), 'Target', 'sftp']),
      ).rejects.toMatchObject({ code: '23503' });
      await database.query(addConnection, [connectionId, folderId, 'Target', 'sftp']);

      const assign = `
        INSERT INTO openscp_admin.assignments
          (subject_type, issuer, external_id, folder_id, connection_id, permissions, valid_until)
        VALUES ('group', $1, $2, $3, $4, $5, $6)
      `;
      const issuer = 'https://id.example.test/realms/test';
      const group = 'team-1';
      const validUntil = '2030-01-02T03:04:05.000Z';
      await expect(
        database.query(assign, [issuer, group, folderId, connectionId, ['read'], validUntil]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        database.query(assign, [issuer, group, folderId, null, ['unknown'], validUntil]),
      ).rejects.toMatchObject({ code: '23514' });
      await database.query(assign, [issuer, group, folderId, null, ['read'], validUntil]);

      const role = databaseName('role');
      await control.query(`CREATE ROLE ${quote(role)} NOLOGIN`);
      const unprivileged = new Pool({ connectionString: url, options: `-c role=${role}` });
      try {
        const repository = createPostgresAdminRepository(unprivileged);
        expect(await repository.ready()).toBe(false);
        await database.query(`GRANT USAGE ON SCHEMA openscp_admin TO ${quote(role)}`);
        await database.query(
          `GRANT SELECT ON openscp_admin.schema_migrations, openscp_admin.folders, openscp_admin.connections,
            openscp_admin.credentials, openscp_admin.assignments, openscp_admin.configuration,
            openscp_admin.enterprise_sessions, openscp_admin.access_audit_events, openscp_admin.file_audit_policies,
            openscp_admin.file_audit_retention, openscp_admin.file_audit_events TO ${quote(role)}`,
        );
        await database.query(`REVOKE SELECT ON openscp_admin.credentials FROM ${quote(role)}`);
        expect(await repository.ready()).toBe(false);
        await database.query(`GRANT SELECT ON openscp_admin.credentials TO ${quote(role)}`);
        expect(await repository.ready()).toBe(true);
        await expect(migrateAdminDatabase(unprivileged)).rejects.toMatchObject({ code: '42501' });
        await expect(
          unprivileged.query('DELETE FROM openscp_admin.connections'),
        ).rejects.toMatchObject({
          code: '42501',
        });
        expect(await repository.assignments()).toEqual({
          items: [
            {
              id: expect.any(String),
              subjectType: 'group',
              issuer,
              externalId: group,
              folderId,
              connectionId: null,
              permissions: ['read'],
              validFrom: null,
              validUntil,
            },
          ],
        });
        await expect(
          unprivileged.query('SELECT id FROM openscp_admin.assignments_archive'),
        ).rejects.toMatchObject({ code: '42501' });
        await database.query(
          `GRANT INSERT, UPDATE, DELETE ON openscp_admin.enterprise_sessions TO ${quote(role)}`,
        );
        await database.query(
          `GRANT INSERT ON openscp_admin.access_audit_events, openscp_admin.file_audit_policies TO ${quote(role)}`,
        );
        await database.query(
          `GRANT INSERT, DELETE ON openscp_admin.file_audit_events TO ${quote(role)}`,
        );
        await database.query(
          `GRANT UPDATE ON openscp_admin.file_audit_retention TO ${quote(role)}`,
        );
        await database.query(
          `GRANT UPDATE (revision) ON openscp_admin.configuration TO ${quote(role)}`,
        );

        const store = createPostgresEnterpriseOperations(unprivileged);
        const profile = await provisionOperationProfile(database);
        const key = { id: randomUUID(), gatewayId: randomUUID() };
        const subject = 'runtime-user';
        expect(
          await store.register({ ...key, issuer, subject, connectionId: profile.id }),
        ).not.toBeNull();
        const current = await store.readPolicy();
        const enabled = await store.updatePolicy(current.revision, {
          ...current.fileAudit,
          enabled: true,
        });
        if (!enabled) throw new Error('Missing enabled audit policy');
        const event: FileAuditEvent = {
          eventId: randomUUID(),
          operationId: randomUUID(),
          policyRevision: enabled.revision,
          user: { iss: issuer, sub: subject },
          sessionId: key.id,
          connectionId: profile.id,
          occurredAt: await databaseTime(database),
          action: 'upload',
          side: 'destination',
          targetPath: '/corporate/report.csv',
          sizeBytes: 47,
          outcome: 'success',
          errorCode: null,
        };
        expect(await store.appendFileEvents(key.gatewayId, [event])).toEqual({
          accepted: [event.eventId],
        });
        await store.prune();
        expect((await store.listFileEvents(issuer, {})).items).toEqual([event]);
        await store.appendAccess({
          issuer,
          subject,
          requestId: randomUUID(),
          action: 'login',
          outcome: 'success',
          targetId: null,
          reason: null,
        });
        await expect(
          unprivileged.query('DELETE FROM openscp_admin.access_audit_events'),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          unprivileged.query('UPDATE openscp_admin.file_audit_events SET size_bytes = 0'),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await unprivileged.end();
        await database.query(`DROP OWNED BY ${quote(role)}`);
        await control.query(`DROP ROLE ${quote(role)}`);
      }
    });
  });
});
