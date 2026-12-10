/* global FileSystemHandle */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { fixturePassword, openSshFixture, sha256 } from './openssh.mjs';
import {
  browserFiles,
  checkTransfer,
  connectProfile,
  droppedFolder,
  fileRow,
  importProfile,
  selectFolder,
  startCopy,
  temporaryFolder,
} from './workspace.mjs';

const port = Number(process.argv[2] ?? 8788);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const native = process.argv.includes('--native');
const channel = process.argv.includes('--edge') ? 'msedge' : 'chrome';
const checkout = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const folderName = 'Тестовая папка';
const textName = 'Отчёт с пробелами #1.txt';
const zeroName = 'пустой.bin';
const largeName = 'cancel-and-retry.bin';
const selected = [folderName, textName, zeroName];
const text = Buffer.from('Пример UTF-8 · こんにちは 🌍\n');
const binary = Buffer.from([0, 255, 128, 4, 90, 1]);
const data = {
  [folderName]: null,
  [folderName + '/пустая']: null,
  [folderName + '/nested']: null,
  [folderName + '/nested/文件.bin']: binary,
  [folderName + '/nested/empty.txt']: Buffer.alloc(0),
  [textName]: text,
  [zeroName]: Buffer.alloc(0),
};
const manifest = Object.fromEntries(
  Object.entries(data).map(([path, bytes]) => [
    path,
    bytes && { size: bytes.length, hash: sha256(bytes) },
  ]),
);

async function choose(panel, source, handle) {
  if (native) console.log('Choose this temporary folder and allow writing:', source);
  await selectFolder(panel, native ? null : handle, basename(source));
}

async function conflict(page, action, all = false) {
  const prompt = page.getByTestId('web-conflict');
  await expect(prompt).toBeVisible();
  if (all) await prompt.getByTestId('web-conflict-all').check();
  await prompt.getByTestId('web-conflict-' + action).click();
}

async function checkConflicts(page, left, remote) {
  const previous = Buffer.from('keep original');
  for (const name of [textName, zeroName]) await remote.write(name, previous);
  const copy = async (action) => {
    const row = await startCopy(left, [textName, zeroName]);
    await conflict(page, action, true);
    await checkTransfer(row);
  };
  await copy('skip');
  for (const name of [textName, zeroName]) assert.deepEqual(await remote.read(name), previous);
  await copy('rename');
  for (const name of [textName, zeroName]) {
    assert.deepEqual(await remote.read(name), previous);
    const renamed = name.replace(/(\.[^.]+)$/u, ' (1)$1');
    assert.deepEqual(await remote.read(renamed), data[name]);
  }
  await copy('replace');
  for (const name of [textName, zeroName]) assert.deepEqual(await remote.read(name), data[name]);
  console.log('PASS: apply-to-all skip, rename and replace, including a zero-byte file');
}

async function checkBrowserDownload(page, right) {
  await expect(right.locator('.web-download')).toHaveCount(0);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    fileRow(right, textName).dblclick(),
  ]);
  assert.equal(download.suggestedFilename(), textName);
  assert.equal(sha256(readFileSync(await download.path())), sha256(text));
  const replay = await page.request.get(download.url(), {
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
    },
  });
  assert.equal(replay.status(), 401, 'A browser download ticket was reusable');
  console.log('PASS: double-click downloaded the remote file and its ticket could not be reused');
}

async function checkDeniedWrite(page, left, right, remote, receiver) {
  const name = 'denied.txt';
  await remote.write(name, text);
  await right.locator('input[name="path"]').press('Enter');
  await expect(fileRow(right, name)).toBeVisible();
  const restore = await page.evaluateHandle(() => {
    const prototype = FileSystemHandle.prototype;
    const { requestPermission, queryPermission } = prototype;
    for (const method of ['requestPermission', 'queryPermission']) {
      const original = prototype[method];
      prototype[method] = function (options) {
        return options?.mode === 'readwrite'
          ? Promise.resolve('denied')
          : original.call(this, options);
      };
    }
    return () => Object.assign(prototype, { requestPermission, queryPermission });
  });
  try {
    const row = await startCopy(right, [name]);
    await checkTransfer(row, 'failed');
    await expect(fileRow(left, textName)).toBeVisible();
    await expect(fileRow(left, name)).toHaveCount(0);
    await checkBrowserDownload(page, right);
  } finally {
    await restore.evaluate((reset) => {
      reset();
    });
  }
  console.log('PASS: simulated write denial preserved read access and browser fallback');

  const rows = page.getByTestId('web-transfer-row');
  const before = await rows.count();
  const item = fileRow(right, name);
  await item.click();
  await item.dragTo(left.getByRole('grid'));
  await expect(rows).toHaveCount(before + 1);
  await checkTransfer(rows.last());
  await expect(fileRow(left, name)).toBeVisible();
  assert.deepEqual((await browserFiles(receiver))[name], manifest[textName]);
  assert.deepEqual(await remote.read(name), text);
  console.log('PASS: dragged an SFTP file between panels after restoring write permission');
}

