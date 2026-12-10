import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import {
  fixtureMailruPassword,
  fixtureMailruUsername,
  startWebDavFixture,
} from '../fixtures/webdav-fixture';
import { nativeKeyringLaunchOptions } from './electron-launch';
import { copySelection, finishProfile, newConnection, openConnection } from './workspace-ui';

test('a Nextcloud website URL opens the personal WebDAV folder for password transfers', async () => {
  test.setTimeout(90000);
  const fixture = await startWebDavFixture();
  const testRoot = await mkdtemp(join(tmpdir(), 'openscp-webdav-ui-'));
  const userData = join(testRoot, 'settings');
  const localRoot = join(testRoot, 'files');
  const davRoot = '/remote.php/dav/files/uid-42';
  const name = 'report #42.txt';
  const content = 'WebDAV round trip.';
  let application: ElectronApplication | undefined;
  try {
    fixture.overrides.set('PROPFIND /', { status: 405 });
    fixture.overrides.set('GET /ocs/v1.php/cloud/user', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ocs: { meta: { status: 'ok' }, data: { id: 'uid-42' } } }),
    });
    fixture.entries.set(davRoot, { kind: 'directory', content: Buffer.alloc(0) });
    await mkdir(join(localRoot, 'downloads'), { recursive: true });
    await writeFile(join(localRoot, name), content);
    application = await electron.launch({
      ...nativeKeyringLaunchOptions(),
      args: [
        '--disable-gpu',
        '--in-process-gpu',
        '--no-sandbox',
        '--user-data-dir=' + userData,
        resolve('out/main/index.js'),
      ],
      env: {
        ...process.env,
        OPENSCP_DISABLE_HARDWARE_ACCELERATION: '1',
        OPENSCP_LOCAL_ROOT: localRoot,
        OPENSCP_WEBDAV_FIXTURE: '1',
        OPENSCP_TEST_WEBDAV_ENDPOINT: fixture.endpoint,
      },
    });
    const window = await application.firstWindow();
    const form = await newConnection(window, 'webdav');
    await form.getByLabel('Profile name').fill('Office DAV');
    await form.getByLabel('Authentication').selectOption('password');
    await form.getByLabel('WebDAV URL').fill('https://cloud.example.test/');
    await form.getByRole('textbox', { name: 'Username', exact: true }).fill(fixtureMailruUsername);
    await form.getByLabel('Password', { exact: true }).fill(fixtureMailruPassword);
    await form.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(form.getByRole('status')).toHaveText(
      'Connection successful. The initial location is accessible.',
    );
    await finishProfile(window, form);
    await openConnection(window, 'right', 'Office DAV');
    const remote = window.getByTestId('right-panel');
    const local = window.getByTestId('left-panel');
    await expect(remote.getByLabel('Current path')).toHaveValue('/');
    await local.getByRole('row', { name, exact: true }).click();
    await copySelection(window, local);
    await expect(window.getByText(/^Completed ·/u)).toHaveCount(1);
    expect(fixture.entries.get(davRoot + '/' + name)?.content.toString()).toBe(content);
    await remote.getByRole('button', { name: 'Refresh', exact: true }).click();
    await remote.getByRole('row', { name, exact: true }).click();
    await local.getByRole('row', { name: 'Open downloads' }).dblclick();
    await copySelection(window, remote);
    await expect(window.getByText(/^Completed ·/u)).toHaveCount(2);
    expect(await readFile(join(localRoot, 'downloads', name), 'utf8')).toBe(content);
  } finally {
    await application?.close();
    await fixture.close();
    await rm(testRoot, { recursive: true, force: true });
  }
});
