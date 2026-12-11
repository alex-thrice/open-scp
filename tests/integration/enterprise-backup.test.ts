import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createPostgresCatalogAccess } from '../../src/admin-api/catalog-access';
import { createPostgresCatalogRepository } from '../../src/admin-api/catalog-repository';
import { createCatalogVault } from '../../src/admin-api/catalog-vault';
import { createPostgresAdminRepository, migrateAdminDatabase } from '../../src/admin-api/database';
import type { IdentityDirectory } from '../../src/admin-api/identity-directory';

const databaseContainer = process.env.OPENSCP_ADMIN_TEST_DB_CONTAINER;
const connectionString = process.env.OPENSCP_ADMIN_TEST_DATABASE_URL;
const issuer = 'https://identity.example.test/realms/recovery';
const groupId = 'recovery-pilot-group';
const member = 'recovery-member';
const refreshedAt = '2026-01-01T00:00:00.000Z';

const docker = (args: string[], input?: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { encoding: 'buffer', timeout: 60_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, output) => {
        if (error) reject(new Error('Docker backup fixture command failed (' + error.code + ')'));
        else resolve(output);
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });

const verifyFixture = async () => {
  assert(databaseContainer && connectionString, 'Set the disposable PostgreSQL fixture variables');
  const project = /^(openscp-enterprise-test-[a-f0-9]{8})-db$/u.exec(databaseContainer)?.[1];
  assert(project, 'Unexpected recovery test container name');
  const marker = await docker([
    'inspect',
    '--format',
    '{{ index .Config.Labels "org.openscp.test-project" }}',
    databaseContainer,
  ]);
  assert.equal(marker.toString().trim(), project);
  const binding = await docker(['port', databaseContainer, '5432/tcp']);
  const url = new URL(connectionString);
  assert(
    url.protocol === 'postgresql:' &&
      url.hostname === '127.0.0.1' &&
      url.username === 'postgres' &&
      url.pathname === '/postgres' &&
      !url.search &&
      !url.hash &&
      binding.toString().trim() === url.host,
    'The recovery test must use the verified PostgreSQL test container',
  );
  return { container: databaseContainer, url };
};

const quote = (database: string) => {
  assert(/^openscp_recovery_[a-f0-9]{20}_(source|restored)$/u.test(database));
  return '"' + database + '"';
};

const runBackup = (container: string, database: string) =>
  docker([
    'exec',
    container,
    'pg_dump',
    '--username=postgres',
    '--format=custom',
    '--schema=openscp_admin',
    '--no-owner',
    '--no-acl',
    '--dbname=' + database,
  ]);

const useArchive = (container: string, dump: Buffer, ...args: string[]) =>
  docker(['exec', '-i', container, 'pg_restore', ...args], dump);

const directory = (): IdentityDirectory => {
  const group = {
    item: { issuer, externalId: groupId, name: 'Recovery pilot group', path: null, parentId: null },
    refreshedAt,
  };
  return {
    listUsers: vi.fn(),
    listGroups: vi.fn(),
    user: vi.fn(),
    group: async (id) => (id === groupId ? group : null),
    userGroups: async (subject, { offset, limit }) => ({
      items: subject === member && offset === 0 ? [group.item] : [],
      offset,
      limit,
      hasMore: false,
      refreshedAt,
    }),
    groupMembers: vi.fn(),
    groupChildren: vi.fn(),
    resolveSubject: async (realm, sub) =>
      realm === issuer
        ? {
            item: {
              issuer,
              externalId: sub,
              username: sub,
              firstName: null,
              lastName: null,
              email: null,
              enabled: true,
            },
            refreshedAt,
          }
        : null,
  };
};

