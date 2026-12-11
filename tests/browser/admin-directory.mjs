import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { URL, URLSearchParams } from 'node:url';
import { expect } from '@playwright/test';

const { fetch, AbortSignal } = globalThis;
const directoryPath = '/api/v1/admin/directory';

function setting(name) {
  const value = process.env[name];
  assert(value, 'Set ' + name);
  return value;
}

async function directoryRequest(page, path) {
  return page.evaluate(async (path) => {
    const bootstrap = await fetch('auth/me', { headers: { 'X-OpenSCP': '1' } });
    if (!bootstrap.ok) return { status: bootstrap.status };
    const { sessionVersion } = await bootstrap.json();
    const response = await fetch(path.slice(1), {
      headers: { 'X-OpenSCP': '1', 'X-OpenSCP-Session-Version': sessionVersion },
    });
    return { status: response.status, body: await response.json() };
  }, directoryPath + path);
}

async function issuerToken(issuer, fields) {
  const response = await fetch(issuer + '/protocol/openid-connect/token', {
    method: 'POST',
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(response.status, 200, 'Test actor token request failed');
  const { access_token: token } = await response.json();
  assert(typeof token === 'string');
  return token;
}

export async function verifyDirectory({ carol, alice, issuer, database, folder }) {
  const issuerUrl = new URL(issuer);
  assert.equal(
    issuer,
    'https://localhost:' +
      (process.env.OPENSCP_TEST_KEYCLOAK_PORT ?? '8788') +
      '/realms/openscp-test',
    'Requires an isolated test realm',
  );
  const master = await issuerToken(issuerUrl.origin + '/realms/master', {
    grant_type: 'password',
    client_id: 'admin-cli',
    username: process.env.KC_BOOTSTRAP_ADMIN_USERNAME ?? 'admin',
    password: setting('KC_BOOTSTRAP_ADMIN_PASSWORD'),
  });
  const reader = await issuerToken(issuer, {
    grant_type: 'client_credentials',
    client_id: 'openscp-directory-service',
    client_secret: setting('OPENSCP_TEST_DIRECTORY_CLIENT_SECRET'),
  });
  const realmApi = issuerUrl.origin + '/admin/realms/openscp-test';
  const edit = async (token, method, path, body) =>
    fetch(realmApi + path, {
      method,
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const read = async (path) => {
    const result = await directoryRequest(carol, path);
    assert.equal(result.status, 200, path);
    assert.equal(typeof result.body.refreshedAt, 'string', path);
    return result.body;
  };
  const id = (record) => encodeURIComponent(record.externalId);

  assert.equal((await directoryRequest(alice, '/users')).status, 403);
  const own = (await read('/subject')).item;
  assert.equal(own.username, 'carol');
  assert.equal(own.issuer, issuer);
  const aliceRecord = (await read('/users?search=alice')).items.find(
    (record) => record.username === 'alice',
  );
  assert(aliceRecord?.enabled);
  assert.equal((await read('/users/' + id(aliceRecord))).item.externalId, aliceRecord.externalId);
  const parents = (await read('/groups?search=operators')).items;
  const operators = parents.find((group) => group.path === '/operators');
  assert(operators);
  const nested = (await read('/groups/' + id(operators) + '/children')).items;
  const assignedGroup = nested.find((group) => group.name === 'reviewers');
  assert(assignedGroup);
  assert(
    (await read('/groups/' + id(operators) + '/members')).items.some((u) => u.username === 'alice'),
  );
  assert(
    (await read('/users/' + id(own) + '/groups')).items.some(
      (g) => g.externalId === assignedGroup.externalId,
    ),
  );
  const first = await read('/groups?search=reviewers&limit=1');
  const second = await read('/groups?search=reviewers&limit=1&offset=1');
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.notEqual(first.items[0]?.externalId, second.items[0]?.externalId);

  assert.equal(
    (await edit(reader, 'PUT', '/groups/' + id(operators), { name: operators.name })).status,
    403,
    'The service account must be read only',
  );

  const seeded = await database.query(
    `INSERT INTO openscp_admin.assignments (subject_type, issuer, external_id, folder_id, permissions)
     SELECT 'group', $1, $2, id, ARRAY['read'] FROM openscp_admin.folders WHERE name = $3
     RETURNING id`,
    [issuer, assignedGroup.externalId, folder],
  );
  const assignmentId = seeded.rows[0]?.id;
  assert.equal(typeof assignmentId, 'string');
  const assignedId = async () => {
    const result = await database.query(
      'SELECT external_id FROM openscp_admin.assignments WHERE id = $1 AND issuer = $2',
      [assignmentId, issuer],
    );
    return result.rows[0]?.external_id;
  };
  const target = '/groups/' + id(assignedGroup);
  assert.equal((await edit(master, 'PUT', target, { name: 'reviewers-renamed' })).status, 204);
  const renamed = (await read(target)).item;
  assert.equal(renamed.name, 'reviewers-renamed');
  assert.equal(renamed.externalId, await assignedId());
  assert.equal((await edit(master, 'DELETE', target)).status, 204);
  assert.equal((await directoryRequest(carol, target)).status, 404);
  const recreated = await edit(master, 'POST', '/groups/' + id(operators) + '/children', {
    name: 'reviewers',
  });
  assert.equal(recreated.status, 201);
  const replacement = (await read('/groups/' + id(operators) + '/children')).items.find(
    (group) => group.name === 'reviewers',
  );
  assert(replacement?.externalId);
  assert.notEqual(replacement.externalId, await assignedId());
  assert.equal(await assignedId(), assignedGroup.externalId);

  assert.equal(
    (await edit(master, 'PUT', '/users/' + id(aliceRecord), { enabled: false })).status,
    204,
  );
  assert.equal((await read('/users/' + id(aliceRecord))).item.enabled, false);
  assert.equal(
    (await edit(master, 'PUT', '/users/' + id(aliceRecord), { enabled: true })).status,
    204,
  );
  assert.equal((await read('/users/' + id(aliceRecord))).item.enabled, true);
  await database.query('DELETE FROM openscp_admin.assignments WHERE id = $1 AND issuer = $2', [
    assignmentId,
    issuer,
  ]);
  assert.equal((await read('/users?search=openscp-absent-fixture')).items.length, 0);

  await carol.getByRole('button', { name: 'Пользователи и группы', exact: true }).click();
  const row = carol.getByRole('button', { name: 'Carol Directory', exact: true });
  await expect(row).toBeVisible();
  const search = carol.getByRole('searchbox', { name: 'Поиск пользователей' });
  await search.fill('carol');
  await carol.getByRole('button', { name: 'Найти', exact: true }).click();
  await expect(row).toBeVisible();
  const usersPath = new URL(directoryPath.slice(1) + '/users', carol.url()).pathname;
  const userList = (url) => url.pathname === usersPath;
  await carol.route(userList, (route) =>
    route.fulfill({ status: 503, json: { error: 'directory_unavailable' } }),
  );
  const refresh = carol.getByRole('button', { name: 'Обновить', exact: true });
  await refresh.click();
  const stale = carol.getByText('Показаны устаревшие данные.', { exact: false });
  await expect(stale).toBeVisible();
  await expect(row).toBeVisible();
  await carol.unroute(userList);
  await refresh.click();
  await expect(stale).toHaveCount(0);
  console.log(
    'PASS: directory roles, pagination, memberships, stable IDs, update, and stale UI recovery',
  );
  return async (groupId) => {
    const path = '/users/' + id(aliceRecord) + '/groups/' + encodeURIComponent(groupId);
    assert.equal((await edit(master, 'DELETE', path)).status, 204);
  };
}
