/* global indexedDB, TextDecoder */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request as upstreamRequest } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { importProfile, selectFolder, temporaryFolder } from './workspace.mjs';

const origin = 'https://127.0.0.1:8790';
const webUrl = origin + '/web';
const issuer =
  'https://localhost:' +
  (process.env.OPENSCP_TEST_KEYCLOAK_PORT ?? '8788') +
  '/realms/openscp-test';
const { fetch, AbortSignal } = globalThis;
const signInName = /^(Sign in|Войти)$/u;
const signOutName = /^(Sign out|Выйти)$/u;
const unique = randomUUID();
const profileName = 'Alice ' + unique;
const folderName = 'folder-' + unique;

function requireEnv(name) {
  const value = process.env[name];
  assert(value, 'Set ' + name);
  return value;
}

async function waitForIssuer() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await fetch(issuer + '/.well-known/openid-configuration', {
        signal: AbortSignal.timeout(1000),
      });
      if (result.ok) return;
    } catch (error) {
      if (error?.cause?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') throw error;
    }
    await setTimeout(500);
  }
  throw new Error('Keycloak did not become ready');
}

function openBackend() {
  // Просим тестовый сервер выбрать свободный порт, сохраняя штатную точку входа Web.
  const preload = `
import { Server } from 'node:http';
const original = Server.prototype.listen;
Server.prototype.listen = function(port, ...args) {
  if (port !== 8080) return original.call(this, port, ...args);
  this.once('listening', () => process.stdout.write('OPEN_SCP_PORT=' + this.address().port + '\\n'));
  return original.call(this, 0, ...args);
};
`;
  const env = {
    ...process.env,
    OPENSCP_AUTH_PROVIDER: 'keycloak',
    OPENSCP_AUTH_ISSUER: issuer,
    OPENSCP_AUTH_CLIENT_ID: 'openscp-web-public',
    OPENSCP_PUBLIC_URL: webUrl,
    OPENSCP_WEB_HOST: '127.0.0.1',
    OPENSCP_WEB_STORAGE_SECRET: randomBytes(32).toString('base64url'),
  };
  delete env.OPENSCP_AUTH_CLIENT_SECRET;
  delete env.OPENSCP_ADMIN_URL;
  delete env.OPENSCP_WEB_PATH_BASE;
  const child = spawn(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'out/web-server/index.mjs'],
    { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stderr.setEncoding('utf8');
  let diagnostic = '';
  child.stderr.on('data', (text) => (diagnostic += text));
  const port = new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    let text = '';
    child.stdout.on('data', (data) => {
      text += data;
      const match = /OPEN_SCP_PORT=(\d+)\n/u.exec(text);
      if (match) resolve(Number(match[1]));
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Web exited (${code}): ${diagnostic}`)));
  });
  return { child, port };
}

function proxyFor(tls, port) {
  return createServer(tls, (request, response) => {
    const upstream = upstreamRequest(
      {
        host: '127.0.0.1',
        port,
        path: request.url,
        method: request.method,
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
}

async function logIn(page, username, password) {
  await page.goto(webUrl);
  await page.getByRole('link', { name: signInName }).click();
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await expect(page.getByRole('button', { name: signOutName })).toBeVisible();
  await expect(page).toHaveURL(webUrl + '/');
}

async function logOut(page) {
  await page.getByRole('button', { name: signOutName }).click();
  await page.waitForURL((url) => url.href.startsWith(issuer + '/protocol/openid-connect/logout'));
  await page
    .locator('form')
    .first()
    .locator('input[type="submit"],button[type="submit"]')
    .first()
    .click();
  await expect(page.getByRole('link', { name: signInName })).toBeVisible();
  await expect(page).toHaveURL(webUrl + '/');
}

const profile = (page) =>
  page.getByTestId('right-panel').getByRole('button', { name: profileName, exact: true });

await waitForIssuer();
const directory = requireEnv('OPENSCP_TEST_TLS_DIRECTORY');
const [cert, key] = await Promise.all([
  readFile(join(directory, 'keycloak-cert.pem')),
  readFile(join(directory, 'keycloak-key.pem')),
]);
const alicePassword = requireEnv('OPENSCP_TEST_USER_A_PASSWORD');
const bobPassword = requireEnv('OPENSCP_TEST_USER_B_PASSWORD');
const { child, port } = openBackend();
let proxy;
let browser;
try {
  proxy = proxyFor({ cert, key }, await port);
  proxy.listen(8790, '127.0.0.1');
  await once(proxy, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const shared = await browser.newContext({ locale: 'en-US', ignoreHTTPSErrors: true });
  const separate = await browser.newContext({ locale: 'en-US', ignoreHTTPSErrors: true });
  const alice = await shared.newPage();
  const bob = await separate.newPage();
  await logIn(alice, 'alice', alicePassword);

  const localChanges = [];
  const capture = (request) => {
    if (
      new URL(request.url()).origin === origin &&
      ['fetch', 'xhr'].includes(request.resourceType())
    ) {
      localChanges.push(new URL(request.url()).pathname);
    }
  };
  alice.on('request', capture);
  await importProfile(alice, 'JSON', {
    name: profileName,
    host: 'sftp.example.test',
    username: 'alice',
    port: 22,
    initialDirectory: '/',
    timeout: 20000,
    keepalive: 10000,
  });
  const folder = await temporaryFolder(alice, folderName);
  await selectFolder(alice.getByTestId('left-panel'), folder, folderName);
  alice.off('request', capture);
  assert.deepEqual(localChanges, [], 'Local saves issued network requests');

  const tab = await shared.newPage();
  await tab.goto(webUrl);
  await expect(profile(tab)).toBeVisible();
  await expect(tab.getByTestId('left-panel').getByText(folderName, { exact: true })).toHaveCount(0);
  await logIn(bob, 'bob', bobPassword);
  await expect(profile(bob)).toHaveCount(0);
  await logOut(alice);
  await expect(tab.getByRole('link', { name: signInName })).toBeVisible();
  await expect(profile(tab)).toHaveCount(0);
  await expect(bob.getByRole('button', { name: signOutName })).toBeVisible();

  await logIn(alice, 'bob', bobPassword);
  await expect(profile(alice)).toHaveCount(0);
  await expect(alice.getByTestId('left-panel').getByText(folderName, { exact: true })).toHaveCount(
    0,
  );
  const local = await alice.evaluate(async (name) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('openscp-personal', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('encrypted').objectStore('encrypted').getAll();
        request.onsuccess = () => {
          const records = request.result;
          resolve({
            count: records.length,
            valid: records.every(
              (record) =>
                record.ciphertext instanceof ArrayBuffer &&
                !new TextDecoder().decode(record.ciphertext).includes(name) &&
                !JSON.stringify(record).includes(name),
            ),
          });
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }, profileName);
  assert(local.count > 0 && local.valid, 'Expected encrypted records from the previous account');
  await logOut(alice);
  await logIn(alice, 'alice', alicePassword);
  await expect(profile(alice)).toBeVisible();
  console.log(
    'PASS: protected Web, two users, local encrypted state, no save requests, tab logout',
  );
} finally {
  await browser?.close();
  if (proxy?.listening) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  if (child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
}
