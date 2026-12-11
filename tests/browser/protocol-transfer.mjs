import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { chromium, expect } from '@playwright/test';
import { fixtureMailruPassword, fixtureMailruUsername } from '../fixtures/webdav-fixture.ts';
import { fixturePassword, openSshFixture, sha256 } from './openssh.mjs';
import {
  browserFiles,
  checkTransfer,
  closeConnections,
  connectProfile,
  disconnectSession,
  fileRow,
  importProfile,
  openConnections,
  selectFolder,
  startCopy,
  temporaryFolder,
} from './workspace.mjs';

const port = Number(process.argv[2] ?? 8789);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const host = port === 8080 ? '127.0.0.1' : 'host.docker.internal';
const protocols = ['sftp', 'scp', 'ftp', 'webdav', 's3'];
const selected = process.argv.slice(3);
const kinds = selected.length ? selected : protocols;
assert(kinds.every((kind) => protocols.includes(kind)));
const credentials = {
  sftp: fixturePassword,
  scp: fixturePassword,
  ftp: 'fixture-ftp-password-only',
  webdav: fixtureMailruPassword,
  s3: 'fixture-secret-only-not-production',
};

function connection(kind, name, ssh) {
  const timeout = 10000;
  if (kind === 's3')
    return {
      name,
      region: 'us-east-1',
      endpoint: 'https://' + host + ':29443',
      bucket: 'fixture-bucket',
      initialPrefix: 'prefix/',
      accessKeyId: 'fixture-access-only',
      forcePathStyle: true,
    };
  if (kind === 'webdav')
    return {
      name,
      username: fixtureMailruUsername,
      url: 'https://' + host + ':29444/',
      initialDirectory: '/',
      timeout,
    };
  const base = { name, username: 'fixture', host, timeout };
  if (kind === 'ftp') return { ...base, port: 21210, initialDirectory: '/data' };
  return { ...base, port: 22222, initialDirectory: ssh.path, keepalive: 5000 };
}

async function createProfile(page, kind, profile) {
  const dialog = await openConnections(page);
  await dialog.locator('.library-toolbar button.primary').click();
  const type = dialog.locator('select').filter({ has: page.locator('option[value="sftp"]') });
  assert.deepEqual(
    await type.locator('option').evaluateAll((options) => options.map((option) => option.value)),
    protocols,
  );
  await type.selectOption(kind);
  const advanced = dialog.locator('details.advanced-fields:not([open]) summary');
  if (await advanced.count()) await advanced.first().click();
  for (const [field, value] of Object.entries(profile)) {
    const input = dialog.locator('input[name="' + field + '"]');
    if (typeof value === 'boolean') await input.setChecked(value);
    else await input.fill(String(value));
  }
  await dialog.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(dialog.locator('.profile-row')).toHaveCount(1);
  await closeConnections(page);
}

async function checkReadOnly(page, kind, folder, uploadName) {
  const profile = connection(kind, 'Read-only ' + kind);
  const webDav = kind === 'webdav';
  if (webDav) profile.initialDirectory = '/readonly';
  else profile.accessKeyId = 'fixture-readonly';
  await importProfile(page, 'JSON', profile, kind);
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const session = await connectProfile(
    right,
    profile,
    webDav ? fixtureMailruPassword : 'fixture-readonly-password-only',
  );
  const existing = webDav ? 'read-only.txt' : 'Unicode ключ.txt';
  await checkTransfer(await startCopy(right, [existing]));
  const saved = await browserFiles(folder);
  assert.equal(saved[existing].hash, sha256(webDav ? 'Read only' : 'fixture object\n'));
  const [denied, row] = await Promise.all([
    page.waitForResponse('**/api/remote/upload?*'),
    startCopy(left, [uploadName]),
  ]);
  assert.equal(denied.status(), 403);
  await checkTransfer(row, 'failed');
  await expect(row.getByRole('alert')).toBeVisible();
  await expect(fileRow(right, uploadName)).toHaveCount(0);
  assert.deepEqual(await browserFiles(folder), saved);
  await disconnectSession(right, session.sessionId);
  console.log('PASS', kind, 'read-only fixture permitted a download and rejected writing');
}

async function checkProtocol(browser, kind, source, ssh) {
  const page = await browser.newPage({
    locale: 'en-US',
    serviceWorkers: 'block',
    viewport: { width: 1536, height: 1040 },
  });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const profile = connection(kind, source + ' ' + kind.toUpperCase(), ssh);
  const fingerprint = kind === 'scp' || kind === 'sftp' ? ssh.fingerprint : undefined;
  try {
    await page.goto(origin);
    const left = page.getByTestId('left-panel');
    const right = page.getByTestId('right-panel');
    if (source === 'manual') await createProfile(page, kind, profile);
    else await importProfile(page, source, profile, kind);
    const folder = await temporaryFolder(page, 'browser-matrix');
    const name = 'Отчёт ' + randomUUID() + '.txt';
    const contents = 'Unicode: Привет · 日本語\n' + randomUUID();
    await folder.evaluate(
      async (root, { name, contents }) => {
        const file = await root.getFileHandle(name, { create: true });
        const writer = await file.createWritable();
        await writer.write(contents);
        await writer.close();
      },
      { name, contents },
    );
    await selectFolder(left, folder, 'browser-matrix');
    const session = await connectProfile(right, profile, credentials[kind], fingerprint);
    assert.equal(session.kind, kind);
    assert.equal(
      session.path,
      kind === 's3' ? '/fixture-bucket/prefix/' : profile.initialDirectory,
    );
    await expect(right.locator('.source-state')).toHaveText(kind.toUpperCase());
    const remotePath = session.path.replace(/\/$/u, '') + '/' + name;
    await checkTransfer(await startCopy(left, [name]));
    try {
      await expect(fileRow(right, name)).toBeVisible();
      await folder.evaluate((root, name) => root.removeEntry(name), name);
      await left.locator('input[name="path"]').press('Enter');
      await expect(fileRow(left, name)).toHaveCount(0);
      await checkTransfer(await startCopy(right, [name]));
      const bytes = Buffer.from(contents);
      assert.deepEqual(await browserFiles(folder), {
        [name]: { size: bytes.length, hash: sha256(bytes) },
      });
      assert.deepEqual(errors, []);
    } finally {
      const response = await page.request.post(origin + '/api/remote/delete', {
        headers: { Origin: origin, 'X-OpenSCP': '1', 'X-OpenSCP-Session': session.sessionId },
        data: { path: remotePath },
      });
      assert(response.ok(), 'Failed to clean up the fixture object: ' + response.status());
    }
    await disconnectSession(right, session.sessionId);
    const second = await connectProfile(right, profile, credentials[kind], fingerprint);
    assert.notEqual(second.sessionId, session.sessionId);
    await disconnectSession(right, second.sessionId);
    console.log(
      'PASS',
      kind,
      source,
      'bidirectional SHA-256, disconnect, fresh credentials and session',
    );
    if (source === 'JSON' && (kind === 'webdav' || kind === 's3'))
      await checkReadOnly(page, kind, folder, name);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
let ssh;
try {
  if (kinds.some((kind) => kind === 'sftp' || kind === 'scp')) ssh = await openSshFixture();
  const errors = [];
  for (const kind of kinds) {
    for (const source of ['JSON', 'SQLite', 'manual']) {
      try {
        await checkProtocol(browser, kind, source, ssh);
      } catch (error) {
        console.error(kind, source, error.message);
        errors.push(error);
        break;
      }
    }
  }
  assert.equal(errors.length, 0, 'At least one protocol failed');
} finally {
  await browser.close();
  await ssh?.close();
}
