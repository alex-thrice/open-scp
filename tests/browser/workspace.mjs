/* global window, navigator */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';

export async function droppedFolder(page, folder) {
  const state = await page.evaluateHandle(() => {
    const picker = { folder: null, error: null };
    for (const type of ['dragenter', 'dragover']) {
      window.addEventListener(type, (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      });
    }
    window.addEventListener(
      'drop',
      async (event) => {
        event.preventDefault();
        try {
          const item = Array.from(event.dataTransfer.items).find((item) => item.kind === 'file');
          picker.folder = await item.getAsFileSystemHandle();
        } catch (error) {
          picker.error = String(error);
        }
      },
      { once: true },
    );
    return picker;
  });
  const session = await page.context().newCDPSession(page);
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await session.send('Input.dispatchDragEvent', {
        type,
        x: 15,
        y: 20,
        data: {
          items: [{ mimeType: 'text/plain', data: 'Folder' }],
          files: [folder],
          dragOperationsMask: 1,
        },
      });
    }
    await expect
      .poll(() => state.evaluate((picker) => picker.folder?.name ?? picker.error))
      .toBe(basename(folder));
  } finally {
    await session.detach();
  }
  return state.getProperty('folder');
}

export const temporaryFolder = (page, name) =>
  page.evaluateHandle(async (name) => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(name, { create: true });
  }, name);

const connectionsName = /^(Подключения|Connections)$/u;
const computerName = /^(Этот компьютер|This computer)$/u;
const desktopName = /^(Подключить Desktop|Connect Desktop)$/u;
const importName = /^(Импорт из JSON|Import from JSON)$/u;

const sourceButton = (panel, name) =>
  panel
    .getByRole('group', { name: /^(Источник панели|Pane source)$/u })
    .getByRole('button', { name });

async function showPaneSource(panel, name, action) {
  const source = sourceButton(panel, name);
  await expect(source.or(action).first()).toBeVisible();
  if ((await source.isVisible()) && (await source.getAttribute('aria-pressed')) !== 'true') {
    await source.click();
  }
}

export async function selectFolder(panel, handle, name) {
  const page = panel.page();
  if (handle)
    await page.evaluate((folder) => {
      window.showDirectoryPicker = async () => folder;
    }, handle);
  const choose = panel.getByRole('button', {
    name: /^(Choose (another )?folder|Выбрать (другую )?папку)$/u,
  });
  await showPaneSource(panel, computerName, choose);
  await choose.click();
  await expect(panel.locator('.source-label')).toHaveText(name, {
    timeout: handle ? 12000 : 120000,
  });
  await expect(panel.getByRole('grid')).toBeVisible();
}

