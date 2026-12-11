import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import { URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import ssh2 from 'ssh2';
import {
  checkHostKey,
  connectProfile,
  disconnectSession,
  importProfile,
  openConnections,
} from './workspace.mjs';

const webPort = Number(process.argv[2] ?? 8787);
assert(Number.isInteger(webPort) && webPort > 0 && webPort < 65536);
const origin = 'http://127.0.0.1:' + webPort;
const host = webPort === 8080 ? '127.0.0.1' : 'host.docker.internal';
const transferSettings = { sftpUploadConcurrency: 4, sftpDownloadConcurrency: 8 };
const password = randomUUID();
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs1',
  format: 'pem',
});
const fingerprint =
  'SHA256:' +
  createHash('sha256')
    .update(ssh2.utils.parseKey(privateKey).getPublicSSH())
    .digest('base64')
    .replace(/=+$/u, '');
const clients = new Set();
const authAttempts = [];
const opened = [];
const handleClient = (client) => {
  clients.add(client);
  client.on('error', () => undefined);
  client.on('close', () => clients.delete(client));
  client.on('authentication', (auth) => {
    if (auth.method === 'password') {
      authAttempts.push(auth.username);
      if (auth.password === password) return auth.accept();
    }
    auth.reject(['password']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => {
      accept().on('sftp', (acceptChannel) => {
        const channel = acceptChannel();
        let listed = false;
        channel.on('OPENDIR', (id, path) => {
          opened.push(path);
          listed = false;
          channel.handle(id, Buffer.from(path));
        });
        channel.on('READDIR', (id, handle) => {
          if (listed) return channel.status(id, 1);
          listed = true;
          const name = handle.toString().slice(1) + '-connected.txt';
          channel.name(id, [
            {
              filename: name,
              longname: name,
              attrs: { mode: 0o100600, size: 37, atime: 1, mtime: 1 },
            },
          ]);
        });
        channel.on('CLOSE', (id) => channel.status(id, 0));
      });
    });
  });
};
const fixture = new ssh2.Server({ hostKeys: [privateKey] }, handleClient);
const alternate = new ssh2.Server({ hostKeys: [privateKey] }, handleClient);

async function openProfile(page, source, name) {
  const fromPanel = source === 'JSON';
  const container = fromPanel
    ? page.getByTestId('right-panel')
    : (await openConnections(page)).locator('.profile-library');
  const row = container.locator('.profile-row').filter({
    has: page.getByRole('button', { name, exact: true }),
  });
  await expect(row).toHaveCount(1);
  if (fromPanel) await row.locator('.profile-connect').click();
  else await row.locator('.profile-name').dblclick();
}

async function checkResponse(page, action, trigger) {
  const [response] = await Promise.all([
    page.waitForResponse((result) => {
      const url = new URL(result.url());
      return (
        url.origin === origin &&
        ['/api/sftp/' + action, '/api/remote/' + action].includes(url.pathname)
      );
    }),
    trigger(),
  ]);
  if (!response.ok()) {
    const { error } = await response.json().catch(() => ({}));
    assert.fail(`${action} HTTP ${response.status()} ${error ?? ''}`);
  }
  return response;
}

async function verifyRejectedLogin(page, dialog, profile, endpoint) {
  const probe = { kind: 'sftp', host: profile.host, port: profile.port };
  const forbidden = await page.request.post(endpoint, {
    headers: { Origin: 'https://other.example.test', 'X-OpenSCP': '1' },
    data: probe,
  });
  assert.equal(forbidden.status(), 403);
  const missingHeader = await page.request.post(endpoint, {
    headers: { Origin: origin },
    data: probe,
  });
  assert.equal(missingHeader.status(), 403);
  const count = authAttempts.length;
  const stale = await page.request.post(new URL('connect', endpoint).href, {
    headers: { Origin: origin, 'X-OpenSCP': '1' },
    data: {
      ...probe,
      username: profile.username,
      password,
      fingerprint: 'SHA256:' + 'A'.repeat(43),
    },
  });
  assert.equal(stale.status(), 409);
  assert.equal((await stale.json()).error, 'host_key_changed');
  assert.equal(authAttempts.length, count, 'Password reached the SSH server after a key mismatch');
  const input = dialog.locator('input[name="password"]');
  await input.fill(randomUUID());
  const [rejected] = await Promise.all([
    page.waitForResponse(new URL('connect', endpoint).href),
    dialog.locator('form button.primary').click(),
  ]);
  assert.equal(rejected.status(), 401);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue('');
  assert.deepEqual(authAttempts.slice(count), [profile.username]);
  console.log(
    'PASS: foreign origin, missing header, mismatched host key and incorrect password rejected',
  );
}

async function configureTransfers(page) {
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const open = async () => {
    await page.locator('header').getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(
      settings.getByRole('navigation').getByRole('button', { name: 'Passwords', exact: true }),
    ).toBeVisible();
    await settings.getByRole('button', { name: 'Transfers', exact: true }).click();
  };
  await open();
  const upload = settings.getByRole('spinbutton', { name: /Upload: concurrent blocks/u });
  const download = settings.getByRole('spinbutton', { name: /Download: concurrent blocks/u });
  const done = settings.getByRole('button', { name: 'Done', exact: true });
  await upload.fill('129');
  await expect(done).toBeDisabled();
  await expect(settings.getByRole('alert')).toBeVisible();
  await upload.fill(String(transferSettings.sftpUploadConcurrency));
  await download.fill(String(transferSettings.sftpDownloadConcurrency));
  await done.click();
  await expect(settings).toBeHidden();
  await page.reload();
  await open();
  await expect(upload).toHaveValue(String(transferSettings.sftpUploadConcurrency));
  await expect(download).toHaveValue(String(transferSettings.sftpDownloadConcurrency));
  await upload.fill('5');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
}

