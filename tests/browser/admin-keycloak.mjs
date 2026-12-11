import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request as upstreamRequest } from 'node:http';
import { createServer as createProxy } from 'node:https';
import { createServer as createPortProbe } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';
import * as oidc from 'openid-client';
import pg from 'pg';
import { verifyAccessAdministration } from './admin-access.mjs';
import { startCatalogGateway, verifyCatalog } from './admin-catalog.mjs';
import { verifyDirectory } from './admin-directory.mjs';
import { verifyEnterpriseWeb } from './enterprise-web.mjs';

const { fetch, AbortSignal } = globalThis;
const origin = 'https://127.0.0.1:8792';
const uiPathBase = '/admin-ui';
const publicUiUrl = origin + uiPathBase;
const issuer =
  'https://localhost:' +
  (process.env.OPENSCP_TEST_KEYCLOAK_PORT ?? '8788') +
  '/realms/openscp-test';
const clientId = 'openscp-admin-ui';
const folder = 'Stage 4 fixture folder';
const catalog = '/api/v1/admin/catalog';
const aliceId = 'ef0458b7-f6bd-4faa-b5a3-2b9eea34f87c';
const assignments = '/api/v1/admin/assignments';

function required(name) {
  const value = process.env[name];
  assert(value, 'Set ' + name);
  return value;
}

async function waitFor(url, description) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (result.ok) return;
    } catch (error) {
      if (error?.cause?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') throw error;
    }
    await setTimeout(500);
  }
  throw new Error(description + ' did not become ready');
}

async function port() {
  const probe = createPortProbe();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const number = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return number;
}

const children = [];
function start(file, env) {
  const child = spawn(process.execPath, [file], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const errors = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => errors.push(text));
  child.once('error', (error) => errors.push(error.message));
  children.push({ child, errors });
}

const clickSignIn = (page) => page.getByRole('link', { name: /Войти|Sign in/u }).click();
async function submitKeycloak(page, username, password) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

async function proxyStatus(page, path) {
  return page.evaluate(async (path) => {
    const bootstrap = await fetch('auth/me', { headers: { 'X-OpenSCP': '1' } });
    if (!bootstrap.ok) return bootstrap.status;
    const { sessionVersion } = await bootstrap.json();
    const response = await fetch(path.slice(1), {
      headers: { 'X-OpenSCP': '1', 'X-OpenSCP-Session-Version': sessionVersion },
    });
    return response.status;
  }, path);
}

await waitFor(issuer + '/.well-known/openid-configuration', 'Keycloak');
const directorySecret = process.env.OPENSCP_TEST_DIRECTORY_CLIENT_SECRET;
const enterprise = process.env.OPENSCP_TEST_ENTERPRISE === '1';
const serviceToken = randomBytes(32).toString('base64url');
const checkToken = randomBytes(32).toString('base64url');
const migration = required('OPENSCP_ADMIN_TEST_MIGRATION_DATABASE_URL');
const tlsDirectory = required('OPENSCP_TEST_TLS_DIRECTORY');
const alicePassword = required('OPENSCP_TEST_USER_A_PASSWORD');
const bobPassword = required('OPENSCP_TEST_USER_B_PASSWORD');
const secret =
  process.env.OPENSCP_TEST_ADMIN_CLIENT_SECRET ?? required('OPENSCP_TEST_WEB_CLIENT_SECRET');

