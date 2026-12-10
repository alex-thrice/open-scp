/* global indexedDB */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import { chromium, expect } from '@playwright/test';
import ssh2 from 'ssh2';
import {
  checkHostKey,
  closeConnections,
  disconnectSession,
  importProfile,
  openConnections,
} from './workspace.mjs';

const webPort = Number(process.argv[2] ?? 8788);
assert(Number.isInteger(webPort) && webPort > 0 && webPort < 65536);
const master = randomUUID();
const password = randomUUID();
const createKey = () =>
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  });
const fingerprintOf = (key) =>
  'SHA256:' +
  createHash('sha256')
    .update(ssh2.utils.parseKey(key).getPublicSSH())
    .digest('base64')
    .replace(/=+$/u, '');
const key = createKey();
const fingerprint = fingerprintOf(key);
const clients = new Set();
let attempts = 0;
const createFixture = (hostKey) =>
  new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (auth) => {
      if (auth.method === 'password') {
        attempts++;
        if (auth.username === 'reader' && auth.password === password) return auth.accept();
      }
      auth.reject(['password']);
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        accept().on('sftp', (open) => {
          const channel = open();
          channel.on('OPENDIR', (id) => channel.handle(id, Buffer.from('test')));
          channel.on('READDIR', (id) => channel.status(id, 1));
          channel.on('CLOSE', (id) => channel.status(id, 0));
        });
      }),
    );
  });
let fixture = createFixture(key);
const stopFixture = async () => {
  for (const client of clients) client.end();
  await new Promise((resolve) => fixture.close(resolve));
};

const readStorage = (page, database, store, key) =>
  page.evaluate(
    ({ database, store, key }) =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open(database);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const value = db.transaction(store).objectStore(store).get(key);
          value.onsuccess = () => resolve(value.result);
          value.onerror = () => reject(value.error);
          db.close();
        };
      }),
    { database, store, key },
  );
const encrypted = (page) => readStorage(page, 'openscp-vault', 'vault', 'credentials');
const button = (locator, name) => locator.getByRole('button', { name, exact: true });