function jsonArchive(profile, kind) {
  const login =
    kind === 'sftp' || kind === 'scp'
      ? { authMode: 'password', privateKeyPath: '' }
      : kind === 'webdav'
        ? { authMode: 'password' }
        : {};
  const archive = {
    version: 1,
    folders: ['Fixture'],
    profiles: [
      {
        kind,
        group: 'Fixture',
        profile: { ...profile, id: null, ...login },
      },
    ],
  };
  return {
    name: 'profiles.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  };
}

function sqliteSnapshot(profile, kind, language) {
  const dir = mkdtempSync(join(tmpdir(), 'openscp-connection-'));
  const file = join(dir, 'settings.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA user_version = 4;
      CREATE TABLE profiles (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE credentials (id TEXT PRIMARY KEY, profile_id TEXT, ciphertext BLOB);
    `);
    if (language) db.prepare("INSERT INTO settings VALUES ('language', ?)").run(language);
    const id = randomUUID();
    const secret = { id: randomUUID(), storage: 'safe-storage' };
    db.prepare('INSERT INTO profiles VALUES (?, ?)').run(
      id,
      JSON.stringify({
        ...profile,
        kind,
        id,
        ...(kind === 's3' ? { secret } : { authentication: { method: 'password', secret } }),
      }),
    );
    db.prepare('INSERT INTO credentials VALUES (?, ?, ?)').run(
      secret.id,
      id,
      Buffer.from(randomUUID()),
    );
    return {
      name: 'settings.sqlite',
      mimeType: 'application/vnd.sqlite3',
      buffer: readFileSync(file),
    };
  } finally {
    db.close();
    unlinkSync(file);
    rmdirSync(dir);
  }
}

export async function openConnections(page) {
  const header = page.locator('header.toolbar');
  await expect(header.getByRole('button', { name: importName })).toHaveCount(0);
  await expect(header.getByRole('button', { name: desktopName })).toHaveCount(0);
  await expect(
    header.getByRole('button', { name: /^(Обновить снимок|Update snapshot)$/u }),
  ).toHaveCount(0);
  await header.getByRole('button', { name: connectionsName }).click();
  const dialog = page.getByRole('dialog', { name: connectionsName });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: importName })).toBeEnabled();
  return dialog;
}

export async function closeConnections(page) {
  await expect(page.getByRole('dialog', { name: connectionsName })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
}

export async function disconnectSession(panel, sessionId) {
  const page = panel.page();
  const name = /^(Отключить|Disconnect)$/u;
  await expect(panel.getByRole('button', { name })).toHaveCount(0);
  await panel.locator('.source-state').click();
  const dialog = await openConnections(page);
  const [response] = await Promise.all([
    page.waitForResponse('**/api/remote/disconnect'),
    dialog.getByRole('button', { name }).click(),
  ]);
  assert.equal(await response.request().headerValue('X-OpenSCP-Session'), sessionId);
  assert(response.ok(), 'The gateway failed to disconnect');
  await closeConnections(page);
  await expect(panel.getByRole('grid')).toBeHidden();
}

export async function importProfile(
  page,
  source,
  profile,
  kind = 'sftp',
  { expectShortcut = true, snapshotLanguage = 'ru' } = {},
) {
  const library = await openConnections(page);
  const isJson = source === 'JSON';
  const desktop = page.getByRole('dialog', { name: desktopName });
  if (!isJson) await library.getByRole('button', { name: desktopName }).click();
  const action = isJson
    ? library.getByRole('button', { name: importName })
    : desktop.getByRole('button', { name: /^(Открыть снимок SQLite|Open SQLite snapshot)$/u });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), action.click()]);
  await chooser.setFiles(
    isJson ? jsonArchive(profile, kind) : sqliteSnapshot(profile, kind, snapshotLanguage),
  );
  await expect(desktop).toBeHidden();
  await expect(library.getByRole('button', { name: profile.name, exact: true })).toBeVisible();
  await closeConnections(page);
  if (expectShortcut) {
    await expect(
      page.getByTestId('right-panel').getByRole('button', { name: profile.name, exact: true }),
    ).toBeVisible();
  }
}

export const fileRow = (panel, name) =>
  panel.getByTestId('file-row').filter({ has: panel.page().getByText(name, { exact: true }) });

export async function startCopy(panel, names, move = false) {
  const page = panel.page();
  const rows = page.getByTestId('web-transfer-row');
  const before = await rows.count();
  for (const [index, name] of names.entries()) {
    const row = fileRow(panel, name);
    await row.click({ modifiers: index === 0 ? [] : ['Control'] });
    await expect(row).toHaveAttribute('aria-selected', 'true');
  }
  if (move) await panel.locator('.command-move').click();
  else {
    await expect(panel.locator('.command-copy')).toBeEnabled();
    await page.keyboard.press('F5');
  }
  await expect(rows).toHaveCount(before + 1);
  return rows.last();
}

export async function checkTransfer(row, state = 'completed') {
  await expect(row).toHaveAttribute('data-state', state, { timeout: 30000 });
}

export async function connectProfile(panel, profile, password, fingerprint) {
  const page = panel.page();
  const row = panel.locator('.profile-row').filter({
    has: page.getByRole('button', { name: profile.name, exact: true }),
  });
  const connect = row.locator('.profile-connect');
  await showPaneSource(panel, connectionsName, connect);
  await connect.click();
  return enterCredentials(panel, profile, password, fingerprint);
}

export async function checkHostKey(dialog, fingerprint, trusted) {
  await expect(dialog.getByText(fingerprint, { exact: true })).toBeVisible();
  if (trusted === undefined) return;
  const confirm = dialog.getByRole('button', {
    name: /^(Trust this key and connect|Доверять ключу и подключиться)$/u,
  });
  const connect = dialog.getByRole('button', { name: /^(Connect|Подключиться)$/u });
  if (trusted) {
    await expect(dialog).not.toContainText(/Unknown server key|Неизвестный ключ сервера/u);
    await expect(dialog).toContainText(/Trusted SSH key|Доверенный ключ SSH/u);
    await expect(confirm).toHaveCount(0);
    await expect(connect).toBeVisible();
  } else {
    await expect(dialog).toContainText(/Unknown server key|Неизвестный ключ сервера/u);
    await expect(connect).toHaveCount(0);
    await expect(confirm).toBeVisible();
  }
}

export async function enterCredentials(panel, profile, password, fingerprint) {
  const page = panel.page();
  const field = profile.accessKeyId ? 'secretAccessKey' : 'password';
  const dialog = page
    .getByRole('dialog')
    .filter({ has: page.locator('input[name="' + field + '"]') });
  if (fingerprint) await checkHostKey(dialog, fingerprint);
  await expect(dialog.locator('input[name="save"]')).toHaveCount(0);
  if (profile.accessKeyId)
    await expect(dialog.locator('input[name="accessKeyId"]')).toHaveValue(profile.accessKeyId);
  if (profile.port === 21210) await expect(dialog.locator('p.inline-error')).toBeVisible();
  const input = dialog.locator('input[name="' + field + '"]');
  await expect(input).toHaveValue('');
  await input.fill(password);
  const [reply] = await Promise.all([
    page.waitForResponse(/\/api\/(?:remote|sftp)\/connect$/u),
    dialog.locator('form button.primary').click(),
  ]);
  const body = await reply.json();
  assert(reply.ok(), 'Connection failed: ' + (body.messageKey ?? body.error ?? reply.status()));
  await expect(dialog).toBeHidden();
  await expect(panel.getByRole('grid')).toBeVisible();
  return body;
}

export const browserFiles = (folder) =>
  folder.evaluate(async (root) => {
    const entries = {};
    const scan = async (directory, prefix) => {
      for await (const handle of directory.values()) {
        const path = prefix + handle.name;
        if (handle.kind === 'directory') {
          entries[path] = null;
          await scan(handle, path + '/');
        } else {
          const file = await handle.getFile();
          const hash = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
          entries[path] = {
            size: file.size,
            hash: Array.from(new Uint8Array(hash), (byte) =>
              byte.toString(16).padStart(2, '0'),
            ).join(''),
          };
        }
      }
    };
    await scan(root, '');
    return entries;
  });
