import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { chromium, expect } from '@playwright/test';
import { checkTransfer, fileRow, selectFolder, temporaryFolder } from './workspace.mjs';

const port = Number(process.argv[2] ?? 8788);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + port);
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const source = await temporaryFolder(page, 'settings-source');
  const destination = await temporaryFolder(page, 'settings-destination');
  for (const [folder, content] of [
    [source, 'source'],
    [destination, 'destination'],
  ]) {
    await folder.evaluate(async (handle, text) => {
      const file = await handle.getFileHandle('same.txt', { create: true });
      const writable = await file.createWritable();
      await writable.write(text);
      await writable.close();
      await handle.getDirectoryHandle('subfolder', { create: true });
    }, content);
  }
  await selectFolder(left, source, 'settings-source');
  await selectFolder(right, destination, 'settings-destination');
  for (const name of ['subfolder', 'same.txt']) {
    await fileRow(left, name).click({ button: 'right' });
    await expect(left.getByRole('menu')).toBeVisible();
    await page.locator('.brand').click();
    await expect(left.getByRole('menu')).toBeHidden();
  }
  console.log('PASS: outside click dismisses folder and file menus');

  const openSettings = async () => {
    await page.locator('header').getByRole('button', { name: 'Settings' }).click();
    return page.getByRole('dialog', { name: 'Settings' });
  };
  const dialog = await openSettings();
  await dialog.getByRole('button', { name: 'Workspace' }).click();
  await dialog.getByRole('checkbox', { name: /Remember tabs and paths/ }).uncheck();
  await dialog.getByRole('checkbox', { name: /Confirm before closing tabs/ }).check();
  await dialog.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  const copy = dialog.getByRole('button', { name: 'F5', exact: true });
  await copy.click();
  await page.keyboard.press('F9');
  await dialog.getByRole('button', { name: 'Transfers' }).click();
  await dialog
    .getByRole('combobox', { name: 'When an item already exists' })
    .selectOption('rename');
  const upload = dialog.getByRole('spinbutton', { name: /Upload: concurrent blocks/ });
  await upload.fill('129');
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeDisabled();
  await upload.fill('7');
  await dialog.getByRole('spinbutton', { name: /Download: concurrent blocks/ }).fill('9');
  await dialog.getByRole('button', { name: 'Done' }).click();

  await fileRow(left, 'same.txt').click();
  await page.keyboard.press('F9');
  const transfer = page.getByTestId('web-transfer-row');
  await expect(transfer).toHaveCount(1);
  await checkTransfer(transfer);
  for (const [name, expected] of [
    ['same.txt', 'destination'],
    ['same (1).txt', 'source'],
  ]) {
    assert.equal(
      await destination.evaluate(
        async (folder, filename) => (await (await folder.getFileHandle(filename)).getFile()).text(),
        name,
      ),
      expected,
    );
  }

  await fileRow(left, 'subfolder').dblclick();
  await expect(left.locator('input[name=path]')).toHaveValue('/subfolder');
  await page.reload();
  await expect(left.locator('input[name=path]')).toHaveValue('/');
  await expect(fileRow(left, 'same.txt')).toBeVisible();

  const confirmation = page.waitForEvent('dialog').then(async (prompt) => {
    await prompt.dismiss();
    assert.match(prompt.message(), /Close this tab/u);
  });
  await left.getByRole('button', { name: 'Close tab', exact: true }).click();
  await confirmation;
  await expect(fileRow(left, 'same.txt')).toBeVisible();
  const reopened = await openSettings();
  await reopened.getByRole('button', { name: 'Transfers' }).click();
  await expect(reopened.getByRole('spinbutton', { name: /Upload: concurrent blocks/ })).toHaveValue(
    '7',
  );
  await expect(
    reopened.getByRole('spinbutton', { name: /Download: concurrent blocks/ }),
  ).toHaveValue('9');
  await expect(reopened.getByRole('combobox', { name: 'When an item already exists' })).toHaveValue(
    'rename',
  );
  await reopened.getByRole('button', { name: 'Defaults', exact: true }).click();
  await expect(reopened.getByRole('spinbutton', { name: /Upload: concurrent blocks/ })).toHaveValue(
    '64',
  );
  await expect(
    reopened.getByRole('spinbutton', { name: /Download: concurrent blocks/ }),
  ).toHaveValue('32');
  console.log(
    'PASS: shortcut, conflict policy, tab confirmation, folder restoration and persisted SFTP settings',
  );

  const russian = await browser.newPage({ locale: 'ru-RU' });
  await russian.goto('http://127.0.0.1:' + port);
  await russian.locator('header').getByRole('button', { name: 'Настройки', exact: true }).click();
  const russianSettings = russian.getByRole('dialog', { name: 'Настройки' });
  await russianSettings.getByRole('button', { name: 'Передачи', exact: true }).click();
  await expect(
    russianSettings.getByRole('button', { name: 'По умолчанию', exact: true }),
  ).toBeVisible();
  await expect(russianSettings.getByText(/По умолчанию используются 64.*32/u)).toBeVisible();
  console.log('PASS: Russian defaults button and hint');
} finally {
  await browser.close();
}
