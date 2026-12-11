import assert from 'node:assert/strict';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as upstream } from 'node:http';
import { createServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import process from 'node:process';
import { expect } from '@playwright/test';
import ssh2 from 'ssh2';
import { measureEnterpriseLoad } from './enterprise-load.mjs';
import {
  closeConnections,
  disconnectSession,
  importProfile,
  openConnections,
} from './workspace.mjs';

const { fetch, AbortSignal } = globalThis;
const webPathBase = '/web';
const webUrl = 'https://127.0.0.1:8790' + webPathBase;
const catalog = '/api/v1/admin/catalog';
const catalogPath = '/api/web/enterprise/catalog';
const connectPath = '/api/web/enterprise/connect';

function proxy(tls, port, available = () => true) {
  const sockets = new Set();
  const server = createServer(tls, (request, response) => {
    if (!available()) {
      response.writeHead(503).end();
      request.resume();
      return;
    }
    const backend = upstream(
      {
        host: '127.0.0.1',
        port,
        path: request.url,
        method: request.method,
        headers: request.headers,
      },
      (result) => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      },
    );
    backend.once('error', () => response.destroy());
    response.once('close', () => backend.destroy());
    request.pipe(backend);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return { server, sockets };
}

async function startWeb({ issuer, adminUrl, serviceToken, checkToken }) {
  // Просим точку входа Web занять временный порт.
  const preload = `
import { Server } from 'node:http';
const listen = Server.prototype.listen;
Server.prototype.listen = function(port, ...args) {
  if (port !== 8080) return listen.call(this, port, ...args);
  this.once('listening', () => process.stdout.write('PORT=' + this.address().port + '\\n'));
  return listen.call(this, 0, ...args);
};
`;
  const child = spawn(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'out/web-server/index.mjs'],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        OPENSCP_AUTH_ISSUER: issuer,
        OPENSCP_AUTH_CLIENT_ID: 'openscp-web-public',
        OPENSCP_PUBLIC_URL: webUrl,
        OPENSCP_WEB_STORAGE_SECRET: randomBytes(32).toString('base64url'),
        OPENSCP_ADMIN_URL: adminUrl,
        OPENSCP_ADMIN_SERVICE_TOKEN: serviceToken,
        OPENSCP_ADMIN_CHECK_SERVICE_TOKEN: checkToken,
      },
    },
  );
  let diagnostic = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => (diagnostic += text));
  const port = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      output += text;
      const match = /PORT=(\d+)\n/u.exec(output);
      if (match) resolve(Number(match[1]));
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error('Web exited (' + code + '): ' + diagnostic)));
  });
  return { child, port };
}

async function listen(server, port) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
}

async function close(proxy) {
  if (!proxy?.server.listening) return;
  const closed = new Promise((resolve) => proxy.server.close(resolve));
  for (const socket of proxy.sockets) socket.destroy();
  await closed;
}

