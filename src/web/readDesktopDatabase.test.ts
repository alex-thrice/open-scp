// @vitest-environment node
import initSqlJs, { type Database } from 'sql.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDesktopDatabase } from './readDesktopDatabase';

const sql = await initSqlJs();
let database: Database;
const appearance = { theme: 'system', density: 'compact', showHidden: false };
const sftp = {
  id: crypto.randomUUID(),
  kind: 'sftp',
  name: 'Reports',
  host: 'files.example.test',
  username: 'reader',
  port: 2222,
  authentication: { method: 'agent' },
};

beforeEach(() => {
  database = new sql.Database();
  database.run(`
    PRAGMA user_version = 4;
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE profiles (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
  `);
});
afterEach(() => database.close());

const saveProfile = (profile: { id: string } & Record<string, unknown>) =>
  database.run('INSERT INTO profiles VALUES (?, ?)', [profile.id, JSON.stringify(profile)]);

describe('reading desktop preferences in the browser', () => {
  it('projects only shareable fields and reads the selected group without trusting desktop keys', () => {
    database.run(`
      CREATE TABLE credentials (ciphertext BLOB);
      INSERT INTO credentials VALUES ('private data');
      CREATE TABLE trusted_hosts (fingerprint TEXT);
      INSERT INTO trusted_hosts VALUES ('private fingerprint');
      INSERT INTO settings VALUES ('language', 'ru'), ('editor-path', 'private path');
    `);
    database.run("INSERT INTO settings VALUES ('appearance', ?), (?, 'Work')", [
      JSON.stringify(appearance),
      'group:' + sftp.id,
    ]);
    const profile = {
      ...sftp,
      authentication: {
        method: 'private-key',
        privateKeyPath: '/private/key',
        passphrase: { id: crypto.randomUUID(), storage: 'safe-storage' },
      },
    };
    saveProfile(profile);
    const result = readDesktopDatabase(database);
    expect(result).toEqual({
      language: 'ru',
      appearance,
      profiles: [
        {
          id: expect.any(String),
          kind: 'sftp',
          name: 'Reports',
          host: 'files.example.test',
          port: 2222,
          group: 'Work',
          username: 'reader',
          initialDirectory: '/',
          timeout: 20000,
          keepalive: 10000,
        },
      ],
      skipped: 0,
      passwordRequired: 1,
    });
    expect(result.profiles[0]?.id).not.toBe(profile.id);
    expect(database.exec('PRAGMA trusted_schema')[0]?.values).toEqual([[0]]);
    expect(() => database.run('DELETE FROM profiles')).toThrow();
  });

  it('reads older data, skips unrelated and damaged profiles and omits missing settings', () => {
    database.run(`
      PRAGMA user_version = 1;
      INSERT INTO profiles VALUES ('unknown', '{"kind":"legacy"}'), ('invalid', 'not json');
      INSERT INTO settings VALUES ('language', 'xx'), ('appearance', '{"theme":"unknown"}');
    `);
    saveProfile({ ...sftp, id: crypto.randomUUID(), kind: 'unsupported' });
    saveProfile({ ...sftp, id: crypto.randomUUID(), password: 'injected' });
    saveProfile({
      ...sftp,
      authentication: {
        method: 'password',
        secret: { id: crypto.randomUUID(), storage: 'safe-storage' },
      },
      initialDirectory: '/inbox',
      timeout: 30000,
      keepalive: 15000,
    });
    const result = readDesktopDatabase(database);
    expect(result.language).toBeUndefined();
    expect(result.appearance).toBeUndefined();
    expect(result.skipped).toBe(4);
    expect(result.passwordRequired).toBe(0);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]).toMatchObject({
      initialDirectory: '/inbox',
      timeout: 30000,
      keepalive: 15000,
      group: '',
    });
    expect(result.profiles[0]).not.toHaveProperty('authentication');
  });

  it('imports supported desktop protocols without secret references or browser-login metadata', () => {
    const secret = { id: crypto.randomUUID(), storage: 'safe-storage' };
    saveProfile({ ...sftp, kind: 'scp' });
    saveProfile({
      ...sftp,
      id: crypto.randomUUID(),
      kind: 'ftp',
      port: 21,
      authentication: { method: 'password', secret },
    });
    saveProfile({
      id: crypto.randomUUID(),
      name: 'DAV',
      kind: 'webdav',
      username: 'reader',
      url: 'https://example.test/dav/',
      serverUrl: 'https://example.test/',
      authentication: { method: 'browser', secret },
    });
    saveProfile({
      id: crypto.randomUUID(),
      name: 'Objects',
      kind: 's3',
      region: 'eu-west-2',
      bucket: 'files',
      initialPrefix: 'reports/',
      forcePathStyle: true,
      accessKeyId: 'reader',
      secret,
    });
    const result = readDesktopDatabase(database);
    expect(result.skipped).toBe(0);
    expect(result.passwordRequired).toBe(2);
    expect(result.profiles).toHaveLength(4);
    expect(result.profiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'scp', host: sftp.host, keepalive: 10000 }),
        expect.objectContaining({ kind: 'ftp', port: 21, timeout: 20000 }),
        expect.objectContaining({
          kind: 'webdav',
          url: 'https://example.test/dav/',
          initialDirectory: '/',
        }),
        expect.objectContaining({
          kind: 's3',
          bucket: 'files',
          region: 'eu-west-2',
          initialPrefix: 'reports/',
          forcePathStyle: true,
          endpoint: '',
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain(secret.id);
    expect(JSON.stringify(result)).not.toContain('serverUrl');
  });

  it.each([
    'PRAGMA user_version = 0',
    'PRAGMA user_version = 5',
    'DROP TABLE settings',
    'ALTER TABLE profiles RENAME COLUMN metadata TO value',
    'DROP TABLE profiles; CREATE VIEW profiles AS SELECT key AS id, value AS metadata FROM settings',
  ])('rejects incompatible schemas (%s)', (statement) => {
    database.run(statement);
    expect(() => readDesktopDatabase(database)).toThrow();
  });

  it('rejects a truncated database before returning settings or profiles', () => {
    saveProfile(sftp);
    const damaged = new sql.Database(database.export().slice(0, 512));
    try {
      expect(() => readDesktopDatabase(damaged)).toThrow();
    } finally {
      damaged.close();
    }
  });

  it('rejects excessively large collections instead of importing just the first 1000 profiles', () => {
    database.run(`
      WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM ids WHERE id < 1001)
      INSERT INTO profiles SELECT id, '{}' FROM ids
    `);
    expect(() => readDesktopDatabase(database)).toThrow('Too many OpenSCP profiles.');
  });
});