describe.skipIf(!databaseContainer)('Enterprise PostgreSQL backup and recovery', () => {
  it('restores a usable catalog and group assignment while keeping the password key outside the dump', async () => {
    const { container, url } = await verifyFixture();
    const prefix = 'openscp_recovery_' + randomBytes(10).toString('hex');
    const sourceDatabase = prefix + '_source';
    const restoredDatabase = prefix + '_restored';
    const databaseNames = new Set<string>();
    const pools: Pool[] = [];
    const control = new Pool({ connectionString: url.href });
    const createDatabase = async (database: string) => {
      await control.query('CREATE DATABASE ' + quote(database));
      databaseNames.add(database);
      const target = new URL(url);
      target.pathname = '/' + database;
      const databasePool = new Pool({ connectionString: target.href });
      pools.push(databasePool);
      return databasePool;
    };

    try {
      const source = await createDatabase(sourceDatabase);
      const restored = await createDatabase(restoredDatabase);
      await migrateAdminDatabase(source);
      const catalog = createPostgresCatalogRepository(source);
      const vaultKey = randomBytes(32).toString('base64url');
      const keyId = 'recovery-fixture';
      const vault = createCatalogVault(JSON.stringify({ [keyId]: vaultKey }), keyId);
      assert(vault);
      const secret = {
        kind: 'password',
        username: 'test-login-' + randomUUID(),
        password: randomBytes(24).toString('base64url'),
      } as const;
      const secretContext = { id: randomUUID(), kind: secret.kind, version: 1 };
      const envelope = vault.seal(secretContext, secret);
      await catalog.createCredential({ ...secretContext, name: 'Recovery account', envelope });
      const folder = await catalog.createFolder('Recovery connections');
      const profile = await catalog.createConnection({
        name: 'Recovery SFTP',
        folderId: folder.id,
        protocol: 'sftp',
        enabled: true,
        credentialId: secretContext.id,
        target: {
          protocol: 'sftp',
          host: 'files.example.test',
          port: 22,
          fingerprint: 'SHA256:' + 'A'.repeat(43),
        },
      });
      const access = createPostgresCatalogAccess(source, directory());
      const assignment = await access.saveAssignment(issuer, {
        subjectType: 'group',
        externalId: groupId,
        folderId: folder.id,
        connectionId: null,
        permissions: ['read'],
        validFrom: null,
        validUntil: null,
      });
      assert(assignment);
      await expect(access.checkAccess(issuer, member, profile.id)).resolves.toMatchObject({
        allowed: true,
      });

      const dump = await runBackup(container, sourceDatabase);
      expect(dump.subarray(0, 5).toString()).toBe('PGDMP');
      const script = (
        await useArchive(container, dump, '--no-owner', '--no-acl', '--file=-')
      ).toString();
      expect(script.includes(profile.name)).toBe(true);
      expect(script.includes(groupId)).toBe(true);
      expect(script.includes(envelope.ciphertext)).toBe(true);
      expect(
        [secret.username, secret.password, vaultKey].some((value) => script.includes(value)),
      ).toBe(false);

      await useArchive(
        container,
        dump,
        '--username=postgres',
        '--exit-on-error',
        '--single-transaction',
        '--no-owner',
        '--no-acl',
        '--dbname=' + restoredDatabase,
      );
      await expect(createPostgresAdminRepository(restored).ready()).resolves.toBe(true);
      await migrateAdminDatabase(restored);

      const recovered = createPostgresCatalogAccess(restored, directory());
      await expect(recovered.assignments(issuer)).resolves.toEqual({ items: [assignment] });
      await expect(
        recovered.resolveAccess(issuer, 'outside-group', profile.id),
      ).resolves.toBeNull();
      const resolved = await recovered.resolveAccess(issuer, member, profile.id);
      const credential = resolved?.snapshot.credential;
      assert(credential && resolved.snapshot.connection.id === profile.id);
      expect(credential.envelope).toEqual(envelope);
      expect(vault.open(credential, credential.envelope)).toEqual(secret);
      const wrongVault = createCatalogVault(
        JSON.stringify({ [keyId]: randomBytes(32).toString('base64url') }),
        keyId,
      );
      assert(wrongVault);
      expect(() => wrongVault.open(credential, credential.envelope)).toThrow(
        'secret is unavailable',
      );
    } finally {
      try {
        await Promise.allSettled(pools.map((pool) => pool.end()));
        await Promise.all(
          [...databaseNames].map((database) => control.query('DROP DATABASE ' + quote(database))),
        );
      } finally {
        await control.end();
      }
    }
  });
});