async function request(page, path, body, sessionId, verb) {
  return page.evaluate(
    async ({ path, body, sessionId, verb }) => {
      const pathBase =
        globalThis.document.querySelector('meta[name="openscp-path-base"]')?.content ?? '';
      const info = await fetch(pathBase + '/auth/me', {
        headers: { 'X-OpenSCP': '1' },
        signal: AbortSignal.timeout(6000),
      });
      if (!info.ok) return { status: info.status };
      const { sessionVersion } = await info.json();
      const response = await fetch(pathBase + path, {
        method: verb ?? (body === undefined ? 'GET' : 'POST'),
        signal: AbortSignal.timeout(10000),
        headers: {
          'X-OpenSCP': '1',
          'X-OpenSCP-Session-Version': sessionVersion,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(sessionId ? { 'X-OpenSCP-Session': sessionId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    },
    { path, body, sessionId, verb },
  );
}

const corporateLibrary = (dialog) =>
  dialog.getByRole('region', { name: 'Corporate connections', exact: true });
const localLibrary = (dialog) =>
  dialog.getByRole('region', { name: 'Local connections', exact: true });
const connectButton = (section, name) =>
  section.getByRole('button', { name: 'Connect ' + name, exact: true });
const refreshButton = (section) =>
  section.getByRole('button', { name: 'Refresh catalog', exact: true });

async function connectFromLibrary(page, section, profile, expected) {
  const [response] = await Promise.all([
    page.waitForResponse(webUrl + connectPath),
    connectButton(section, profile.name).click(),
  ]);
  assert.equal(response.status(), expected);
  assert.deepEqual(response.request().postDataJSON(), { connectionId: profile.id });
  assert.equal(await response.request().headerValue('Authorization'), null);
  return response.json();
}

async function verifyPaneSources(page, profile) {
  const left = page.getByTestId('left-panel');
  const right = page.getByTestId('right-panel');
  const source = (panel, name) =>
    panel
      .getByRole('group', { name: 'Pane source', exact: true })
      .getByRole('button', { name, exact: true });
  const chooseFolder = (panel) => panel.getByRole('button', { name: 'Choose folder', exact: true });
  const search = (panel) => panel.getByPlaceholder('Search by name…', { exact: true });
  const leftComputer = source(left, 'This computer');
  const leftConnections = source(left, 'Connections');
  const rightComputer = source(right, 'This computer');
  const rightConnections = source(right, 'Connections');
  await expect(leftComputer).toHaveAttribute('aria-pressed', 'true');
  await expect(rightConnections).toHaveAttribute('aria-pressed', 'true');
  await expect(chooseFolder(left)).toBeVisible();
  await expect(search(left)).toBeHidden();
  await expect(corporateLibrary(left)).toBeHidden();
  await expect(chooseFolder(right)).toBeHidden();
  await expect(search(right)).toBeVisible();
  await expect(connectButton(right, profile.name)).toBeVisible();

  await leftConnections.click();
  await expect(leftConnections).toHaveAttribute('aria-pressed', 'true');
  await expect(chooseFolder(left)).toBeHidden();
  await expect(connectButton(left, profile.name)).toBeVisible();
  await rightComputer.click();
  await expect(rightComputer).toHaveAttribute('aria-pressed', 'true');
  await expect(chooseFolder(right)).toBeVisible();
  await expect(search(right)).toBeHidden();
  await expect(corporateLibrary(right)).toBeHidden();
  await expect(connectButton(left, profile.name)).toBeVisible();

  await leftComputer.click();
  await rightConnections.click();
  await expect(chooseFolder(right)).toBeHidden();
  await expect(connectButton(right, profile.name)).toBeVisible();
}

async function verifyCorporateLibrary(alice, bob, profile, folder, nestedProfile) {
  const bobDialog = await openConnections(bob);
  const bobCorporate = corporateLibrary(bobDialog);
  await expect(bobDialog.getByRole('region')).toHaveCount(2);
  const [bobResponse] = await Promise.all([
    bob.waitForResponse(webUrl + catalogPath),
    refreshButton(bobCorporate).click(),
  ]);
  assert.equal(bobResponse.status(), 200);
  for (const name of [profile.name, folder.name, nestedProfile.name]) {
    await expect(bobCorporate.getByText(name, { exact: true })).toHaveCount(0);
  }
  await closeConnections(bob);
  const bobPanel = bob.getByTestId('right-panel');
  await expect(connectButton(bobPanel, profile.name)).toHaveCount(0);
  await expect(connectButton(bobPanel, nestedProfile.name)).toHaveCount(0);

  const panel = alice.getByTestId('right-panel');
  await expect(connectButton(panel, profile.name)).toBeVisible();
  await expect(connectButton(panel, nestedProfile.name)).toBeVisible();
  const dialog = await openConnections(alice);
  const corporate = corporateLibrary(dialog);
  await expect(dialog.getByRole('region')).toHaveCount(2);
  await expect(localLibrary(dialog)).toBeVisible();
  await expect(connectButton(corporate, profile.name)).toBeVisible();
  const department = corporate.locator('details').filter({
    has: alice.locator('summary').getByText(folder.name, { exact: true }),
  });
  const summary = department.locator('summary');
  await expect(summary).toBeVisible();
  await expect(connectButton(department, profile.name)).toHaveCount(0);
  if (!(await department.evaluate((element) => element.open))) await summary.click();
  await expect(connectButton(department, nestedProfile.name)).toBeVisible();
  await expect(
    corporate.getByRole('button', {
      name: /\b(edit|copy|duplicate|move|delete|remove|export)\b/iu,
    }),
  ).toHaveCount(0);
  await department.getByText(nestedProfile.name, { exact: true }).click({ button: 'right' });
  await expect(corporate.getByRole('menu')).toHaveCount(0);
  await closeConnections(alice);

  const connected = await connectFromLibrary(alice, panel, nestedProfile, 200);
  assert.equal(connected.kind, 'sftp');
  assert.equal(connected.endpoint, 'enterprise:' + nestedProfile.id);
  await expect(alice.getByRole('dialog', { name: 'Connection password', exact: true })).toHaveCount(
    0,
  );
  await expect(panel.getByText('enterprise-verified.txt', { exact: true })).toBeVisible();
  await disconnectSession(panel, connected.sessionId);
}

async function verifyLocalLibrary(page, corporateNames, credential) {
  const personal = {
    name: 'Private profile imported as JSON',
    host: 'personal.example.test',
    port: 22,
    username: 'local-fixture',
    initialDirectory: '/',
    timeout: 5000,
    keepalive: 10000,
  };
  await importProfile(page, 'JSON', personal);
  const desktop = { ...personal, name: 'Desktop snapshot profile', host: 'desktop.example.test' };
  await importProfile(page, 'SQLite', desktop, 'sftp', { snapshotLanguage: null });
  await page.reload();
  const panel = page.getByTestId('right-panel');
  await expect(panel.getByRole('button', { name: desktop.name, exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: personal.name, exact: true })).toBeVisible();
  const dialog = await openConnections(page);
  const local = localLibrary(dialog);
  const corporate = corporateLibrary(dialog);
  await expect(local.getByRole('button', { name: personal.name, exact: true })).toBeVisible();
  await expect(corporate.getByText(personal.name, { exact: true })).toHaveCount(0);
  await local.getByRole('button', { name: 'Edit: ' + personal.name, exact: true }).click();
  const editor = page.getByRole('dialog').filter({ has: page.locator('input[name="name"]') });
  const renamed = 'Private profile edited in Web';
  await editor.locator('input[name="name"]').fill(renamed);
  await editor.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(local.getByRole('button', { name: renamed, exact: true })).toBeVisible();
  await expect(corporate.getByText(renamed, { exact: true })).toHaveCount(0);
  for (const name of corporateNames) {
    await expect(local.getByText(name, { exact: true })).toHaveCount(0);
  }
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    local.getByRole('button', { name: 'Export profiles', exact: true }).click(),
  ]);
  let text = '';
  for await (const chunk of await download.createReadStream()) text += chunk.toString();
  const exported = JSON.parse(text);
  assert.deepEqual(
    exported.profiles.map(({ profile }) => profile.name),
    [renamed],
  );
  assert(
    ![...corporateNames, credential.username, credential.password].some((value) =>
      text.includes(value),
    ),
  );
  await closeConnections(page);
}

async function verifyPersonalCredentials({ alice, bob, change, grant, target, credential }) {
  const provision = async (name, userCredentials) => {
    const profile = await change(
      '/connections',
      'POST',
      { name, enabled: true, folderId: null, target, credentialId: null, userCredentials },
      201,
    );
    await grant('connection', profile.id, { permissions: ['read'] });
    return profile;
  };
  const passwordOnly = await provision('Enterprise Web personal password', {
    mode: 'password',
    username: credential.username,
  });
  const both = await provision('Enterprise Web personal login', { mode: 'username-password' });
  assert.equal((await request(bob, connectPath, { connectionId: both.id })).status, 404);
  const challenge = async (profile, mode) => {
    const library = corporateLibrary(await openConnections(alice));
    await refreshButton(library).click();
    const [response] = await Promise.all([
      alice.waitForResponse(webUrl + connectPath, { timeout: 10000 }),
      connectButton(library, profile.name).click(),
    ]);
    assert.equal(response.status(), 409);
    assert.deepEqual(response.request().postDataJSON(), { connectionId: profile.id });
    const data = await response.json();
    assert.equal(data.error, 'credentials_required');
    assert.equal(data.userCredentials.mode, mode);
    assert.deepEqual(Object.keys(data.userCredentials).sort(), ['mode', 'scope']);
    const dialog = alice.getByRole('dialog', { name: 'Connection password', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Host', { exact: true })).toHaveCount(0);
    return { dialog, scope: data.userCredentials.scope };
  };
  const submit = async ({ dialog, scope }, profile, account, status = 200) => {
    const [response] = await Promise.all([
      alice.waitForResponse(webUrl + connectPath, { timeout: 10000 }),
      dialog.getByRole('button', { name: 'Connect', exact: true }).click(),
    ]);
    assert.equal(response.status(), status);
    assert.deepEqual(response.request().postDataJSON(), {
      connectionId: profile.id,
      credentials: { ...account, scope },
    });
    const data = await response.text();
    assert(!data.includes(account.password), 'Web returned personal credentials');
    if (status === 200) await expect(dialog).toBeHidden();
  };
  const password = (dialog) => dialog.getByLabel('Password', { exact: true });
  const master = randomBytes(32).toString('base64url');

  let form = await challenge(passwordOnly, 'password');
  await expect(form.dialog.getByLabel('Username', { exact: true })).toHaveCount(0);
  const wrongPassword = randomBytes(16).toString('hex');
  await password(form.dialog).fill(wrongPassword);
  await submit(form, passwordOnly, { password: wrongPassword }, 422);
  await expect(form.dialog.getByRole('alert')).toBeVisible();
  await form.dialog.getByRole('button', { name: 'Create master password', exact: true }).click();
  const setup = alice.getByRole('dialog', { name: 'Create master password', exact: true });
  await setup.getByLabel('Master password', { exact: true }).fill(master);
  await setup.getByLabel('Repeat master password', { exact: true }).fill(master);
  await setup.getByRole('button', { name: 'Create master password', exact: true }).click();
  await expect(setup).toBeHidden();
  await password(form.dialog).fill(credential.password);
  await form.dialog.getByRole('checkbox', { name: 'Save password in this browser' }).check();
  await submit(form, passwordOnly, { password: credential.password });

  await alice.reload();
  form = await challenge(passwordOnly, 'password');
  await form.dialog.getByRole('button', { name: 'Unlock passwords', exact: true }).click();
  const unlock = alice.getByRole('dialog', { name: 'Unlock passwords', exact: true });
  await unlock.getByLabel('Master password', { exact: true }).fill(master);
  await unlock.getByRole('button', { name: 'Unlock passwords', exact: true }).click();
  await expect(form.dialog.getByText('Use the credentials saved for this profile?')).toBeVisible();
  await submit(form, passwordOnly, { password: credential.password });

  form = await challenge(both, 'username-password');
  await form.dialog.getByLabel('Username', { exact: true }).fill(credential.username);
  await password(form.dialog).fill(credential.password);
  await submit(form, both, { username: credential.username, password: credential.password });
  console.log(
    'PASS: personal credentials, password-only and username/password prompts, and master-password reuse',
  );
}

async function verifyDisabledProfile(page, profile, disable) {
  const dialog = await openConnections(page);
  const corporate = corporateLibrary(dialog);
  const button = connectButton(corporate, profile.name);
  await expect(button).toBeVisible();
  await disable();
  const [response] = await Promise.all([
    page.waitForResponse(webUrl + connectPath, { timeout: 10000 }),
    button.click(),
  ]);
  assert.equal(response.status(), 404);
  await expect(corporate.getByRole('alert')).toHaveText(
    'You no longer have access to this corporate connection.',
  );
  await expect(page.getByRole('dialog', { name: 'Connection password', exact: true })).toHaveCount(
    0,
  );
  await expect(button).toHaveCount(0);
  await closeConnections(page);
}

async function verifyOperations({
  accessAdministrator,
  getAdminAccessToken,
  adminUrl,
  alice,
  nestedProfile,
  publicResponse,
}) {
  const sessions = '/api/v1/admin/sessions';
  const policyPath = '/api/v1/admin/audit/policy';
  const historyPath = '/api/v1/admin/audit/file-operations';
  const history = async () => {
    const listing = await fetch(adminUrl + historyPath + '?connectionId=' + nestedProfile.id, {
      headers: { Authorization: 'Bearer ' + (await getAdminAccessToken()) },
      signal: AbortSignal.timeout(6000),
    });
    assert.equal(listing.status, 200);
    return (await listing.json()).items;
  };
  const control = async (path, method, status, input) => {
    const result = await request(accessAdministrator, path, input, undefined, method);
    assert.equal(result.status, status, path);
    return result.text ? JSON.parse(result.text) : undefined;
  };
  assert.equal((await history()).length, 0);
  const prior = await control(policyPath, 'GET', 200);
  assert.equal(prior.fileAudit.enabled, false);
  const policy = {
    ...prior.fileAudit,
    enabled: true,
    actions: ['list', 'download'],
    outcomes: ['success'],
  };
  const enabled = await control(policyPath, 'PUT', 200, {
    revision: prior.revision,
    fileAudit: policy,
  });
  assert(enabled.revision > prior.revision);
  const active = await publicResponse(alice, connectPath, 200, { connectionId: nestedProfile.id });
  console.log('PASS: file auditing was enabled and corporate session registered');
  const listPath = '/api/remote/list?path=%2Fdepartment';
  await expect
    .poll(
      async () => {
        await publicResponse(alice, listPath, 200, undefined, active.sessionId);
        return (await history()).length;
      },
      { timeout: 15000 },
    )
    .toBeGreaterThan(0);
  const transfer = await request(
    alice,
    '/api/remote/download?path=%2Fdepartment%2Fenterprise-verified.txt',
    undefined,
    active.sessionId,
  );
  assert.equal(transfer.status, 200);
  assert.equal(transfer.text, 'fixture-data');
  await expect
    .poll(
      async () =>
        (await history()).some((event) => event.action === 'download' && event.sizeBytes === 12),
      { timeout: 15000 },
    )
    .toBe(true);
  const audited = await history();
  assert(
    audited.some(
      (event) =>
        event.sourcePath === '/department' &&
        event.action === 'list' &&
        event.policyRevision >= enabled.revision,
    ),
  );
  const observed = (await control(sessions, 'GET', 200)).items.find(
    (session) => session.connectionId === nestedProfile.id && session.closedAt === null,
  );
  assert(observed);
  assert.notEqual(observed.id, active.sessionId);
  assert.equal(observed.gatewayId, undefined);
  const latest = await control(policyPath, 'GET', 200);
  const disabled = await control(policyPath, 'PUT', 200, {
    revision: latest.revision,
    fileAudit: { ...policy, enabled: false },
  });
  assert(disabled.revision > latest.revision);
  await publicResponse(alice, listPath, 200, undefined, active.sessionId);
  await control(historyPath, 'GET', 403);
  const before = Date.now();
  await control(sessions + '/' + observed.id + '/terminate', 'POST', 202, {});
  await expect
    .poll(
      async () => {
        const rows = (await control(sessions, 'GET', 200)).items;
        return rows.some(
          (session) =>
            session.id === observed.id && !!session.closedAt && session.closeReason === 'manual',
        );
      },
      { timeout: 58000, intervals: [1000, 2000, 3000] },
    )
    .toBe(true);
  assert(Date.now() - before < 60000);
  await publicResponse(alice, listPath, 401, undefined, active.sessionId);
  assert.equal(
    (await history()).length,
    audited.length,
    'The disabled policy must produce no additional event',
  );
  console.log(
    'PASS: corporate file audit policy and gateway-confirmed session close in ' +
      (Date.now() - before) +
      ' ms',
  );
}

export async function verifyEnterpriseWeb({
  browser,
  tls,
  issuer,
  apiPort,
  apiPathBase = '',
  grant,
  getAdminAccessToken,
  accessAdministrator,
  revokeMembership,
  serviceToken,
  checkToken,
  loginWeb,
}) {
  const credential = {
    kind: 'password',
    username: 'sftp-fixture',
    password: randomBytes(32).toString('base64url'),
  };
  const host = Object.entries(networkInterfaces())
    .sort(
      ([first], [second]) => Number(/vEthernet/iu.test(second)) - Number(/vEthernet/iu.test(first)),
    )
    .flatMap(([, addresses]) => addresses ?? [])
    .find(
      ({ family, address }) =>
        family === 'IPv4' && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/u.test(address),
    )?.address;
  assert(host, 'The fixture needs a private address for a real SFTP server');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const parsed = ssh2.utils.parseKey(privateKey);
  assert(!Array.isArray(parsed) && !(parsed instanceof Error));
  const fingerprint =
    'SHA256:' +
    createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/u, '');
  const active = new Set();
  let handshakes = 0;
  const ssh = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    active.add(client);
    client.on('close', () => active.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (auth) => {
      if (
        auth.method === 'password' &&
        auth.username === credential.username &&
        auth.password === credential.password
      )
        auth.accept();
      else auth.reject(['password']);
    });
    client.on('ready', () => {
      handshakes++;
      client.on('session', (accept) =>
        accept().on('sftp', (acceptSftp) => {
          const stream = acceptSftp();
          const seen = new Set();
          const { STATUS_CODE } = ssh2.utils.sftp;
          stream.on('OPENDIR', (requestId, path) => {
            seen.delete(path);
            stream.handle(requestId, Buffer.from(path));
          });
          stream.on('READDIR', (requestId, handle) => {
            const path = handle.toString();
            if (seen.has(path)) return stream.status(requestId, STATUS_CODE.EOF);
            seen.add(path);
            const name = 'enterprise-verified.txt';
            stream.name(requestId, [
              {
                filename: name,
                longname: name,
                attrs: { mode: 0o100644, size: 12, atime: 1, mtime: 1 },
              },
            ]);
          });
          const data = Buffer.from('fixture-data');
          const fileAttributes = { mode: 0o100644, size: data.length, atime: 1, mtime: 1 };
          const stat = (requestId) => stream.attrs(requestId, fileAttributes);
          stream.on('STAT', stat);
          stream.on('LSTAT', stat);
          stream.on('FSTAT', stat);
          stream.on('OPEN', (requestId, path) => stream.handle(requestId, Buffer.from(path)));
          stream.on('READ', (requestId, _handle, offset, length) => {
            if (offset >= data.length) stream.status(requestId, STATUS_CODE.EOF);
            else stream.data(requestId, data.subarray(offset, offset + length));
          });
          stream.on('CLOSE', (requestId) => stream.status(requestId, STATUS_CODE.OK));
        }),
      );
    });
  });
  let available = true;
  const apiProxy = proxy(tls, apiPort, () => available);
  let web;
  let webProxy;
  try {
    await listen(apiProxy.server, 0);
    ssh.listen(0, host);
    await once(ssh, 'listening');
    const adminUrl = 'https://127.0.0.1:' + apiProxy.server.address().port + apiPathBase;
    web = await startWeb({ issuer, adminUrl, serviceToken, checkToken });
    webProxy = proxy(tls, web.port);
    await listen(webProxy.server, 8790);

    const change = async (path, method, data, status) => {
      const result = await fetch(adminUrl + catalog + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + (await getAdminAccessToken()),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(6000),
      });
      assert.equal(result.status, status, path);
      return result.json();
    };
    const stored = await change(
      '/credentials',
      'POST',
      { name: 'Enterprise live secret', secret: credential },
      201,
    );
    const target = { protocol: 'sftp', host, port: ssh.address().port, fingerprint };
    const profile = await change(
      '/connections',
      'POST',
      {
        name: 'Enterprise live SFTP',
        enabled: true,
        folderId: null,
        target,
        credentialId: stored.id,
      },
      201,
    );
    await grant('connection', profile.id);

    const folder = await change('/folders', 'POST', { name: 'Enterprise live department' }, 201);
    let operatorsId;
    if (accessAdministrator) {
      const groups = await request(
        accessAdministrator,
        '/api/v1/admin/directory/groups?search=operators',
      );
      assert.equal(groups.status, 200);
      const group = JSON.parse(groups.text).items.find(({ path }) => path === '/operators');
      assert(group, 'Keycloak fixture group was not found');
      operatorsId = group.externalId;
      await grant('folder', folder.id, { permissions: ['edit', 'delete'] });
      await grant('folder', folder.id, {
        subjectType: 'group',
        externalId: group.externalId,
        permissions: ['read'],
      });
    } else await grant('folder', folder.id);
    const nestedProfile = await change(
      '/connections',
      'POST',
      {
        name: 'Enterprise folder SFTP',
        enabled: true,
        folderId: folder.id,
        target: { ...target, initialDirectory: '/department' },
        credentialId: stored.id,
      },
      201,
    );

    const context = () =>
      browser.newPage({ ignoreHTTPSErrors: true, locale: 'en-US', acceptDownloads: true });
    const alice = await context();
    const bob = await context();
    alice.setDefaultTimeout(10000);
    bob.setDefaultTimeout(10000);
    await loginWeb(alice, 'alice', webUrl);
    await loginWeb(bob, 'bob', webUrl);
    const publicResponse = async (page, path, expected, body, sessionId) => {
      const result = await request(page, path, body, sessionId);
      assert.equal(result.status, expected, path);
      assert(!result.text?.includes(credential.password), 'Web returned a stored credential');
      return result.text ? JSON.parse(result.text) : undefined;
    };
    const aliceCatalog = await publicResponse(alice, catalogPath, 200);
    assert.deepEqual(
      aliceCatalog.connections.find(({ id }) => id === profile.id),
      {
        id: profile.id,
        name: profile.name,
        folderId: null,
        kind: 'sftp',
      },
    );
    assert(
      !(await publicResponse(bob, catalogPath, 200)).connections.some(
        ({ id }) => id === profile.id,
      ),
    );
    await publicResponse(bob, connectPath, 404, { connectionId: profile.id });
    await publicResponse(alice, connectPath, 400, { connectionId: profile.id, host });
    const connected = await publicResponse(alice, connectPath, 200, { connectionId: profile.id });
    assert.equal(connected.endpoint, 'enterprise:' + profile.id);
    assert.equal(connected.kind, 'sftp');
    assert.equal(handshakes, 1);
    await publicResponse(alice, '/api/remote/disconnect', 200, {}, connected.sessionId);
    const probe = await fetch(webUrl + '/internal/v1/catalog/check', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + (await getAdminAccessToken()),
        'Content-Type': 'application/json',
        'X-OpenSCP-Service-Token': checkToken,
      },
      body: JSON.stringify({ version: 1, maxDurationMs: 7000, connection: profile, credential }),
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(probe.status, 200);
    assert.deepEqual(await probe.json(), { ok: true });
    assert.equal(handshakes, 2);

    await verifyPaneSources(alice, profile);
    await verifyCorporateLibrary(alice, bob, profile, folder, nestedProfile);
    assert.equal(handshakes, 3);
    await verifyLocalLibrary(alice, [profile.name, folder.name, nestedProfile.name], credential);
    console.log(
      'PASS: corporate and local roots, SFTP browsing and private profile import/edit/export',
    );

    await change(
      '/connections/' + profile.id,
      'PATCH',
      {
        target: { ...target, fingerprint: 'SHA256:' + 'A'.repeat(43) },
        confirmFingerprintChange: true,
      },
      200,
    );
    await publicResponse(alice, connectPath, 502, { connectionId: profile.id });
    assert.equal(handshakes, 3, 'A wrong pin must block password authentication');
    console.log('PASS: an incorrect SSH fingerprint blocks password authentication');
    if (accessAdministrator) {
      await verifyOperations({
        accessAdministrator,
        getAdminAccessToken,
        adminUrl,
        alice,
        nestedProfile,
        publicResponse,
      });
    }
    const load = await measureEnterpriseLoad({
      open: () => publicResponse(alice, connectPath, 200, { connectionId: nestedProfile.id }),
      close: (session) =>
        publicResponse(alice, '/api/remote/disconnect', 200, {}, session.sessionId),
      total: 12,
      concurrency: 3,
    });
    console.log('PASS: corporate session opening load ' + JSON.stringify(load));
    available = false;
    await publicResponse(alice, catalogPath, 503);
    await publicResponse(alice, connectPath, 503, { connectionId: nestedProfile.id });
    available = true;
    assert(
      (await publicResponse(alice, catalogPath, 200)).connections.some(
        ({ id }) => id === nestedProfile.id,
      ),
    );
    const beforeDisable = handshakes;
    await verifyDisabledProfile(alice, profile, () =>
      change('/connections/' + profile.id, 'PATCH', { enabled: false }, 200),
    );
    assert.equal(handshakes, beforeDisable, 'A disabled profile must never reach the SSH server');
    await publicResponse(alice, connectPath, 404, { connectionId: profile.id });
    console.log('PASS: a disabled profile disappears and direct opening is denied');
    if (accessAdministrator && revokeMembership && operatorsId) {
      const independent = await change(
        '/connections',
        'POST',
        {
          name: 'Enterprise SFTP with independent access',
          enabled: true,
          folderId: folder.id,
          target,
          credentialId: stored.id,
        },
        201,
      );
      await grant('connection', independent.id, { permissions: ['read'] });
      const groupSession = await publicResponse(alice, connectPath, 200, {
        connectionId: nestedProfile.id,
      });
      const independentSession = await publicResponse(alice, connectPath, 200, {
        connectionId: independent.id,
      });
      const { ticket } = await publicResponse(
        alice,
        '/api/remote/save',
        200,
        { path: '/department/enterprise-verified.txt' },
        groupSession.sessionId,
      );
      const before = Date.now();
      await revokeMembership(operatorsId);
      await publicResponse(alice, connectPath, 404, { connectionId: nestedProfile.id });
      const list = '/api/remote/list?path=%2Fdepartment';
      await expect
        .poll(() => request(alice, list, undefined, groupSession.sessionId).then((r) => r.status), {
          timeout: 57000,
          intervals: [1000, 2000, 3000],
        })
        .toBe(401);
      const duration = Date.now() - before;
      assert(duration < 60000);
      await publicResponse(alice, '/api/remote/file?ticket=' + ticket, 401);
      await publicResponse(alice, list, 200, undefined, independentSession.sessionId);
      assert(
        !(await publicResponse(alice, catalogPath, 200)).connections.some(
          ({ id }) => id === nestedProfile.id,
        ),
      );
      await publicResponse(alice, '/api/remote/disconnect', 200, {}, independentSession.sessionId);
      console.log(
        'PASS: Keycloak membership revoked access in ' + duration + ' ms; direct access survived',
      );
    }
    await verifyPersonalCredentials({ alice, bob, change, grant, target, credential });
    await Promise.all([alice.close(), bob.close()]);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    if (web && web.child.exitCode === null && web.child.signalCode === null) {
      const exited = once(web.child, 'exit');
      web.child.kill();
      await exited;
    }
    await Promise.all([close(webProxy), close(apiProxy)]);
    for (const client of active) client.end();
    if (ssh.address()) await new Promise((resolve) => ssh.close(resolve));
  }
}