async function verifySharedTrust(page, profile) {
  const before = authAttempts.length;
  for (const port of [profile.port, alternate.address().port]) {
    const scp = { ...profile, name: 'SCP on port ' + port, port, username: 'another-user' };
    await importProfile(page, 'JSON', scp, 'scp');
    const probe = await checkResponse(page, 'fingerprint', () =>
      openProfile(page, 'JSON', scp.name),
    );
    assert.deepEqual(probe.request().postDataJSON(), { host, port, kind: 'scp' });
    const dialog = page.getByRole('dialog', { name: 'Connection password', exact: true });
    await checkHostKey(dialog, fingerprint, port === profile.port);
    await expect(dialog.locator('input[name=password]')).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
  assert.equal(authAttempts.length, before);
  console.log('PASS: SCP shared SFTP trust across profiles and users only on the trusted port');
}

async function verifyLogin(browser, source) {
  const context = await browser.newContext({
    locale: source === 'JSON' ? 'en-US' : 'ru-RU',
    serviceWorkers: 'block',
  });
  const profile = {
    name: source + ' SFTP',
    host,
    port: fixture.address().port,
    username: source.toLowerCase() + '-reader',
    initialDirectory: '/' + source.toLowerCase(),
    timeout: 5000,
    keepalive: 10000,
  };
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const exceptions = [];
  page.on('pageerror', (error) => exceptions.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/sftp/')) console.log(source, url.pathname, response.status());
  });
  try {
    await page.goto(origin);
    await importProfile(page, source, profile);
    if (source === 'JSON') await configureTransfers(page);
    const count = authAttempts.length;
    const probe = await checkResponse(page, 'fingerprint', () =>
      openProfile(page, source, profile.name),
    );
    const dialog = page.getByRole('dialog').filter({ has: page.locator('input[name="password"]') });
    await checkHostKey(dialog, fingerprint, false);
    assert.equal(authAttempts.length, count, 'Password sent before confirming the host key');
    if (source === 'JSON') {
      await verifyRejectedLogin(page, dialog, profile, probe.url());
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.reload();
      await checkResponse(page, 'fingerprint', () => openProfile(page, source, profile.name));
      await checkHostKey(dialog, fingerprint, true);
      await expect(dialog.locator('input[name=password]')).toHaveValue('');
      assert.equal(authAttempts.length, count + 1);
      console.log('PASS: explicit trust survived a rejected password and a browser reload');
    }
    const beforeSuccess = authAttempts.length;
    await dialog.locator('input[name="password"]').fill(password);
    const connected = await checkResponse(page, 'connect', () =>
      dialog.locator('form button.primary').click(),
    );
    await expect(
      page.getByText(source.toLowerCase() + '-connected.txt', { exact: true }),
    ).toBeVisible();
    assert.deepEqual(authAttempts.slice(beforeSuccess), [profile.username]);
    assert.equal(opened.at(-1), profile.initialDirectory);
    const right = page.getByTestId('right-panel');
    const { sessionId } = await connected.json();
    assert.equal(connected.request().postDataJSON().fingerprint, fingerprint);
    if (source === 'JSON') {
      assert.deepEqual(connected.request().postDataJSON().transferSettings, transferSettings);
      console.log('PASS: SFTP limits validated, persisted on reload, discarded on Escape and sent');
      const left = page.getByTestId('left-panel');
      const other = await connectProfile(left, profile, password, fingerprint);
      assert.notEqual(other.sessionId, sessionId);
      await disconnectSession(right, sessionId);
      const refreshed = await checkResponse(page, 'list', () =>
        left.locator('input[name="path"]').press('Enter'),
      );
      assert.equal(await refreshed.request().headerValue('X-OpenSCP-Session'), other.sessionId);
      await expect(left.getByText('json-connected.txt', { exact: true })).toBeVisible();
      await disconnectSession(left, other.sessionId);
      console.log('PASS: Connections disconnected only the selected pane and kept its peer live');
      await verifySharedTrust(page, profile);
    } else {
      await disconnectSession(right, sessionId);
    }
    assert.deepEqual(exceptions, []);
    console.log(
      'PASS',
      source,
      'import, key confirmation, login, initial directory and disconnect',
    );
  } finally {
    await context.close();
  }
}

let browser;
try {
  await Promise.all(
    [fixture, alternate].map(async (server) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }),
  );
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const errors = [];
  for (const source of ['JSON', 'SQLite']) {
    try {
      await verifyLogin(browser, source);
    } catch (error) {
      errors.push(error);
      console.error(source, error.message);
    }
  }
  assert.equal(errors.length, 0, 'At least one imported profile failed to connect');
} finally {
  await browser?.close();
  for (const client of clients) client.end();
  fixture.close();
  alternate.close();
}
