/* global window, indexedDB, FileSystemDirectoryHandle, Event, navigator */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { closeConnections, droppedFolder, openConnections } from './workspace.mjs';

const port = Number(process.argv[2] ?? 8787);
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Expected a valid local port');
const origin = 'http://127.0.0.1:' + port;
const checkout = fileURLToPath(new URL('../../', import.meta.url));
const folder = mkdtempSync(join(checkout, 'openscp-browser-check-'));
const databasePath = join(folder, 'settings.sqlite');
const snapshotFolder = mkdtempSync(join(tmpdir(), 'openscp-snapshot-'));
const snapshotPath = join(snapshotFolder, 'settings.sqlite');
const hash = (path = databasePath) => createHash('sha256').update(readFileSync(path)).digest('hex');
const initialName = 'Desktop Alpha';
const updatedName = 'Desktop Beta';
const snapshotName = 'Обновлённый снимок';
const importedName = 'JSON Gamma';
const desktopId = randomUUID();
const secretId = randomUUID();
const desktopHost = 'desktop-only.example.test';
const privateMarker = 'not-for-export-' + randomUUID();
const appearance = { theme: 'dark', density: 'compact', showHidden: true };
const cloud = { id: null, name: 'Excluded profile', initialDirectory: '/', timeout: 20000 };
const archive = {
  version: 1,
  folders: ['Local'],
  profiles: [
    {
      kind: 'sftp',
      group: 'Local',
      profile: {
        id: null,
        name: importedName,
        host: 'json-only.example.test',
        port: 22,
        username: 'json-reader',
        authMode: 'password',
        privateKeyPath: '',
        initialDirectory: '/',
        timeout: 20000,
        keepalive: 10000,
      },
    },
    { kind: 'google', group: '', profile: { ...cloud, remote: 'google' } },
    { kind: 'icloud', group: '', profile: { ...cloud, remote: 'icloud' } },
    { kind: 'mailru', group: '', profile: { ...cloud, username: 'reader@example.test' } },
    { kind: 'yandex', group: '', profile: cloud },
  ],
};

