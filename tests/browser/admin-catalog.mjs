import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { URL } from 'node:url';
import { expect } from '@playwright/test';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const { fetch } = globalThis;
const catalog = '/api/v1/admin/catalog';
const fingerprint = () => 'SHA256:' + randomBytes(32).toString('base64').replace(/=+$/u, '');

export async function startCatalogGateway({ key, cert, issuer }) {
  const token = randomBytes(32).toString('base64url');
  const ownerSecret = randomBytes(32).toString('base64url');
  const replacementSecret = randomBytes(32).toString('base64url');
  const fingerprints = { accepted: fingerprint(), changed: fingerprint() };
  const handles = new Set();
  const keys = createRemoteJWKSet(new URL(issuer + '/protocol/openid-connect/certs'));
  const server = createServer({ key, cert }, async (request, response) => {
    const remoteToken = Buffer.from(request.headers['x-openscp-service-token'] ?? '');
    const expectedToken = Buffer.from(token);
    const bearer = /^Bearer ([\w.-]+)$/u.exec(request.headers.authorization ?? '')?.[1];
    if (
      request.method !== 'POST' ||
      request.url !== '/catalog-check' ||
      !bearer ||
      remoteToken.length !== expectedToken.length ||
      !timingSafeEqual(expectedToken, remoteToken)
    ) {
      response.writeHead(403).end();
      return;
    }
    try {
      const { payload } = await jwtVerify(bearer, keys, {
        issuer,
        audience: 'openscp-admin-api',
        algorithms: ['RS256'],
      });
      const roles = payload.resource_access?.['openscp-admin-api']?.roles ?? [];
      if (!roles.includes('catalog-admin') || !roles.includes('catalog-checker')) {
        response.writeHead(403).end();
        return;
      }
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 65536) throw new Error('Gateway request exceeded the fixture limit');
      }
      const { connection, credential, version, maxDurationMs } = JSON.parse(body);
      if (version !== 1 || maxDurationMs !== 7000) throw new Error('Unexpected gateway policy');
      const target = connection.target;
      let result;
      if (target.fingerprint && target.fingerprint !== fingerprints.accepted) {
        result = { ok: false, code: 'ssh_fingerprint_mismatch' };
      } else if (target.protocol === 'webdav') {
        result = { ok: false, code: 'tls_validation_failed' };
      } else if (credential.password !== replacementSecret) {
        result = { ok: false, code: 'authentication_failed' };
      } else {
        handles.add(connection.id);
        result = { ok: true };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    handles,
    token,
    ownerSecret,
    replacementSecret,
    fingerprints,
    url: 'https://127.0.0.1:' + server.address().port + '/catalog-check',
  };
}

async function request(page, method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const bootstrap = await fetch('/auth/me', { headers: { 'X-OpenSCP': '1' } });
      if (!bootstrap.ok) return { status: bootstrap.status };
      const { sessionVersion } = await bootstrap.json();
      const response = await fetch(path, {
        method,
        headers: {
          'X-OpenSCP': '1',
          'X-OpenSCP-Session-Version': sessionVersion,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, text: await response.text() };
    },
    { method, path: catalog + path, body },
  );
}

export async function verifyCatalog({ alice, bob, database, gateway, grant }) {
  const username = 'fixture-' + randomUUID();
  const firstSecret = { kind: 'password', username, password: gateway.ownerSecret };
  const publicCall = async (method, path, status, body, page = alice) => {
    const result = await request(page, method, path, body);
    assert.equal(result.status, status, method + ' ' + path);
    assert(
      ![username, gateway.ownerSecret, gateway.replacementSecret, gateway.token].some((value) =>
        result.text.includes(value),
      ),
      'Sensitive data in catalog response',
    );
    const data = result.text ? JSON.parse(result.text) : undefined;
    if (status === 201 && path === '/folders') await grant('folder', data.id);
    if (status === 201 && (path === '/connections' || path.endsWith('/copy')))
      await grant('connection', data.id);
    return data;
  };
  await alice.getByRole('button', { name: 'Новая папка', exact: true }).click();
  await alice.getByLabel('Название папки').fill('Stage 6 UI folder');
  const [createdFolder] = await Promise.all([
    alice.waitForResponse(
      (response) => response.url().endsWith(catalog + '/folders') && response.status() === 201,
    ),
    alice.getByRole('button', { name: 'Создать папку', exact: true }).click(),
  ]);
  await grant('folder', (await createdFolder.json()).id);
  await alice.reload();
  await alice.getByRole('button', { name: 'Каталог', exact: true }).click();
  await expect(alice.getByText('Stage 6 UI folder', { exact: true })).toBeVisible();
  const overview = await publicCall('GET', '', 200);
  const uiFolder = overview.folders.find((item) => item.name === 'Stage 6 UI folder');
  assert(uiFolder);

  const folder = await publicCall('POST', '/folders', 201, { name: 'Stage 6 folder' });
  assert.equal(folder.parentId, null);
  await publicCall('POST', '/folders', 400, { name: 'Nested', parentId: folder.id });
  await publicCall('PATCH', '/folders/' + folder.id, 400, {
    name: folder.name,
    parentId: folder.id,
  });

  const credential = await publicCall('POST', '/credentials', 201, {
    name: 'Shared fixture',
    secret: firstSecret,
  });
  assert.deepEqual(Object.keys(credential).sort(), ['id', 'kind', 'name', 'version']);
  const target = {
    protocol: 'sftp',
    host: 'sftp.example.test',
    port: 22,
    fingerprint: gateway.fingerprints.accepted,
  };
  const data = { enabled: true, credentialId: credential.id, target };
  const root = await publicCall('POST', '/connections', 201, {
    ...data,
    name: 'Stage 6 root SFTP',
    folderId: null,
  });
  const child = await publicCall('POST', '/connections', 201, {
    ...data,
    name: 'Stage 6 folder SFTP',
    folderId: folder.id,
  });
  const rootPath = '/connections/' + root.id;
  const childPath = '/connections/' + child.id;
  await publicCall('DELETE', '/folders/' + folder.id, 409);
  await publicCall('POST', '/connections', 400, {
    ...data,
    name: 'FTP rejected',
    folderId: null,
    target: { ...target, protocol: 'ftp' },
  });
  assert.equal(
    (await publicCall('PATCH', rootPath, 200, { folderId: folder.id })).folderId,
    folder.id,
  );
  assert.equal((await publicCall('PATCH', rootPath, 200, { folderId: null })).folderId, null);
  assert.equal((await publicCall('GET', rootPath, 200)).folderId, null);
  assert.equal((await publicCall('GET', childPath, 200)).folderId, folder.id);
  assert.equal((await publicCall('POST', rootPath + '/check', 200)).code, 'authentication_failed');
  const copied = await publicCall('POST', rootPath + '/copy', 201, {
    name: 'Stage 6 copy',
    credentialId: credential.id,
    folderId: null,
  });
  assert.equal(copied.enabled, false);
  await publicCall('POST', '/connections/' + copied.id + '/check', 409);
  const updated = await publicCall('PATCH', '/credentials/' + credential.id.toUpperCase(), 200, {
    secret: { ...firstSecret, password: gateway.replacementSecret },
  });
  assert.equal(updated.version, 2);
  assert.deepEqual((await publicCall('GET', '/credentials', 200)).items, [updated]);
  assert.equal((await publicCall('POST', rootPath + '/check', 200)).ok, true);
  assert.equal((await publicCall('POST', childPath + '/check', 200)).ok, true);
  assert(gateway.handles.has(root.id) && gateway.handles.has(child.id));
  gateway.handles.clear();
  await database.query('UPDATE openscp_admin.credentials SET key_id = $1 WHERE id = $2', [
    'missing-fixture-key',
    credential.id,
  ]);
  assert.equal((await publicCall('POST', rootPath + '/check', 503)).error, 'secret_unavailable');
  assert.equal(gateway.handles.size, 0);
  await database.query('UPDATE openscp_admin.credentials SET key_id = $1 WHERE id = $2', [
    'fixture',
    credential.id,
  ]);
  const change = { target: { ...target, fingerprint: gateway.fingerprints.changed } };
  await publicCall('PATCH', rootPath, 409, change);
  await publicCall('PATCH', rootPath, 200, { ...change, confirmFingerprintChange: true });
  assert.equal(
    (await publicCall('POST', rootPath + '/check', 200)).code,
    'ssh_fingerprint_mismatch',
  );
  const webDav = await publicCall('POST', '/connections', 201, {
    ...data,
    name: 'Stage 6 WebDAV',
    folderId: null,
    target: { protocol: 'webdav', url: 'https://dav.example.test/files/' },
  });
  assert.equal(
    (await publicCall('POST', '/connections/' + webDav.id + '/check', 200)).code,
    'tls_validation_failed',
  );
  const davPath = '/connections/' + webDav.id;
  await publicCall('PATCH', davPath, 409, { target });
  assert.equal(
    (await publicCall('PATCH', davPath, 200, { target, confirmFingerprintChange: true })).target
      .protocol,
    'sftp',
  );
  const scp = await publicCall('POST', '/connections', 201, {
    ...data,
    name: 'Stage 6 SCP',
    folderId: null,
    target: { ...target, protocol: 'scp' },
  });
  assert.equal(scp.target.protocol, 'scp');
  await publicCall('POST', '/connections', 409, {
    ...data,
    name: 'Wrong S3 credential',
    folderId: null,
    target: { protocol: 's3', region: 'us-east-1', bucket: 'stage-six-fixture' },
  });
  const s3Credential = await publicCall('POST', '/credentials', 201, {
    name: 'S3 fixture',
    secret: { kind: 's3', accessKeyId: 'CATALOG-FIXTURE', secretAccessKey: gateway.ownerSecret },
  });
  const s3 = await publicCall('POST', '/connections', 201, {
    ...data,
    credentialId: s3Credential.id,
    name: 'Stage 6 S3',
    folderId: null,
    target: { protocol: 's3', region: 'us-east-1', bucket: 'stage-six-fixture' },
  });
  assert.equal(s3.target.protocol, 's3');
  await publicCall('GET', rootPath, 403, undefined, bob);
  await publicCall('POST', rootPath + '/check', 403, undefined, bob);
  await publicCall('DELETE', '/credentials/' + credential.id, 409);
  const { rows } = await database.query(
    'SELECT row_to_json(credentials)::text AS contents FROM openscp_admin.credentials',
  );
  assert.equal(rows.length, 2);
  assert(
    rows.every(
      ({ contents }) =>
        ![username, gateway.ownerSecret, gateway.replacementSecret].some((value) =>
          contents.includes(value),
        ),
    ),
    'Credential table contains plaintext',
  );
  await alice.reload();
  await alice.getByRole('button', { name: 'Каталог', exact: true }).click();
  await expect(alice.getByText('Stage 6 root SFTP', { exact: true })).toBeVisible();
  await expect(
    alice.getByLabel('Папки').getByRole('cell', { name: 'Stage 6 folder', exact: true }),
  ).toBeVisible();
  await expect(
    alice.getByLabel('Подключения').getByRole('cell', { name: 'Stage 6 folder', exact: true }),
  ).toBeVisible();
  const connections = [root.id, child.id, copied.id, scp.id, webDav.id, s3.id];
  await database.query(
    'DELETE FROM openscp_admin.assignments WHERE connection_id = ANY($1) OR folder_id = ANY($2)',
    [connections, [folder.id, uiFolder.id]],
  );
  await database.query('DELETE FROM openscp_admin.connections WHERE id = ANY($1)', [connections]);
  await database.query('DELETE FROM openscp_admin.folders WHERE id = ANY($1)', [
    [folder.id, uiFolder.id],
  ]);
  await publicCall('DELETE', '/credentials/' + credential.id, 204);
  await publicCall('DELETE', '/credentials/' + s3Credential.id, 204);
  console.log(
    'PASS: corporate catalog, shared credentials, data protection and mocked gateway checks',
  );
}
