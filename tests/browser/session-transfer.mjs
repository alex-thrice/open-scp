import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { fixturePassword, openSshFixture, sha256 } from './openssh.mjs';
import {
  checkTransfer,
  connectProfile,
  enterCredentials,
  fileRow,
  importProfile,
  startCopy,
} from './workspace.mjs';

const port = Number(process.argv[2] ?? 8789);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const sourceProfile = (name, remote) => ({
  name,
  host: port === 8080 ? '127.0.0.1' : 'host.docker.internal',
  port: 22222,
  username: 'fixture',
  initialDirectory: remote.path,
  timeout: 10000,
  keepalive: 5000,
});
const copyFile = 'два сеанса.txt';
const moveFile = 'move.bin';
const retryFile = 'retry.txt';
const merged = 'merged';
const contents = Buffer.from('test across two independent sessions\n');
const old = Buffer.from('keep old version');
const from = await openSshFixture();
let to;
let browser;
try {
  to = await openSshFixture();
  for (const name of [copyFile, moveFile, retryFile]) await from.write(name, contents);
  await from.mkdir(merged);
  await to.mkdir(merged);
  await from.write('merged/keep.txt', contents);
  await from.write('merged/sibling.txt', contents);
  await to.write('merged/keep.txt', old);
  const source = sourceProfile('Source SFTP', from);
  const destination = sourceProfile('Destination SCP', to);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({
    locale: 'en-US',
    viewport: { width: 1536, height: 1040 },
    serviceWorkers: 'block',
  });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await importProfile(page, 'JSON', source);
  await importProfile(page, 'JSON', destination, 'scp');
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const a = await connectProfile(left, source, fixturePassword, from.fingerprint);
  const b = await connectProfile(right, destination, fixturePassword, to.fingerprint);
  assert.equal(a.kind, 'sftp');
  assert.equal(b.kind, 'scp');
  assert.notEqual(a.sessionId, b.sessionId);

  await fileRow(left, copyFile).click();
  await left.getByRole('button', { name: 'New tab' }).click();
  await expect(left.getByRole('grid')).toBeHidden();
  await left.locator('.web-tab').getByRole('button', { name: source.name, exact: true }).click();
  await expect(fileRow(left, copyFile)).toHaveAttribute('aria-selected', 'true');
  const [reply, copy] = await Promise.all([
    page.waitForResponse(origin + '/api/remote/copy'),
    startCopy(left, [copyFile]),
  ]);
  assert(reply.ok());
  await checkTransfer(copy);
  assert.deepEqual(await to.read(copyFile), contents);
  assert.deepEqual(await from.read(copyFile), contents);
  console.log('PASS: independent tabs, retained selection, SFTP to SCP via gateway');

  const beforeDelete = [];
  await page.route('**/api/remote/delete', async (route) => {
    const path = route.request().postDataJSON().path;
    if (path === from.path + '/' + moveFile) {
      beforeDelete.push([sha256(await from.read(moveFile)), sha256(await to.read(moveFile))]);
    }
    await route.continue();
  });
  await checkTransfer(await startCopy(left, [moveFile], true));
  assert.deepEqual(beforeDelete, [[sha256(contents), sha256(contents)]]);
  assert(!(await from.list()).some((entry) => entry.filename === moveFile));
  assert.deepEqual(await to.read(moveFile), contents);
  console.log('PASS: move verified destination and original SHA-256 before source deletion');

  const moveTree = await startCopy(left, [merged], true);
  await page.getByTestId('web-conflict-replace').click();
  await expect(page.getByTestId('web-conflict')).toContainText('keep.txt');
  await page.getByTestId('web-conflict-skip').click();
  await checkTransfer(moveTree);
  assert.deepEqual(await from.read('merged/keep.txt'), contents);
  assert.deepEqual(await from.read('merged/sibling.txt'), contents);
  assert.deepEqual(await to.read('merged/keep.txt'), old);
  assert.deepEqual(await to.read('merged/sibling.txt'), contents);
  console.log('PASS: merge with a skipped conflict kept the entire source tree');

  if (!process.argv.includes('--without-reconnect')) {
    const expired = await page.request.post(origin + '/api/remote/disconnect', {
      headers: { Origin: origin, 'X-OpenSCP': '1', 'X-OpenSCP-Session': a.sessionId },
      data: {},
    });
    assert(expired.ok());
    const interrupted = await startCopy(left, [retryFile]);
    await checkTransfer(interrupted, 'failed');
    await right.locator('input[name="path"]').press('Enter');
    await expect(fileRow(right, copyFile)).toBeVisible();
    await left.getByRole('button', { name: 'Reconnect this session' }).click();
    const next = await enterCredentials(left, source, fixturePassword, from.fingerprint);
    assert.notEqual(next.sessionId, a.sessionId);
    await expect(left.locator('.web-tab')).toHaveCount(2);
    await interrupted.getByTestId('web-transfer-retry').click();
    await checkTransfer(interrupted);
    assert.deepEqual(await to.read(retryFile), contents);
    console.log(
      'PASS: forced disconnect, second session still usable, reconnect and retry in same tab',
    );
  }
  await expect(
    left.locator('.panel__header').getByRole('button', { name: 'Connections' }),
  ).toHaveCount(0);
  await fileRow(left, merged).dblclick();
  const savedPath = from.path + '/' + merged;
  await expect(left.locator('input[name=path]')).toHaveValue(savedPath);
  const automatic = [];
  const trackConnections = (request) => {
    if (new URL(request.url()).pathname === '/api/remote/connect') automatic.push(request.method());
  };
  page.on('request', trackConnections);
  await page.reload();
  await expect(left.locator('.web-tab')).toHaveCount(2);
  await expect(
    left.locator('.web-tab').getByRole('button', { name: source.name, exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(left.getByText(savedPath, { exact: true })).toBeVisible();
  await expect(
    right.locator('.web-tab').getByRole('button', { name: destination.name, exact: true }),
  ).toBeVisible();
  await expect(right.getByText(to.path, { exact: true })).toBeVisible();
  assert.deepEqual(automatic, []);
  page.off('request', trackConnections);
  await left.getByRole('button', { name: 'Reconnect this session' }).click();
  const restored = await enterCredentials(left, source, fixturePassword, from.fingerprint);
  assert.notEqual(restored.sessionId, a.sessionId);
  await expect(left.locator('input[name=path]')).toHaveValue(savedPath);
  await expect(fileRow(left, 'sibling.txt')).toBeVisible();
  await expect(left.locator('.web-tab')).toHaveCount(2);
  console.log('PASS: reload restored both remote tabs and the nested path; reconnected in place');

  await page.locator('header').getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: 'Workspace', exact: true }).click();
  await settings.getByRole('checkbox', { name: /Remember tabs and paths/ }).uncheck();
  await settings.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload();
  await expect(
    left.locator('.web-tab').getByRole('button', { name: source.name, exact: true }),
  ).toHaveCount(0);
  await expect(
    right.locator('.web-tab').getByRole('button', { name: destination.name, exact: true }),
  ).toHaveCount(0);
  console.log('PASS: turning off workspace restoration clears remembered sessions');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await Promise.all([from.close(), to?.close()]);
}