let browser;
try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  let masterSent = false;
  let secretsLogged = false;
  let connectRequests = 0;
  page.on('request', (request) => {
    if (request.url().includes(master) || request.postData()?.includes(master)) masterSent = true;
    if (/\/api\/(?:remote|sftp)\/connect$/u.test(request.url())) connectRequests++;
  });
  page.on('console', (message) => {
    if ([master, password].some((secret) => message.text().includes(secret))) secretsLogged = true;
  });
  const profile = {
    name: 'Vault fixture',
    host: webPort === 8080 ? '127.0.0.1' : 'host.docker.internal',
    port: fixture.address().port,
    username: 'reader',
    initialDirectory: '/',
    timeout: 5000,
    keepalive: 10000,
  };
  const panel = page.getByTestId('right-panel');
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const openSettings = async (section = 'Passwords') => {
    await button(page.locator('header'), 'Settings').click();
    await button(settings.getByRole('navigation'), section).click();
  };
  const login = page.getByRole('dialog');
  const openProfile = async (expectedKey, trusted) => {
    const before = attempts;
    await panel.locator('.profile-connect').click();
    await checkHostKey(login, expectedKey, trusted);
    assert.equal(attempts, before, 'Unexpected authentication before host-key confirmation');
  };
  const connect = async () => {
    const [response] = await Promise.all([
      page.waitForResponse('**/api/remote/connect'),
      page.locator('dialog[open] button.primary').click(),
    ]);
    assert.equal(response.status(), 200);
    await expect(panel.getByRole('grid')).toBeVisible();
    await disconnectSession(panel, (await response.json()).sessionId);
  };
  await page.goto('http://127.0.0.1:' + webPort);
  await importProfile(page, 'JSON', profile);
  await openProfile(fingerprint, false);
  await button(page, 'Create master password').click();
  const setup = page.getByRole('dialog', { name: 'Create master password', exact: true });
  await setup.locator('[name=masterPassword]').fill(master);
  await setup.locator('[name=repeatMasterPassword]').fill(master);
  await button(setup, 'Create master password').click();
  await expect(setup).toBeHidden();
  const empty = await encrypted(page);
  const input = page.locator('dialog input[name=password]');
  const remember = page.locator('dialog input[name=save]');
  await remember.check();
  await input.fill(randomUUID());
  const [failed] = await Promise.all([
    page.waitForResponse('**/api/remote/connect'),
    page.locator('dialog form button.primary').click(),
  ]);
  assert.equal(failed.status(), 401);
  await expect(input).toHaveValue('');
  assert.equal(await encrypted(page), empty, 'A rejected login changed the vault');
  await remember.check();
  await input.fill(password);
  await connect();
  const saved = await encrypted(page);
  assert.notEqual(saved, empty);
  assert(
    ![master, password, profile.name, profile.username].some((value) => saved.includes(value)),
  );
  const preferences = JSON.stringify(
    await readStorage(page, 'openscp', 'workspace', 'preferences'),
  );
  assert(!preferences.includes(password) && !preferences.includes(master));
  const library = await openConnections(page);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    button(library, 'Export profiles').click(),
  ]);
  const stream = await download.createReadStream();
  let archive = '';
  for await (const chunk of stream) archive += chunk.toString();
  assert.equal(JSON.parse(archive).profiles[0].profile.name, profile.name);
  assert(
    ![master, password, 'ciphertext', 'vault', fingerprint].some((value) =>
      archive.includes(value),
    ),
  );
  await closeConnections(page);
  await page.reload();
  const unlock = page.getByRole('dialog', { name: 'Unlock passwords', exact: true });
  const masterInput = unlock.locator('input[name=masterPassword]');
  const beforeUnlock = connectRequests;
  const openLockedProfile = async () => {
    await panel.locator('.profile-connect').click();
    await expect(masterInput).toBeVisible();
    await expect(masterInput).toHaveValue('');
    await expect(unlock).toContainText(profile.name);
    await expect(input).toHaveCount(0);
    assert.equal(connectRequests, beforeUnlock);
  };
  await expect(unlock).toHaveCount(0);
  await openLockedProfile();
  await page.keyboard.press('Escape');
  await expect(login).toBeHidden();
  await openLockedProfile();
  await button(unlock, 'Sign in for this session only').click();
  await expect(unlock).toBeHidden();
  await checkHostKey(login, fingerprint, true);
  await expect(input).toHaveValue('');
  await expect(remember).toHaveCount(0);
  await input.fill(randomUUID());
  await expect(unlock).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(login).toBeHidden();
  await openLockedProfile();
  await masterInput.fill(randomUUID());
  await button(unlock, 'Unlock passwords').click();
  await expect(unlock.getByRole('alert')).toBeVisible();
  await expect(masterInput).toHaveValue('');
  assert.equal(await encrypted(page), saved, 'A wrong master password changed the vault');
  await masterInput.fill(master);
  await masterInput.press('Enter');
  await expect(unlock).toBeHidden();
  await checkHostKey(login, fingerprint, true);
  await expect(input).toHaveCount(0);
  await expect(button(page, 'Enter different credentials')).toBeVisible();
  assert.equal(
    connectRequests,
    beforeUnlock,
    'Unlocking submitted credentials without confirmation',
  );
  assert.equal(attempts, 2);
  await connect();
  assert.equal(attempts, 3);
  console.log(
    'PASS: automatic unlock, cancel, one-session manual entry and resuming the selected connection',
  );

  // Rotate the real SSH server key in place while the saved password remains unlocked.
  await openProfile(fingerprint, true);
  await expect(unlock).toHaveCount(0);
  await expect(button(login, 'Enter different credentials')).toBeVisible();
  await stopFixture();
  const replacement = createKey();
  const changed = fingerprintOf(replacement);
  assert.notEqual(changed, fingerprint);
  fixture = createFixture(replacement);
  fixture.listen(profile.port, '127.0.0.1');
  await once(fixture, 'listening');
  const checkBlocked = async () => {
    const alert = login.getByRole('alert');
    await expect(alert).toContainText('Server key changed. Connection blocked.');
    await expect(alert.locator('code')).toHaveText([fingerprint, changed]);
    await expect(login.locator('input[type=password]')).toHaveCount(0);
    for (const name of [
      'Connect',
      'Trust this key and connect',
      'Trust once and connect',
      'Enter different credentials',
    ])
      await expect(button(login, name)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(login).toBeHidden();
    assert.equal(attempts, 3, 'A password reached a server with a changed host key');
    assert.equal(await encrypted(page), saved, 'A changed key modified saved credentials');
  };
  const [rejected] = await Promise.all([
    page.waitForResponse('**/api/remote/connect'),
    button(login, 'Connect').click(),
  ]);
  assert.equal(rejected.status(), 409);
  assert.equal((await rejected.json()).error, 'host_key_changed');
  assert.equal(rejected.request().postDataJSON().fingerprint, fingerprint);
  await checkBlocked();
  console.log('PASS: a key change between probe and login caused a fresh host-key check');

  const beforeBlocked = connectRequests;
  await panel.locator('.profile-connect').click();
  await checkBlocked();
  assert.equal(connectRequests, beforeBlocked, 'Blocked key sent a connection request');
  console.log('PASS: changed server key blocked connection before use of unlocked credentials');

  await openSettings('SSH keys');
  const revoke = button(settings, 'Revoke trust');
  const revokeTrust = async (accept) => {
    const confirmation = page.waitForEvent('dialog').then(async (prompt) => {
      const message = prompt.message();
      if (accept) await prompt.accept();
      else await prompt.dismiss();
      assert.equal(prompt.type(), 'confirm');
      assert(message.includes(profile.host + ':' + profile.port));
      assert(message.includes(fingerprint));
    });
    await Promise.all([confirmation, revoke.click()]);
  };
  await expect(settings).toContainText(fingerprint);
  await expect(settings).not.toContainText(changed);
  await revokeTrust(false);
  await expect(revoke).toBeVisible();
  await expect(settings).toContainText(fingerprint);
  await revokeTrust(true);
  await expect(revoke).toHaveCount(0);
  await expect(settings).not.toContainText(fingerprint);
  await button(settings, 'Done').click();
  await openProfile(changed, false);
  await expect(input).toHaveValue('');
  await expect(button(login, 'Enter different credentials')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(login).toBeHidden();
  assert.equal(connectRequests, beforeBlocked);
  assert.equal(attempts, 3);
  assert.equal(await encrypted(page), saved, 'Revoking a host key changed the password vault');
  console.log(
    'PASS: dismissed and confirmed revocation, new key requires explicit trust and password',
  );

  await openSettings();
  await button(settings, 'Forget').click();
  await expect(button(settings, 'Forget')).toHaveCount(0);
  await button(settings, 'Lock passwords').click();
  await expect(button(settings, 'Unlock passwords')).toBeVisible();
  const locked = await encrypted(page);
  page.once('dialog', (dialog) => dialog.dismiss());
  await button(settings, 'Reset password vault').click();
  assert.equal(await encrypted(page), locked, 'Dismissing reset changed the vault');
  page.once('dialog', (dialog) => dialog.accept());
  await button(settings, 'Reset password vault').click();
  await expect(button(settings, 'Create master password')).toBeVisible();
  assert.equal(await encrypted(page), undefined);
  assert.equal(masterSent, false);
  assert.equal(secretsLogged, false);
  console.log(
    'PASS: vault setup, rejected and accepted login, lock, wrong master, unlock, SSH recheck, export, forget and reset',
  );
} finally {
  await browser?.close();
  await stopFixture();
}