async function checkCancellation(page, left, right, remote, sourcePath) {
  const previous = Buffer.from('previous version');
  const replacement = Buffer.alloc(8 * 1024 * 1024, 0x61);
  writeFileSync(join(sourcePath, largeName), replacement);
  await remote.write(largeName, previous);
  for (const panel of [left, right]) {
    await panel.locator('input[name="path"]').press('Enter');
    await expect(fileRow(panel, largeName)).toBeVisible();
  }
  const existing = new Set((await remote.list()).map((item) => item.filename));
  const temporaryEntries = async () =>
    (await remote.list()).filter((item) => !existing.has(item.filename));
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      uploadThroughput: 512 * 1024,
      downloadThroughput: -1,
    });
    const row = await startCopy(left, [largeName]);
    await conflict(page, 'replace');
    await expect
      .poll(
        async () =>
          (await temporaryEntries()).some(
            ({ attrs }) => attrs.size > 0 && attrs.size < replacement.length,
          ),
        { timeout: 12000 },
      )
      .toBe(true);
    await row.getByTestId('web-transfer-cancel').click();
    await checkTransfer(row, 'cancelled');
  } finally {
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      uploadThroughput: -1,
      downloadThroughput: -1,
    });
    await session.detach();
  }
  await expect.poll(temporaryEntries).toHaveLength(0);
  assert.deepEqual(await remote.read(largeName), previous);
  assert.equal(sha256(readFileSync(join(sourcePath, largeName))), sha256(replacement));
  console.log('PASS: cancelled a partially written SFTP upload and preserved both originals');

  await page.route('**/api/*/upload?*', (route) => route.abort('connectionreset'), { times: 1 });
  const failed = await startCopy(left, [largeName]);
  await conflict(page, 'replace');
  await checkTransfer(failed, 'failed');
  assert.deepEqual(await remote.read(largeName), previous);
  await expect.poll(temporaryEntries).toHaveLength(0);
  await failed.getByTestId('web-transfer-retry').click();
  await expect
    .poll(
      async () =>
        (await page.getByTestId('web-conflict').isVisible()) ||
        (await failed.getAttribute('data-state')) === 'completed',
      { timeout: 30000 },
    )
    .toBe(true);
  if (await page.getByTestId('web-conflict').isVisible()) await conflict(page, 'replace');
  await checkTransfer(failed);
  assert.equal(sha256(await remote.read(largeName)), sha256(replacement));
  await expect.poll(temporaryEntries).toHaveLength(0);
  console.log('PASS: network error, retry and final SHA-256');
}

const directory = mkdtempSync(join(checkout, 'openscp-tree-'));
const sourcePath = join(directory, basename(directory) + '-source');
const destinationPath = join(directory, basename(directory) + '-result');
let browser;
let remote;
try {
  mkdirSync(sourcePath);
  mkdirSync(destinationPath);
  for (const [name, bytes] of Object.entries(data)) {
    if (bytes) writeFileSync(join(sourcePath, name), bytes);
    else mkdirSync(join(sourcePath, name));
  }
  remote = await openSshFixture();
  const profile = {
    name: 'Desktop OpenSSH',
    host: port === 8080 ? '127.0.0.1' : 'host.docker.internal',
    port: 22222,
    username: 'fixture',
    initialDirectory: remote.path,
    timeout: 10000,
    keepalive: 5000,
  };
  browser = await chromium.launch({ channel, headless: !native });
  const page = await browser.newPage({
    locale: 'ru-RU',
    viewport: { width: 1536, height: 1040 },
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(native ? 120000 : 15000);
  await page.goto(origin);
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const source = await droppedFolder(page, sourcePath);
  assert.deepEqual(await browserFiles(source), manifest);
  await choose(left, sourcePath, source);
  const destination = native
    ? await droppedFolder(page, destinationPath)
    : await temporaryFolder(page, basename(destinationPath));
  await choose(right, destinationPath, destination);
  await checkTransfer(await startCopy(left, [textName]));
  assert.deepEqual(await browserFiles(destination), { [textName]: manifest[textName] });
  await destination.evaluate((folder, name) => folder.removeEntry(name), textName);
  await right.getByRole('button', { name: /^(Закрыть папку|Close folder)$/u }).click();
  await expect(right.getByRole('grid')).toBeHidden();
  await page.reload();
  await expect(fileRow(left, textName)).toBeVisible();
  console.log(
    'PASS: local copy and restored disk folder',
    native ? 'native picker' : 'CDP source, OPFS destination',
  );

  await importProfile(page, 'SQLite', profile);
  await connectProfile(right, profile, fixturePassword, remote.fingerprint);
  await expect(right.locator('input[name="path"]')).toHaveValue(remote.path);
  await checkTransfer(await startCopy(left, selected));
  assert.deepEqual(await remote.files(), manifest);
  console.log(
    'PASS: source to OpenSSH, mixed selection, Unicode, empty directory and zero-byte hashes',
  );

  const receiver = native
    ? await droppedFolder(page, destinationPath)
    : await temporaryFolder(page, basename(destinationPath));
  await choose(left, destinationPath, receiver);
  await checkTransfer(await startCopy(right, selected));
  assert.deepEqual(await browserFiles(receiver), manifest);
  if (native) {
    for (const [name, bytes] of Object.entries(data)) {
      if (bytes) assert.equal(sha256(readFileSync(join(destinationPath, name))), sha256(bytes));
    }
  }
  console.log(
    'PASS: OpenSSH to',
    native ? 'second native folder' : 'OPFS',
    'with identical paths, sizes and hashes',
  );
  await checkDeniedWrite(page, left, right, remote, receiver);

  const original = await droppedFolder(page, sourcePath);
  await choose(left, sourcePath, original);
  await checkConflicts(page, left, remote);
  await checkCancellation(page, left, right, remote, sourcePath);
  assert.deepEqual(errors, []);
} finally {
  try {
    await browser?.close();
    await remote?.close();
  } finally {
    assert.equal(dirname(realpathSync(directory)), checkout);
    assert(basename(directory).startsWith('openscp-tree-'));
    rmSync(directory, { recursive: true });
  }
}