const migrationRun = await promisify(execFile)(
  process.execPath,
  ['out/admin-api/index.mjs', 'migrate'],
  {
    env: { ...process.env, OPENSCP_ADMIN_MIGRATION_DATABASE_URL: migration },
    windowsHide: true,
  },
);
assert.match(migrationRun.stdout, /схема PostgreSQL актуальна/u);
const owner = new pg.Pool({ connectionString: migration });
const runtime = new URL(migration);
runtime.username = 'openscp_smoke_runtime';
runtime.password = randomBytes(24).toString('hex');
let proxy;
let gateway;
let browser;
try {
  // Роль создаётся только в отдельной временной базе. Пароль генерирует этот процесс.
  await owner.query("CREATE ROLE openscp_smoke_runtime LOGIN PASSWORD '" + runtime.password + "'");
  await owner.query('GRANT USAGE ON SCHEMA openscp_admin TO openscp_smoke_runtime');
  await owner.query('GRANT SELECT ON ALL TABLES IN SCHEMA openscp_admin TO openscp_smoke_runtime');
  const seeded = await owner.query(
    'INSERT INTO openscp_admin.folders (name) VALUES ($1) RETURNING id',
    [folder],
  );
  const grant = async (
    target,
    id,
    { subjectType = 'user', externalId = aliceId, permissions = ['read', 'edit', 'delete'] } = {},
  ) => {
    const folderId = target === 'folder' ? id : null;
    const connectionId = target === 'connection' ? id : null;
    await owner.query(
      `INSERT INTO openscp_admin.assignments (issuer, subject_type, external_id, folder_id, connection_id, permissions)
      VALUES ($1, $2, $3, $4, $5, $6)`,
      [issuer, subjectType, externalId, folderId, connectionId, permissions],
    );
  };
  await grant('folder', seeded.rows[0].id);

  const [key, cert] = await Promise.all([
    readFile(join(tlsDirectory, 'keycloak-key.pem')),
    readFile(join(tlsDirectory, 'keycloak-cert.pem')),
  ]);
  await owner.query(
    'GRANT INSERT, UPDATE, DELETE ON openscp_admin.folders, openscp_admin.connections, openscp_admin.credentials, openscp_admin.assignments, openscp_admin.enterprise_sessions TO openscp_smoke_runtime',
  );
  await owner.query(
    'GRANT INSERT ON openscp_admin.access_audit_events, openscp_admin.file_audit_policies, openscp_admin.file_audit_events TO openscp_smoke_runtime',
  );
  await owner.query('GRANT DELETE ON openscp_admin.file_audit_events TO openscp_smoke_runtime');
  await owner.query('GRANT UPDATE ON openscp_admin.file_audit_retention TO openscp_smoke_runtime');
  await owner.query(
    'GRANT UPDATE (revision) ON openscp_admin.configuration TO openscp_smoke_runtime',
  );
  gateway = await startCatalogGateway({ key, cert, issuer });

  const apiPort = await port();
  const apiPathBase = '/admin';
  const apiUrl = 'http://127.0.0.1:' + apiPort + apiPathBase;
  const uiPort = await port();
  const apiMetricsPort = await port();
  const uiMetricsPort = await port();
  const apiMetrics = 'http://127.0.0.1:' + apiMetricsPort + '/metrics';
  const uiMetrics = 'http://127.0.0.1:' + uiMetricsPort + '/metrics';
  const uiUrl = 'http://127.0.0.1:' + uiPort + uiPathBase;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    OPENSCP_ADMIN_ISSUER: issuer,
    OPENSCP_ADMIN_UI_CLIENT_ID: clientId,
  };
  start('out/admin-api/index.mjs', {
    ...env,
    OPENSCP_ADMIN_API_LISTEN_PORT: String(apiPort),
    OPENSCP_ADMIN_METRICS_PORT: String(apiMetricsPort),
    OPENSCP_ADMIN_DATABASE_URL: runtime.href,
    OPENSCP_ADMIN_SECRET_KEY_ID: 'fixture',
    OPENSCP_ADMIN_SECRET_KEYS: JSON.stringify({ fixture: randomBytes(32).toString('base64url') }),
    OPENSCP_ADMIN_CHECK_URL: gateway.url,
    OPENSCP_ADMIN_CHECK_SERVICE_TOKEN: gateway.token,
    ...(enterprise
      ? {
          OPENSCP_ADMIN_WEB_CLIENT_IDS: 'openscp-web-public',
          OPENSCP_ADMIN_SERVICE_TOKEN: serviceToken,
        }
      : {}),
    ...(directorySecret
      ? {
          OPENSCP_ADMIN_DIRECTORY_CLIENT_ID: 'openscp-directory-service',
          OPENSCP_ADMIN_DIRECTORY_CLIENT_SECRET: directorySecret,
        }
      : {}),
  });
  await waitFor(apiUrl + '/health/ready', 'Admin API');
  assert.equal((await fetch(apiUrl + catalog)).status, 401);

  start('out/admin-ui-server/index.mjs', {
    ...env,
    OPENSCP_ADMIN_UI_LISTEN_PORT: String(uiPort),
    OPENSCP_ADMIN_METRICS_PORT: String(uiMetricsPort),
    OPENSCP_ADMIN_UI_PUBLIC_URL: origin,
    OPENSCP_ADMIN_UI_CLIENT_SECRET: secret,
    OPENSCP_ADMIN_API_URL: apiUrl,
  });
  await waitFor(uiUrl + '/health/ready', 'Admin UI');
  await Promise.all([
    waitFor(apiMetrics, 'Admin API metrics'),
    waitFor(uiMetrics, 'Admin UI metrics'),
  ]);
  const scrape = async (endpoint) => {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), /^text\/plain; version=0\.0\.4/u);
    return response.text();
  };
  const [apiSamples, uiSamples] = await Promise.all([scrape(apiMetrics), scrape(uiMetrics)]);
  assert(apiSamples.includes('openscp_admin_ready{component="api"} 1'));
  assert(apiSamples.includes('openscp_admin_db_pool_connections{component="api",state="total"}'));
  assert(apiSamples.includes('route="catalog",method="GET",status_class="4xx"'));
  assert(uiSamples.includes('openscp_admin_ready{component="ui"} 1'));
  assert(uiSamples.includes('process_resident_memory_bytes{component="ui"}'));
  assert.equal((await fetch(uiUrl + '/metrics')).status, 403);
  assert.equal((await fetch(apiUrl + '/metrics')).status, 404);
  proxy = createProxy({ key, cert }, (request, response) => {
    const upstream = upstreamRequest(
      {
        host: '127.0.0.1',
        port: uiPort,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (result) => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      },
    );
    upstream.once('error', () => response.destroy());
    request.pipe(upstream);
  });
  proxy.listen(8792, '127.0.0.1');
  await once(proxy, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = () => browser.newContext({ ignoreHTTPSErrors: true });
  const alice = await (await context()).newPage();
  const bob = await (await context()).newPage();
  await alice.goto(publicUiUrl);
  await clickSignIn(alice);
  await submitKeycloak(alice, 'alice', alicePassword);
  await expect(alice.getByRole('button', { name: 'Каталог и доступ', exact: true })).toBeVisible();
  await expect(alice.getByText(folder, { exact: true })).toBeVisible();
  assert.equal(await proxyStatus(alice, catalog), 200);
  assert.equal(await proxyStatus(alice, assignments), 403);
  await bob.goto(publicUiUrl);
  await clickSignIn(bob);
  await submitKeycloak(bob, 'bob', bobPassword);
  await bob.waitForURL(publicUiUrl + '/');
  await expect.poll(() => proxyStatus(bob, catalog)).toBe(403);
  await expect(bob.getByText(folder, { exact: true })).toHaveCount(0);

  console.log('PASS: Admin UI catalog access and rejection without an administrative role');

  // Получаем отдельный действительный токен через штатный Code + PKCE для проверки Swagger.
  const cli = await context();
  const login = await cli.newPage();
  const config = await oidc.discovery(
    new URL(issuer),
    clientId,
    undefined,
    oidc.ClientSecretBasic(secret),
  );
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const isCallback = (url) =>
    url.origin === origin && url.pathname === uiPathBase + '/auth/callback';
  await login.route(isCallback, (route) =>
    route.fulfill({ status: 200, body: 'Callback received' }),
  );
  const authorization = oidc.buildAuthorizationUrl(config, {
    redirect_uri: publicUiUrl + '/auth/callback',
    scope: 'openid',
    state,
    code_challenge_method: 'S256',
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
  });
  await login.goto(authorization.href);
  const [callback] = await Promise.all([
    login.waitForRequest((request) => isCallback(new URL(request.url())), { timeout: 15000 }),
    submitKeycloak(login, 'alice', alicePassword),
  ]);
  const result = await oidc.authorizationCodeGrant(config, new URL(callback.url()), {
    pkceCodeVerifier: verifier,
    expectedState: state,
  });
  const swagger = await browser.newPage();
  await swagger.goto(apiUrl + '/docs/');
  await swagger.getByRole('button', { name: 'Authorize', exact: true }).first().click();
  const dialog = swagger.locator('.dialog-ux');
  const adminAuthorization = dialog
    .locator('form')
    .filter({ hasText: 'adminBearer (http, Bearer' });
  await adminAuthorization.locator('input').fill(result.access_token);
  await adminAuthorization.getByRole('button', { name: 'Apply credentials', exact: true }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  const operation = swagger.locator('.opblock').filter({
    has: swagger.locator('[data-path="' + catalog + '"]'),
  });
  await operation.locator('.opblock-summary-control').click();
  await operation.getByRole('button', { name: 'Try it out' }).click();
  const [queried] = await Promise.all([
    swagger.waitForResponse(apiUrl + catalog),
    operation.getByRole('button', { name: 'Execute' }).click(),
  ]);
  assert.equal(queried.status(), 200);
  assert(
    (await queried.request().headerValue('authorization')) === 'Bearer ' + result.access_token,
    'Swagger did not send the expected bearer',
  );
  assert.equal((await queried.json()).folders[0]?.name, folder);

  let accessAdministrator;
  let revokeMembership;
  if (directorySecret) {
    const carol = await (await context()).newPage();
    await carol.goto(publicUiUrl);
    await clickSignIn(carol);
    await submitKeycloak(carol, 'carol', required('OPENSCP_TEST_DIRECTORY_USER_PASSWORD'));
    await expect(
      carol.getByRole('button', { name: 'Каталог и доступ', exact: true }),
    ).toBeVisible();
    revokeMembership = await verifyDirectory({ carol, alice, issuer, database: owner, folder });
    await verifyAccessAdministration({ carol, folder, folderId: seeded.rows[0].id });
    accessAdministrator = carol;
    console.log('PASS: assignments and effective permissions in Admin UI');
  }

  await verifyCatalog({ alice, bob, database: owner, gateway, grant });
  if (enterprise) {
    let tokens = result;
    const getAdminAccessToken = async () => {
      if ((tokens.expiresIn() ?? 0) <= 10) {
        assert(tokens.refresh_token, 'Keycloak did not issue an Admin test refresh token');
        tokens = await oidc.refreshTokenGrant(config, tokens.refresh_token);
      }
      return tokens.access_token;
    };
    await verifyEnterpriseWeb({
      browser,
      tls: { key, cert },
      issuer,
      apiPort,
      apiPathBase,
      grant,
      getAdminAccessToken,
      accessAdministrator,
      revokeMembership,
      serviceToken,
      checkToken,
      loginWeb: async (page, username, origin) => {
        await page.goto(origin);
        await clickSignIn(page);
        await submitKeycloak(page, username, username === 'alice' ? alicePassword : bobPassword);
        await page.waitForURL(origin + '/');
      },
    });
    console.log(
      'PASS: Web Server integrates with Admin API, Keycloak and a real pinned SFTP server',
    );
    console.log(
      'PASS: enterprise Web shows two connection roots, local-only export, and rejects disabled profiles',
    );
  }

  await owner.query(
    'REVOKE SELECT ON ALL TABLES IN SCHEMA openscp_admin FROM openscp_smoke_runtime',
  );
  await expect
    .poll(async () => (await fetch(apiUrl + '/health/ready')).status, { timeout: 5000 })
    .toBe(503);
  assert.equal((await fetch(uiUrl + '/health/ready')).status, 503);
  assert.equal((await fetch(apiUrl + '/health/live')).status, 200);
  assert.equal((await fetch(uiUrl + '/health/live')).status, 200);
  assert((await scrape(apiMetrics)).includes('openscp_admin_ready{component="api"} 0'));
  assert((await scrape(uiMetrics)).includes('openscp_admin_ready{component="ui"} 0'));
  console.log(
    'PASS: isolated Prometheus listeners, Admin readiness failure and independent liveness',
  );
  console.log('PASS: PostgreSQL migrations, Admin UI roles, Swagger Bearer, API readiness');
} catch (error) {
  for (const { errors } of children) if (errors.length) console.error(errors.join(''));
  throw error;
} finally {
  await browser?.close();
  if (gateway?.server.listening) {
    gateway.server.closeAllConnections();
    await new Promise((resolve) => gateway.server.close(resolve));
  }
  if (proxy?.listening) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  await Promise.all(
    children.map(async ({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }),
  );
  await owner.end();
}
