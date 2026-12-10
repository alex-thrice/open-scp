import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import { URL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import ssh2 from 'ssh2';
import { fixturePassword, openSshFixture } from './openssh.mjs';
import { connectProfile, importProfile } from './workspace.mjs';

const port = Number(process.argv[2] ?? 8788);
assert(Number.isInteger(port) && port > 0 && port < 65536);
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
const stats = { logins: 0, shells: 0, closed: 0, pty: 0, resized: 0, input: '', probes: [] };
const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
  clients.add(client);
  client.on('close', () => clients.delete(client));
  client.on('error', () => undefined);
  client.on('authentication', (context) => {
    if (context.method === 'password' && context.password === password) {
      stats.logins++;
      context.accept();
    } else context.reject(['password']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept();
      session.on('sftp', (accept) => {
        const channel = accept();
        channel.on('OPENDIR', (request) => channel.handle(request, Buffer.from('directory')));
        channel.on('READDIR', (request) =>
          channel.status(request, ssh2.utils.sftp.STATUS_CODE.EOF),
        );
        channel.on('CLOSE', (request) => channel.status(request, ssh2.utils.sftp.STATUS_CODE.OK));
      });
      session.on('pty', (accept, _reject, size) => {
        if (size.rows > 0 && size.cols > 0) stats.pty++;
        accept?.();
      });
      session.on('window-change', (accept, _reject, size) => {
        if (size.rows > 0 && size.cols > 0) stats.resized++;
        accept?.();
      });
      session.on('exec', (_accept, reject, { command }) => {
        stats.probes.push(command);
        reject();
      });
      session.on('shell', (accept) => {
        const shell = accept();
        stats.shells++;
        shell.once('close', () => stats.closed++);
        shell.write('OpenSCP fixture ready\r\n');
        shell.on('data', (data) => {
          stats.input += data.toString('utf8');
          if (stats.input.includes('client-check\r')) shell.write('fixture response\r\n');
        });
      });
    });
  });
});

async function navigate(panel, directory) {
  const path = panel.locator('input[name=path]');
  await path.fill(directory);
  await Promise.all([
    panel
      .page()
      .waitForResponse(
        (response) =>
          new URL(response.url()).searchParams.get('path') === directory && response.ok(),
      ),
    path.press('Enter'),
  ]);
  await expect(panel.getByRole('grid')).toBeVisible();
}

async function checkOpenSsh(browser, baseProfile) {
  const fixture = await openSshFixture();
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 900 } });
  try {
    const name = "Папка O'Neil & $HOME;";
    await fixture.mkdir(name);
    const directory = fixture.path + '/' + name;
    const profile = {
      ...baseProfile,
      port: 22222,
      name: 'OpenSSH PTY',
      initialDirectory: fixture.path,
    };
    await page.goto('http://127.0.0.1:' + port);
    await importProfile(page, 'JSON', profile);
    const panel = page.getByTestId('right-panel');
    await connectProfile(panel, profile, fixturePassword, fixture.fingerprint);
    await navigate(panel, directory);
    const dialog = page.getByRole('dialog', { name: 'SSH terminal · ' + profile.name });
    await panel.getByRole('button', { name: 'Open terminal', exact: true }).click();
    await expect(dialog.getByText('Connected over SSH')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /Insert cd/u })).toHaveCount(0);
    // Проверяем реальную рабочую папку только на одноразовом стенде с проверенным маркером.
    await page.keyboard.type(`printf 'CWD<%s>\\n' "$(pwd -P)"`);
    await page.keyboard.press('Enter');
    const screen = dialog.locator('.xterm-screen');
    await expect
      .poll(async () => (await screen.textContent()).replaceAll('\u00a0', ' '))
      .toContain('CWD<' + directory + '>');
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    console.log(
      'PASS: OpenSSH starts in the selected directory with Unicode and shell metacharacters',
    );
  } finally {
    await page.close();
    await fixture.close();
  }
}

let browser;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:' + port);
  const profile = {
    host: port === 8080 ? '127.0.0.1' : 'host.docker.internal',
    port: server.address().port,
    username: 'fixture',
    initialDirectory: '/',
    name: 'SFTP Terminal Fixture',
    timeout: 10000,
    keepalive: 10000,
  };
  await importProfile(page, 'JSON', profile);
  const right = page.getByTestId('right-panel');
  await connectProfile(right, profile, password, fingerprint);
  const directory = "/srv/it's here";
  await navigate(right, directory);
  const openButton = right.getByRole('button', { name: 'Open terminal', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SSH terminal · ' + profile.name });
  await openButton.click();
  const screen = dialog.locator('.xterm-screen');
  await expect(screen).toContainText('OpenSCP fixture ready');
  await expect(dialog.getByRole('button', { name: /Insert cd/u })).toHaveCount(0);
  assert.equal(stats.probes.length, 1);
  assert(!stats.probes[0].includes(directory));
  assert.equal(stats.input, '');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.keyboard.type('client-check');
  await page.keyboard.press('Enter');
  await expect(screen).toContainText('fixture response');
  await page.setViewportSize({ width: 800, height: 720 });
  await expect.poll(() => stats.resized).toBeGreaterThan(0);
  assert.equal(stats.logins, 1);
  assert.equal(stats.shells, 1);
  assert.equal(stats.pty, 1);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect.poll(() => stats.closed).toBe(1);
  await right.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(right.getByRole('grid')).toBeVisible();
  await openButton.click();
  await expect(screen).toContainText('OpenSCP fixture ready');
  assert.equal(stats.logins, 1);
  assert.equal(stats.shells, 2);
  console.log(
    'PASS: unsupported SSH servers get a plain shell without injected input, with resize and close',
  );
  if (process.argv.includes('--openssh')) await checkOpenSsh(browser, profile);
} finally {
  await browser?.close();
  for (const client of clients) client.end();
  await new Promise((resolve) => server.close(resolve));
}
