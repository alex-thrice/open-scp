/* global HTMLDialogElement */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import {
  browserFiles,
  droppedFolder,
  fileRow,
  selectFolder,
  temporaryFolder,
} from './workspace.mjs';

const port = Number(process.argv[2] ?? 8789);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const checkout = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const root = mkdtempSync(join(checkout, 'openscp-selection-'));
const folder = 'Каталог #1';
const nested = 'Подпапка';
const html = 'Отчёт & 日本語.html';
const empty = 'Ноль байт.bin';
const text = 'notes.txt';
const files = new Map([
  [join(root, html), Buffer.from('<script>alert("unexpected preview")</script>')],
  [join(root, empty), Buffer.alloc(0)],
  [join(root, folder, nested, text), Buffer.from('Nested file on disk')],
]);
const created = [];
let browser;
try {
  mkdirSync(join(root, folder, nested), { recursive: true });
  for (const [path, bytes] of files) {
    writeFileSync(path, bytes, { flag: 'wx' });
    created.push(path);
  }
  browser = await chromium.launch({
    channel: process.argv.includes('--edge') ? 'msedge' : 'chrome',
    headless: true,
  });
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
  page.setDefaultTimeout(12000);
  const unexpected = [];
  page.on('pageerror', (error) => unexpected.push(error.message));
  page.on('dialog', async (prompt) => {
    unexpected.push('Browser prompt');
    await prompt.dismiss();
  });
  for (const event of ['download', 'popup', 'filechooser', 'websocket'])
    page.on(event, () => unexpected.push(event));
  await page.goto(origin);
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const destination = await temporaryFolder(page, 'empty-destination');
  await selectFolder(right, destination, 'empty-destination');
  await selectFolder(left, await droppedFolder(page, root), basename(root));
  const path = left.locator('input[name=path]');
  await expect(path).toHaveValue('/');

  // Local file actions must not send requests to the gateway or any other service.
  await page.route('**/*', (route) => {
    unexpected.push(route.request().method() + ' ' + route.request().url());
    return route.abort();
  });
  const openings = await page.evaluateHandle(() => {
    const events = [];
    const original = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      events.push('dialog');
      original.call(this);
    };
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      events.push('object URL');
      return create(blob);
    };
    return events;
  });
  const selected = left.locator('[data-testid=file-row][aria-selected=true]');
  const selectFile = async (name, directory, keyboard) => {
    const row = fileRow(left, name);
    if (keyboard) {
      await row.click();
      await page.keyboard.press('Enter');
    } else await row.dblclick();
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await expect(selected).toHaveCount(1);
    await expect(path).toHaveValue(directory);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('web-transfer-row')).toHaveCount(0);
    await expect(page.locator('[src^="blob:"]')).toHaveCount(0);
  };

  await selectFile(html, '/', false);
  await selectFile(empty, '/', true);
  await expect(left.getByRole('button', { name: /^(Show in folder|Open file)$/u })).toHaveCount(0);
  console.log('PASS: double-click and Enter only selected the local file');

  const htmlRow = fileRow(left, html);
  const emptyRow = fileRow(left, empty);
  await htmlRow.dblclick({ modifiers: ['Control'] });
  await expect(selected).toHaveCount(2);
  await expect(htmlRow).toHaveAttribute('aria-selected', 'true');
  await expect(emptyRow).toHaveAttribute('aria-selected', 'true');
  await htmlRow.dblclick({ modifiers: ['Control'] });
  await expect(selected).toHaveCount(1);
  await expect(emptyRow).toHaveAttribute('aria-selected', 'true');
  await htmlRow.click();
  await expect(selected).toHaveCount(1);
  await expect(htmlRow).toHaveAttribute('aria-selected', 'true');
  await expect(path).toHaveValue('/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  console.log('PASS: Ctrl+double-click toggled one file once and a plain click selected it alone');

  await emptyRow.click({ modifiers: ['Control'] });
  await expect(selected).toHaveCount(2);
  await emptyRow.click({ modifiers: ['Control'] });
  await expect(selected).toHaveCount(1);
  await expect(htmlRow).toHaveAttribute('aria-selected', 'true');

  const menu = left.getByRole('menu');
  for (const name of [html, folder]) {
    const row = fileRow(left, name);
    await row.click({ button: 'right' });
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Copy path|Edit folder path/iu })).toHaveCount(
      0,
    );
    await expect(menu.getByRole('menuitem', { name: /\bCopy\b/u })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: /\bRename\b/u })).toBeVisible();
    await page.locator('.brand').click();
    await expect(menu).toBeHidden();
    await expect(path).toHaveValue('/');
  }
  console.log(
    'PASS: file and folder menus retained ordinary commands and omitted both path actions',
  );

  await fileRow(left, folder).dblclick();
  await expect(path).toHaveValue('/' + folder);
  await fileRow(left, nested).click();
  await page.keyboard.press('Enter');
  const subpath = '/' + folder + '/' + nested;
  await expect(path).toHaveValue(subpath);
  await selectFile(text, subpath, false);
  await selectFile(text, subpath, true);
  console.log('PASS: double-click and Enter navigated folders and kept nested files selected');

  assert.deepEqual(await browserFiles(destination), {});
  assert.deepEqual(await openings.jsonValue(), []);
  assert.deepEqual(unexpected, []);
  console.log('PASS: no unexpected dialog, preview, network traffic, transfer or download');

  assert.equal(page.url(), origin + '/');
  for (const [file, bytes] of files) assert.deepEqual(readFileSync(file), bytes);
  console.log('PASS: source files remained unchanged');
} finally {
  await browser?.close();
  for (const file of created) unlinkSync(file);
  rmdirSync(join(root, folder, nested));
  rmdirSync(join(root, folder));
  rmdirSync(root);
}
