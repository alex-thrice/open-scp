import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createCipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';

const ids = {
  admin: '6da07d6c-152c-4fde-a17c-405c339c7ec1',
  user: '6da07d6c-152c-4fde-a17c-405c339c7ec2',
  group: '6da07d6c-152c-4fde-a17c-405c339c7ec3',
  folder: '6da07d6c-152c-4fde-a17c-405c339c7ec4',
  credential: '6da07d6c-152c-4fde-a17c-405c339c7ec5',
  connection: '6da07d6c-152c-4fde-a17c-405c339c7ec6',
};

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing demo setting ${name}`);
  return value;
}

function sealDemoCredential() {
  const keyId = required('OPENSCP_ADMIN_SECRET_KEY_ID');
  const encoded = JSON.parse(required('OPENSCP_ADMIN_SECRET_KEYS'))?.[keyId];
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(keyId) || typeof encoded !== 'string')
    throw new Error('Invalid demo vault key');
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encoded)
    throw new Error('Invalid demo vault key');

  // Формат конверта совпадает с src/admin-api/catalog-vault.ts.
  const kind = 'password';
  const version = 1;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(
    Buffer.from(
      JSON.stringify(['openscp-admin:credentials:v1', ids.credential, kind, version, keyId]),
    ),
  );
  const ciphertext = Buffer.concat([
    cipher.update(
      JSON.stringify({ kind, username: 'openscp-demo', password: 'openscp-demo-sftp' }),
    ),
    cipher.final(),
  ]);
  return [
    ids.credential,
    'Учётная запись демохранилища',
    kind,
    version,
    keyId,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ];
}

async function provisionRuntime(client, password) {
  const role = await client.query(
    "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openscp_demo_runtime'",
  );
  if (!role.rowCount) await client.query('CREATE ROLE openscp_demo_runtime');
  const { rows } = await client.query(
    `SELECT pg_catalog.format(
       'ALTER ROLE openscp_demo_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
       $1::text
     ) AS statement,
     pg_catalog.format('GRANT CONNECT ON DATABASE %I TO openscp_demo_runtime', current_database()) AS connect`,
    [password],
  );
  await client.query(rows[0].statement);
  await client.query(rows[0].connect);
  await client.query(`
    GRANT USAGE ON SCHEMA openscp_admin TO openscp_demo_runtime;
    GRANT SELECT ON openscp_admin.schema_migrations, openscp_admin.folders,
      openscp_admin.connections, openscp_admin.credentials, openscp_admin.assignments,
      openscp_admin.configuration, openscp_admin.enterprise_sessions,
      openscp_admin.access_audit_events, openscp_admin.file_audit_policies,
      openscp_admin.file_audit_retention, openscp_admin.file_audit_events
      TO openscp_demo_runtime;
    GRANT INSERT, UPDATE, DELETE ON openscp_admin.folders, openscp_admin.connections,
      openscp_admin.credentials, openscp_admin.assignments, openscp_admin.enterprise_sessions
      TO openscp_demo_runtime;
    GRANT INSERT ON openscp_admin.access_audit_events, openscp_admin.file_audit_policies
      TO openscp_demo_runtime;
    GRANT INSERT, DELETE ON openscp_admin.file_audit_events TO openscp_demo_runtime;
    GRANT UPDATE ON openscp_admin.file_audit_retention TO openscp_demo_runtime;
    GRANT UPDATE (revision) ON openscp_admin.configuration TO openscp_demo_runtime;
  `);
}

async function seed(client, issuer, fingerprint) {
  await client.query('INSERT INTO openscp_admin.folders (id, name) VALUES ($1, $2)', [
    ids.folder,
    'Демонстрационное хранилище',
  ]);
  await client.query(
    `INSERT INTO openscp_admin.credentials (id, name, kind, version, key_id, iv, tag, ciphertext)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    sealDemoCredential(),
  );
  await client.query(
    `INSERT INTO openscp_admin.connections (id, folder_id, name, protocol, enabled, target, credential_id)
     VALUES ($1, $2, $3, 'sftp', true, $4, $5)`,
    [
      ids.connection,
      ids.folder,
      'Демо SFTP',
      { protocol: 'sftp', host: 'sftp', port: 22, fingerprint, initialDirectory: '/files' },
      ids.credential,
    ],
  );
  await client.query(
    `INSERT INTO openscp_admin.assignments
       (issuer, subject_type, external_id, folder_id, connection_id, permissions)
     VALUES
       ($1, 'user', $2, $5, NULL, ARRAY['read', 'edit', 'delete']),
       ($1, 'group', $3, $5, NULL, ARRAY['read', 'edit']),
       ($1, 'user', $4, NULL, $6, ARRAY['read'])`,
    [issuer, ids.admin, ids.group, ids.user, ids.folder, ids.connection],
  );
}

async function main() {
  const issuer = required('OPENSCP_ADMIN_ISSUER');
  const url = new URL(issuer);
  if (url.protocol !== 'https:' || issuer !== url.origin + '/realms/openscp-demo')
    throw new Error('Demo setup expects the openscp-demo realm on an HTTPS origin');
  const fingerprint = (await readFile('/run/demo-sftp-public/fingerprint', 'utf8')).trim();
  if (!/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u.test(fingerprint))
    throw new Error('Invalid demo SFTP fingerprint');

  const client = new pg.Client({
    connectionString: required('OPENSCP_ADMIN_MIGRATION_DATABASE_URL'),
    connectionTimeoutMillis: 10000,
    statement_timeout: 60000,
  });
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(1329873747, 17365)');
    await provisionRuntime(client, required('DEMO_POSTGRES_RUNTIME_PASSWORD'));
    await client.query(`
      CREATE TABLE IF NOT EXISTS openscp_admin.demo_seed (
        version integer PRIMARY KEY
      )
    `);
    const marker = await client.query(
      'INSERT INTO openscp_admin.demo_seed (version) VALUES (1) ON CONFLICT DO NOTHING',
    );
    if (marker.rowCount) await seed(client, issuer, fingerprint);
    await client.query('COMMIT');
    console.log(marker.rowCount ? 'Demo catalog seeded.' : 'Demo catalog already initialized.');
  } finally {
    await client.end();
  }
}

await main().catch((error) => {
  console.error(`Demo PostgreSQL setup failed: ${error.code ?? error.message}`);
  process.exitCode = 1;
});