function writeFixture(language, name) {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      PRAGMA user_version = 4;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, profile_id TEXT, ciphertext BLOB);
    `);
    const setting = database.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
    setting.run('language', language);
    setting.run('appearance', JSON.stringify(appearance));
    setting.run('group:' + desktopId, 'Desktop');
    setting.run('editor-path', privateMarker);
    database
      .prepare('INSERT OR REPLACE INTO credentials VALUES (?, ?, ?)')
      .run(secretId, desktopId, Buffer.from(privateMarker));
    database.prepare('INSERT OR REPLACE INTO profiles VALUES (?, ?)').run(
      desktopId,
      JSON.stringify({
        id: desktopId,
        kind: 'sftp',
        name,
        host: desktopHost,
        port: 2222,
        username: 'desktop-reader',
        authentication: {
          method: 'password',
          secret: { id: secretId, storage: 'safe-storage' },
        },
      }),
    );
    database.exec('COMMIT');
  } finally {
    database.close();
  }
  return hash();
}

async function installPicker(page) {
  const directory = await droppedFolder(page, folder);
  return page.evaluateHandle((folder) => {
    const state = { modes: [] };
    window.showDirectoryPicker = async (options) => {
      state.modes.push(options?.mode);
      return folder;
    };
    return state;
  }, directory);
}

async function checkStorage(page, connected, names, snapshot = null) {
  const read = () =>
    page.evaluate(
      async ({ markers, secrets }) => {
        const database = await new Promise((resolve, reject) => {
          const request = indexedDB.open('openscp');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          const store = database.transaction('workspace').objectStore('workspace');
          const get = (key) =>
            new Promise((resolve, reject) => {
              const request = store.get(key);
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
          const [handle, preferences, snapshot] = await Promise.all([
            get('desktopDatabase'),
            get('preferences'),
            get('desktopSnapshot'),
          ]);
          const saved = JSON.stringify(preferences ?? {});
          const serialized = JSON.stringify(snapshot ?? {});
          return {
            folder:
              handle == null ? null : [handle instanceof FileSystemDirectoryHandle, handle.name],
            profiles: (preferences?.profiles ?? []).map((profile) => profile.name),
            snapshot,
            leaked:
              markers.some((marker) => saved.includes(marker)) ||
              secrets.some((marker) => saved.includes(marker) || serialized.includes(marker)),
          };
        } finally {
          database.close();
        }
      },
      {
        markers: [initialName, updatedName, snapshotName, desktopHost],
        secrets: [desktopId, secretId, privateMarker],
      },
    );
  await expect.poll(read).toEqual({
    folder: connected ? [true, basename(folder)] : null,
    profiles: names,
    snapshot: snapshot ?? undefined,
    leaked: false,
  });
}

function expectedSnapshot(name) {
  return {
    language: 'ru',
    appearance,
    skipped: 0,
    passwordRequired: 0,
    profiles: [
      {
        id: expect.any(String),
        kind: 'sftp',
        name,
        host: desktopHost,
        port: 2222,
        username: 'desktop-reader',
        group: 'Desktop',
        initialDirectory: '/',
        timeout: 20000,
        keepalive: 10000,
      },
    ],
  };
}

async function chooseImport(container, label, file) {
  const page = container.page();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    container.getByRole('button', { name: label, exact: true }).click(),
  ]);
  assert.equal(await chooser.element().getAttribute('type'), 'file');
  await chooser.setFiles(file);
}

async function checkSnapshot(page, name) {
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.locator('footer [role="status"]')).toHaveText(
    'Снимок Desktop · Профилей: 1 · Пропущено: 0',
  );
  await checkAppearance(page, 'ru');
  await checkStorage(page, false, [importedName], expectedSnapshot(name));
  await checkProfiles(page, [name, importedName], 'snapshot');
}

async function checkAppearance(page, language) {
  await expect(page.locator('html')).toHaveAttribute('lang', language, { timeout: 15000 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('main')).toHaveAttribute('data-density', 'compact');
}

async function checkProfiles(page, expected, desktop = 'folder') {
  const checkRows = async (container, checkActions) => {
    const rows = container.locator('.profile-row');
    await expect(rows).toHaveCount(expected.length);
    for (const name of expected) {
      const profile = page.getByRole('button', { name, exact: true });
      const row = rows.filter({ has: profile });
      const title = row.locator('button.profile-name');
      await expect(title).toBeVisible();
      await expect(title).toHaveAttribute('aria-label', name);
      await expect(title).toContainText(name);
      await expect(row.locator('button.profile-connect')).toBeVisible();
      await expect(row.locator('button.profile-connect')).toBeEnabled();
      if (!checkActions) continue;

      const group = container.locator('details.profile-group').filter({ has: profile });
      await expect(group.locator('summary > span')).toHaveText(
        name === importedName
          ? /^(В браузере|In this browser) \/ Local$/u
          : 'OpenSCP Desktop / Desktop',
      );
      await expect(row.locator('button.icon-button.accent')).toBeVisible();
      const edit = row.locator('button.icon-button:not(.accent):not(.danger)');
      const remove = row.locator('button.icon-button.danger');
      if (name === importedName) {
        await expect(edit).toBeVisible();
        await expect(remove).toBeVisible();
      } else {
        await expect(edit).toHaveCount(0);
        await expect(remove).toHaveCount(0);
      }
    }
  };

  await expect(page.getByRole('dialog')).toBeHidden();
  await checkRows(page.getByTestId('right-panel'), false);
  const dialog = await openConnections(page);
  const detach = dialog.getByRole('button', { name: /^(Отключить Desktop|Disconnect Desktop)$/u });
  if (desktop === 'none') {
    await expect(detach).toHaveCount(0);
    await expect(
      dialog.getByRole('button', { name: /^(Подключить Desktop|Connect Desktop)$/u }),
    ).toBeEnabled();
  } else {
    await expect(detach).toBeEnabled();
    const name =
      desktop === 'snapshot'
        ? /^(Обновить снимок|Update snapshot)$/u
        : /^(Обновить из Desktop|Refresh Desktop)$/u;
    await expect(dialog.getByRole('button', { name })).toBeEnabled();
  }
  await checkRows(dialog, true);
  await closeConnections(page);
}

async function disconnectDesktop(page) {
  const library = await openConnections(page);
  await library.getByRole('button', { name: 'Отключить Desktop', exact: true }).click();
  await checkStorage(page, false, [importedName]);
  await expect(library.locator('.profile-row')).toHaveCount(1);
  await closeConnections(page);
  await checkProfiles(page, [importedName], 'none');
  await page.reload();
  await checkProfiles(page, [importedName], 'none');
  await checkStorage(page, false, [importedName]);
}

async function verifyMigration(browser) {
  const page = await browser.newPage({ locale: 'ru-RU', serviceWorkers: 'block' });
  try {
    const common = {
      username: 'legacy',
      host: 'migration.example.test',
      port: 22,
      initialDirectory: '/previous',
      timeout: 21000,
      keepalive: 11000,
    };
    const browserProfile = { ...common, id: randomUUID(), group: 'Local', name: importedName };
    const desktopProfile = { ...common, id: randomUUID(), group: 'Desktop', name: initialName };
    const seed = origin + '/legacy-storage';
    await page.route(seed, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>v1</title>' }),
    );
    await page.goto(seed);
    await page.evaluate(
      async ({ browserProfile, desktopProfile, appearance }) => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle('legacy-folder', { create: true });
        const database = await new Promise((resolve, reject) => {
          const request = indexedDB.open('openscp', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('workspace');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const transaction = database.transaction('workspace', 'readwrite');
        const store = transaction.objectStore('workspace');
        store.put(
          { profiles: [browserProfile], language: 'ru', appearance, folders: ['Local'] },
          'preferences',
        );
        store.put(
          { profiles: [desktopProfile], skipped: 0, passwordRequired: 0 },
          'desktopSnapshot',
        );
        store.put({ root, path: '/' }, 'left');
        await new Promise((resolve, reject) => {
          transaction.oncomplete = resolve;
          transaction.onerror = () => reject(transaction.error);
        });
        database.close();
      },
      { browserProfile, desktopProfile, appearance },
    );
    await page.goto(origin);
    await checkAppearance(page, 'ru');
    await checkProfiles(page, [initialName, importedName], 'snapshot');
    await expect(page.getByTestId('left-panel').locator('.source-label')).toHaveText(
      'legacy-folder',
    );
    const saved = await page.evaluate(async () => {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open('openscp');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const store = database.transaction('workspace').objectStore('workspace');
        return await Promise.all(
          ['preferences', 'desktopSnapshot'].map(
            (key) =>
              new Promise((resolve, reject) => {
                const request = store.get(key);
                request.onsuccess = () => resolve(request.result.profiles);
                request.onerror = () => reject(request.error);
              }),
          ),
        );
      } finally {
        database.close();
      }
    });
    assert.deepEqual(saved, [
      [{ ...browserProfile, kind: 'sftp' }],
      [{ ...desktopProfile, kind: 'sftp' }],
    ]);
    console.log('PASS: migrated both legacy SFTP libraries, settings and folder handle');
  } finally {
    await page.close();
  }
}

let browser;
try {
  const originalHash = writeFixture('en', initialName);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    locale: 'ru-RU',
    colorScheme: 'light',
    serviceWorkers: 'block',
  });
  const violations = [];
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== origin ||
      url.search ||
      request.method() !== 'GET' ||
      request.postDataBuffer() !== null ||
      !/^\/(?:index\.html|favicon\.ico|assets\/[\w.-]+\.(?:js|css|png|svg|wasm|woff2?))?$/u.test(
        url.pathname,
      )
    ) {
      violations.push(request.method() + ' ' + url.href);
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await context.routeWebSocket('**/*', (socket) => {
    violations.push('WebSocket ' + socket.url());
    return socket.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => violations.push(String(error)));
  await page.goto(origin);
  await expect(page.locator('header').getByRole('button', { name: 'Подключения' })).toBeVisible();
  const picker = await installPicker(page);
  const library = await openConnections(page);
  const desktop = page.getByRole('dialog', { name: 'Подключить Desktop', exact: true });
  await library.getByRole('button', { name: 'Подключить Desktop', exact: true }).click();
  const platform = desktop.getByRole('combobox', { name: 'Операционная система' });
  const expected = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
  if (expected) await expect(platform).toHaveValue(expected);
  for (const [system, path, hint] of [
    ['windows', '%APPDATA%\\OpenSCP\\settings.sqlite', 'Имя файла'],
    ['linux', '~/.config/OpenSCP/settings.sqlite', 'XDG_CONFIG_HOME'],
    ['macos', '~/Library/Application Support/OpenSCP/settings.sqlite', 'Cmd+Shift+G'],
  ]) {
    await platform.selectOption(system);
    await expect(desktop.locator('.web-desktop-path')).toContainText(path);
    await expect(desktop).toContainText(hint);
    await expect(desktop).toContainText('Импорт из JSON');
    await expect(desktop.getByRole('button', { name: 'Открыть снимок SQLite' })).toBeEnabled();
  }
  if (expected) await platform.selectOption(expected);
  assert.deepEqual(await picker.evaluate((state) => state.modes), []);
  console.log('PASS: browser OS detection and Windows, Linux and macOS paths without file access');
  await desktop.locator('details.web-auto-link summary').click();
  await desktop.getByRole('button', { name: 'Выбрать папку OpenSCP', exact: true }).click();
  await checkAppearance(page, 'en');
  assert.deepEqual(await picker.evaluate((state) => state.modes), ['read']);
  await checkStorage(page, true, []);
  await closeConnections(page);
  await checkProfiles(page, [initialName]);
  assert.equal(hash(), originalHash, 'Desktop database changed during the initial read');
  console.log('PASS: read-only native folder, language, theme, density and Desktop profile');

  await page.reload();
  await checkAppearance(page, 'en');
  await checkStorage(page, true, []);
  await checkProfiles(page, [initialName]);
  assert.equal(hash(), originalHash, 'Desktop database changed after reload');
  console.log('PASS: reload restored the folder, preferences and profile without the picker stub');

  const changedHash = writeFixture('ru', updatedName);
  assert.notEqual(changedHash, originalHash);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await checkAppearance(page, 'ru');
  await checkProfiles(page, [updatedName]);
  await checkStorage(page, true, []);
  assert.equal(hash(), changedHash, 'Desktop database changed during the refresh');
  console.log('PASS: focus refreshed the updated database and removed the old profile');

  await page.locator('header').getByRole('button', { name: 'Настройки', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Настройки' });
  await settings.getByRole('checkbox', { name: 'Использовать язык Desktop' }).uncheck();
  await expect(
    settings.getByRole('checkbox', { name: 'Использовать оформление Desktop' }),
  ).toBeChecked();
  await settings.getByRole('combobox', { name: 'Язык' }).selectOption('en');
  await settings.getByRole('button', { name: 'Готово' }).click();
  await checkAppearance(page, 'en');
  await page.reload();
  await checkAppearance(page, 'en');
  await page.locator('header').getByRole('button', { name: 'Settings', exact: true }).click();
  const english = page.getByRole('dialog', { name: 'Settings' });
  await english.getByRole('combobox', { name: 'Language' }).selectOption('ru');
  await english.getByRole('checkbox', { name: 'Use Desktop language' }).check();
  await english.getByRole('button', { name: 'Done' }).click();
  await checkAppearance(page, 'ru');
  console.log('PASS: changed and restored the language independently of linked Desktop appearance');

  await openConnections(page);
  await chooseImport(library, 'Импорт из JSON', {
    name: 'synthetic-profiles.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  });
  const summary = library.getByRole('status').filter({ hasText: 'Добавлено профилей' });
  await expect(summary).toContainText(/Добавлено профилей[^0-9]*1.*Пропущено[^0-9]*4/u);
  await checkStorage(page, true, [importedName]);
  await chooseImport(library, 'Импорт из JSON', {
    name: 'same-profiles.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  });
  await expect(summary).toContainText(/Добавлено профилей[^0-9]*0.*Пропущено[^0-9]*4/u);
  await closeConnections(page);
  await checkProfiles(page, [updatedName, importedName]);
  await openConnections(page);
  const [exported] = await Promise.all([
    page.waitForEvent('download'),
    library.getByRole('button', { name: 'Экспорт профилей', exact: true }).click(),
  ]);
  const exportedArchive = JSON.parse(readFileSync(await exported.path(), 'utf8'));
  assert.deepEqual(exportedArchive, { ...archive, profiles: [archive.profiles[0]] });
  await closeConnections(page);
  console.log(
    'PASS: mixed archive skipped all four excluded providers and exported only local profiles',
  );
  await disconnectDesktop(page);
  assert.equal(hash(), changedHash, 'Desktop database changed while disconnecting');
  console.log('PASS: JSON profile persisted after disconnect and reload');

  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'showOpenFilePicker');
    Reflect.deleteProperty(window, 'showDirectoryPicker');
  });
  await page.reload();
  assert.equal(
    await page.evaluate(() => 'showOpenFilePicker' in window || 'showDirectoryPicker' in window),
    false,
    'Native pickers must be unavailable when testing the HTML file input',
  );
  await openConnections(page);
  await library.getByRole('button', { name: 'Подключить Desktop', exact: true }).click();
  await expect(desktop).toBeVisible();
  // В Windows временная папка обычно находится под AppData, где недоступна привязка каталога.
  copyFileSync(databasePath, snapshotPath);
  await chooseImport(desktop, 'Открыть снимок SQLite', snapshotPath);
  await expect(desktop).toBeHidden();
  await closeConnections(page);
  await checkSnapshot(page, updatedName);
  assert.equal(hash(snapshotPath), changedHash, 'Opening a snapshot changed the source database');
  await page.reload();
  await checkSnapshot(page, updatedName);
  console.log(
    'PASS: HTML file input imported a normalized read-only snapshot without native pickers',
  );

  const refreshedHash = writeFixture('ru', snapshotName);
  copyFileSync(databasePath, snapshotPath);
  assert.notEqual(refreshedHash, changedHash);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await checkSnapshot(page, updatedName);
  await openConnections(page);
  await chooseImport(library, 'Обновить снимок', snapshotPath);
  await expect(library.getByRole('button', { name: snapshotName, exact: true })).toBeVisible();
  await closeConnections(page);
  await checkSnapshot(page, snapshotName);
  await openConnections(page);
  await chooseImport(library, 'Обновить снимок', {
    name: 'invalid.sqlite',
    mimeType: 'application/vnd.sqlite3',
    buffer: Buffer.from('Invalid SQLite database'),
  });
  await expect(desktop.getByRole('alert')).toContainText('Не удалось прочитать базу OpenSCP');
  await page.keyboard.press('Escape');
  await expect(desktop).toBeHidden();
  await closeConnections(page);
  await checkSnapshot(page, snapshotName);
  await page.reload();
  await checkSnapshot(page, snapshotName);
  console.log('PASS: manual refresh replaced the profile and an invalid database preserved it');

  await disconnectDesktop(page);
  await context.close();
  assert.equal(
    hash(snapshotPath),
    refreshedHash,
    'Snapshot operations changed the source database',
  );
  assert.deepEqual(violations, [], 'Unexpected network activity or browser exceptions');
  await verifyMigration(browser);
  console.log(
    'PASS: detached the snapshot, retained the JSON profile, hashes intact, static GET only',
  );
} finally {
  await browser?.close();
  rmSync(snapshotPath, { force: true });
  rmdirSync(snapshotFolder);
  rmSync(databasePath, { force: true });
  rmdirSync(folder);
}
