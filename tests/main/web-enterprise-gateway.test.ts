// @vitest-environment node
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SshServer, utils, type Connection } from 'ssh2';
import { describe, expect, it, vi } from 'vitest';
import { createEnterpriseAdmin } from '../../src/web-server/enterprise-admin';
import { createEnterpriseLifecycle } from '../../src/web-server/enterprise-lifecycle';
import { createWebHandler } from '../../src/web-server/web-handler';
import type { WebAuthentication } from '../../src/web-server/web-authentication';

const sshHost = 'ssh.fixture.test';
vi.mock('../../src/web-server/outbound', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web-server/outbound')>();
  return {
    ...actual,
    // Реальные SSH-сеансы используют только локальный тестовый сервер.
    resolveCorporateAddress: (host: string) =>
      host === sshHost ? Promise.resolve('127.0.0.1') : actual.resolveCorporateAddress(host),
  };
});

const id = randomUUID();
const webOrigin = 'https://web.fixture.test';
const adminOrigin = 'https://admin.fixture.test';
const userAuthorization = 'Bearer browser-session-access-token';
const administratorAuthorization = 'Bearer role-bearing-administrator';
const serviceToken = 'A'.repeat(43);
const checkToken = 'B'.repeat(43);
const credential = {
  kind: 'password',
  username: 'admin-managed-login',
  password: 'fixture-secret-for-corporate-target',
} as const;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const fixture = async (enableLifecycle = false) => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
    format: 'pem',
    type: 'sec1',
  });
  const parsed = utils.parseKey(key.toString());
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('Invalid SSH fixture key');
  const fingerprint =
    'SHA256:' +
    createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/u, '');
  const clients = new Set<Connection>();
  const passwordAttempts: string[] = [];
  const readStarted = vi.fn();
  const ssh = new SshServer({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (context) => {
      if (context.method === 'password') {
        passwordAttempts.push(context.username);
        if (context.username === credential.username && context.password === credential.password) {
          context.accept();
          return;
        }
      }
      context.reject(['password']);
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (allow) => allow());
        session.on('shell', (open) => open());
        session.on('sftp', (subsystem) => {
          const stream = subsystem();
          const attrs = { mode: 0o100644, size: 12, uid: 0, gid: 0, atime: 1, mtime: 1 };
          stream.on('STAT', (requestId) => stream.attrs(requestId, attrs));
          stream.on('LSTAT', (requestId) => stream.attrs(requestId, attrs));
          stream.on('FSTAT', (requestId) => stream.attrs(requestId, attrs));
          stream.on('OPEN', (requestId) => stream.handle(requestId, Buffer.from('file')));
          stream.on('READ', () => readStarted());
          stream.on('CLOSE', (requestId) => stream.status(requestId, utils.sftp.STATUS_CODE.OK));
        });
      }),
    );
  });
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  const sshPort = (ssh.address() as AddressInfo).port;
  const target = {
    protocol: 'sftp',
    host: sshHost,
    port: sshPort,
    fingerprint,
    initialDirectory: '/files',
  };
  const connection = { id, name: 'Shared SFTP', target };

  const transport = vi.fn<typeof fetch>();
  const admin = createEnterpriseAdmin(adminOrigin + '/gateway', serviceToken, transport);
  const alpha = new AbortController();
  const beta = new AbortController();
  const identity = { iss: 'https://auth.example.test/realms/enterprise', sub: 'test-subject' };
  const alphaOwner = { signal: alpha.signal, user: identity };
  const betaOwner = { signal: beta.signal, user: identity };
  let time = 0;
  const setTime = (value: number) => {
    time = value;
  };
  const lifecycle = enableLifecycle ? createEnterpriseLifecycle(admin, () => time) : undefined;
  const authentication = {
    session: async (_incoming: unknown, version?: string) =>
      version === 'alpha' ? alphaOwner : version === 'beta' ? betaOwner : undefined,
    adminAuthorization: async () => userAuthorization,
    adminAuthorizationForOwner: async () => userAuthorization,
  } as unknown as WebAuthentication;
  const web = createServer(
    createWebHandler({
      publicUrl: webOrigin,
      authentication,
      enterpriseAdmin: admin,
      ...(lifecycle && { enterpriseLifecycle: lifecycle }),
      catalogCheckServiceToken: checkToken,
    }),
  );
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const port = (web.address() as AddressInfo).port;
  const send = (
    path: string,
    options: {
      body?: object;
      version?: string;
      headers?: Record<string, string>;
      marked?: boolean;
      onHeaders?: () => void;
    } = {},
  ) =>
    new Promise<{ status: number | undefined; text: string; cacheControl: string | undefined }>(
      (resolve, reject) => {
        const body = options.body && JSON.stringify(options.body);
        const incoming = request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            agent: false,
            method: body ? 'POST' : 'GET',
            headers: {
              Host: new URL(webOrigin).host,
              ...(options.marked !== false && { 'X-OpenSCP': '1' }),
              ...(options.version !== undefined && {
                'X-OpenSCP-Session-Version': options.version,
              }),
              ...(body && {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }),
              ...options.headers,
            },
          },
          (response) => {
            options.onHeaders?.();
            response.setEncoding('utf8');
            let text = '';
            response.on('data', (data: string) => (text += data));
            response.once('end', () =>
              resolve({
                status: response.statusCode,
                text,
                cacheControl: response.headers['cache-control'],
              }),
            );
            response.once('error', reject);
          },
        );
        incoming.once('error', reject);
        incoming.end(body);
      },
    );
  const close = async () => {
    alpha.abort();
    beta.abort();
    for (const client of clients) client.end();
    await Promise.all([
      new Promise<void>((resolve) => web.close(() => resolve())),
      new Promise<void>((resolve) => ssh.close(() => resolve())),
    ]);
  };
  return {
    close,
    send,
    transport,
    passwordAttempts,
    connection,
    setTime,
    readStarted,
  };
};

const catalog = '/api/web/enterprise/catalog';
const connect = '/api/web/enterprise/connect';
const check = '/internal/v1/catalog/check';

describe('Web corporate gateway', () => {
  it('fetches redacted catalog metadata, opens pinned SFTP by ID, and authorizes every new connection', async () => {
    const { send, close, transport, connection, passwordAttempts } = await fixture();
    try {
      transport.mockResolvedValueOnce(
        json({
          revision: 1,
          folders: [],
          connections: [
            {
              id,
              folderId: null,
              name: connection.name,
              kind: 'sftp',
              credential,
              target: connection.target,
            },
          ],
        }),
      );
      await expect(send(catalog)).resolves.toMatchObject({ status: 401 });
      await expect(send(catalog, { version: 'alpha', marked: false })).resolves.toMatchObject({
        status: 403,
      });
      await expect(
        send(connect, { version: 'alpha', body: { connectionId: id, target: connection.target } }),
      ).resolves.toMatchObject({ status: 400, text: '{"error":"invalid_request"}' });
      expect(transport).not.toHaveBeenCalled();

      const metadata = await send(catalog, {
        version: 'alpha',
        headers: { Authorization: 'Bearer untrusted-request-header' },
      });
      expect(metadata.status).toBe(200);
      expect(JSON.parse(metadata.text)).toEqual({
        revision: 1,
        folders: [],
        connections: [{ id, folderId: null, name: connection.name, kind: 'sftp' }],
      });
      const [catalogUrl, catalogOptions] = transport.mock.calls[0] ?? [];
      expect(String(catalogUrl)).toBe(adminOrigin + '/gateway/api/v1/me/catalog');
      expect(new Headers(catalogOptions?.headers).get('authorization')).toBe(userAuthorization);
      expect(new Headers(catalogOptions?.headers).get('x-openscp-service-token')).toBeNull();

      const login = () =>
        send(connect, { version: 'alpha', body: { connectionId: id.toUpperCase() } });
      transport.mockResolvedValueOnce(json({ revision: 2, connection, credential }));
      const connected = await login();
      expect(connected).toMatchObject({ status: 200, cacheControl: 'no-store' });
      expect(connected.text).not.toContain(sshHost);
      expect(connected.text).not.toContain(credential.username);
      expect(connected.text).not.toContain(credential.password);
      const { sessionId } = JSON.parse(connected.text) as { sessionId: string };
      expect(JSON.parse(connected.text)).toMatchObject({
        endpoint: 'enterprise:' + id,
        path: '/files',
      });
      expect(passwordAttempts).toEqual([credential.username]);
      const [resolveUrl, resolveOptions] = transport.mock.calls[1] ?? [];
      expect(String(resolveUrl)).toBe(
        adminOrigin + '/gateway/internal/v1/connections/' + id + '/resolve',
      );
      expect(resolveOptions).toMatchObject({
        method: 'POST',
        redirect: 'error',
        body: '{"action":"connect"}',
      });
      expect(new Headers(resolveOptions?.headers).get('authorization')).toBe(userAuthorization);
      expect(new Headers(resolveOptions?.headers).get('x-openscp-service-token')).toBe(
        serviceToken,
      );

      const remote = (version: string, operation: string, body?: object) =>
        send('/api/remote/' + operation, {
          version,
          ...(body && { body }),
          headers: { 'X-OpenSCP-Session': sessionId },
        });
      await expect(remote('beta', 'progress?id=' + randomUUID())).resolves.toMatchObject({
        status: 401,
      });
      await expect(remote('alpha', 'progress?id=' + randomUUID())).resolves.toMatchObject({
        status: 200,
      });
      await expect(remote('alpha', 'disconnect', {})).resolves.toMatchObject({ status: 200 });

      transport.mockResolvedValueOnce(json({ error: credential.password }, 403));
      await expect(login()).resolves.toMatchObject({ status: 403, text: '{"error":"forbidden"}' });
      transport.mockResolvedValueOnce(
        json({
          revision: 3,
          connection: {
            ...connection,
            target: { ...connection.target, fingerprint: 'SHA256:' + 'A'.repeat(43) },
          },
          credential,
        }),
      );
      await expect(login()).resolves.toMatchObject({
        status: 502,
        text: '{"error":"connection_failed"}',
      });
      expect(passwordAttempts).toEqual([credential.username]);

      transport.mockResolvedValueOnce(
        json({
          revision: 4,
          connection: { ...connection, id: randomUUID() },
          credential,
        }),
      );
      await expect(login()).resolves.toMatchObject({
        status: 503,
        text: '{"error":"admin_unavailable"}',
      });
      expect(passwordAttempts).toEqual([credential.username]);
      expect(transport).toHaveBeenCalledTimes(5);
    } finally {
      await close();
    }
  });

  it.each(['password', 'username-password'] as const)(
    'accepts only the missing credentials for %s without exposing the target or sending credentials to Admin',
    async (mode) => {
      const { send, close, transport, connection, passwordAttempts } = await fixture();
      const scope = 'B'.repeat(43);
      const prompt = mode === 'password' ? { mode, username: credential.username } : { mode };
      const personal = {
        scope,
        ...(mode === 'username-password' ? { username: credential.username } : {}),
        password: credential.password,
      };
      const attempt = (credentials?: object) =>
        send(connect, { version: 'alpha', body: { connectionId: id, credentials } });
      try {
        transport.mockResolvedValueOnce(json({ error: 'not_found' }, 404));
        expect((await attempt(personal)).status).toBe(404);
        expect(passwordAttempts).toHaveLength(0);

        const resolved = () =>
          json({ revision: 1, connection, userCredentials: { ...prompt, scope } });
        transport.mockImplementation(async () => resolved());
        const required = await attempt();
        expect(required.status).toBe(409);
        expect(required.cacheControl).toBe('no-store');
        expect(JSON.parse(required.text)).toEqual({
          error: 'credentials_required',
          userCredentials: { mode, scope },
        });
        expect((await attempt({ ...personal, scope: 'A'.repeat(43) })).status).toBe(409);
        expect(
          (
            await attempt({
              scope,
              password: personal.password,
              ...(mode === 'password' && { username: 'other' }),
            })
          ).status,
        ).toBe(400);
        expect((await attempt({ ...personal, host: sshHost })).status).toBe(400);
        expect(passwordAttempts).toHaveLength(0);
        const rejected = await attempt({ ...personal, password: 'wrong-password' });
        expect(rejected.status).toBe(422);
        expect(rejected.text).toBe('{"error":"authentication_failed"}');
        const connected = await attempt(personal);
        expect(connected.status).toBe(200);
        expect(JSON.parse(connected.text)).toMatchObject({
          endpoint: 'enterprise:' + id,
          kind: 'sftp',
        });
        expect(connected.text).not.toContain(credential.password);
        expect(connected.text).not.toContain(credential.username);
        expect(passwordAttempts.at(-1)).toBe(credential.username);
        for (const [, request] of transport.mock.calls) {
          expect(request?.body).toBe('{"action":"connect"}');
        }
        transport.mockResolvedValueOnce(json({ revision: 2, connection, credential }));
        const managed = await attempt(personal);
        expect(managed.status).toBe(409);
        expect(managed.text).toBe('{"error":"credentials_not_expected"}');
      } finally {
        await close();
      }
    },
  );

  it('refuses to expose a corporate session until Admin confirms it and expires all Web operations at the lease boundary', async () => {
    const { send, close, transport, connection, setTime, readStarted } = await fixture(true);
    const login = () => send(connect, { version: 'alpha', body: { connectionId: id } });
    try {
      transport.mockResolvedValueOnce(json({ revision: 1, connection, credential }));
      transport.mockResolvedValueOnce(json({ active: false, reason: 'revoked' }));
      transport.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(login()).resolves.toMatchObject({ status: 403, text: '{"error":"forbidden"}' });

      transport.mockResolvedValueOnce(json({ revision: 2, connection, credential }));
      transport.mockResolvedValueOnce(json({ active: true, validForMs: 60_000 }));
      const connected = await login();
      expect(connected.status).toBe(200);
      const { sessionId } = JSON.parse(connected.text) as { sessionId: string };
      const start = transport.mock.calls[4];
      expect(String(start?.[0])).toBe(adminOrigin + '/gateway/internal/v1/sessions/start');
      const sessionKey = JSON.parse(String(start?.[1]?.body)) as {
        id: string;
        gatewayId: string;
        connectionId: string;
      };
      expect(sessionKey.connectionId).toBe(id);
      expect(sessionKey.id).not.toBe(sessionId);

      const options = { version: 'alpha', headers: { 'X-OpenSCP-Session': sessionId } };
      const terminal = await send('/api/remote/terminal/open', {
        ...options,
        body: { cols: 80, rows: 24 },
      });
      expect(terminal.status).toBe(200);
      const { terminalId } = JSON.parse(terminal.text) as { terminalId: string };
      const streamStarted = vi.fn();
      const stream = send('/api/remote/terminal/stream', {
        ...options,
        headers: { ...options.headers, 'X-OpenSCP-Terminal': terminalId },
        onHeaders: streamStarted,
      });
      await expect.poll(() => streamStarted.mock.calls.length).toBe(1);
      const ticketResponse = await send('/api/remote/save', {
        ...options,
        body: { path: '/file.txt' },
      });
      expect(ticketResponse.status).toBe(200);
      const { ticket } = JSON.parse(ticketResponse.text) as { ticket: string };
      await expect(send('/api/remote/preview?path=/file.txt', options)).resolves.toMatchObject({
        status: 400,
      });
      expect(readStarted).not.toHaveBeenCalled();
      const download = send('/api/remote/download?path=/file.txt', options).then(
        () => 'completed',
        () => 'closed',
      );
      await expect.poll(() => readStarted.mock.calls.length).toBeGreaterThan(0);

      const progress = (version: string) =>
        send('/api/remote/progress?id=' + randomUUID(), {
          version,
          headers: { 'X-OpenSCP-Session': sessionId },
        });
      setTime(59_999);
      await expect(progress('alpha')).resolves.toMatchObject({ status: 200 });
      await expect(progress('beta')).resolves.toMatchObject({ status: 401 });
      transport.mockResolvedValueOnce(new Response(null, { status: 204 }));
      setTime(60_000);
      const expired = await progress('alpha');
      expect(expired.status).toBe(401);
      expect(JSON.parse(expired.text)).toMatchObject({ error: 'session_expired' });
      await expect(download).resolves.toBe('closed');
      await expect(stream).resolves.toMatchObject({ status: 200 });
      await expect(send('/api/remote/file?ticket=' + ticket, options)).resolves.toMatchObject({
        status: 401,
      });
      const [finishUrl, finish] = transport.mock.calls[5] ?? [];
      expect(String(finishUrl)).toBe(adminOrigin + '/gateway/internal/v1/sessions/finish');
      expect(new Headers(finish?.headers).get('authorization')).toBeNull();
      expect(JSON.parse(String(finish?.body))).toEqual({
        id: sessionKey.id,
        gatewayId: sessionKey.gatewayId,
        reason: 'expired',
      });
    } finally {
      await close();
    }
  });

  it('validates a distinct service key and both verified Admin roles before any catalog check', async () => {
    const { send, close, transport, connection, passwordAttempts } = await fixture();
    const checkBody = {
      version: 1,
      maxDurationMs: 7000,
      connection: { ...connection, folderId: null, credentialId: randomUUID(), enabled: true },
      credential,
    };
    const call = (token: string, authorization = administratorAuthorization, body = checkBody) =>
      send(check, {
        body,
        headers: { 'X-OpenSCP-Service-Token': token, Authorization: authorization },
      });
    try {
      await expect(call(serviceToken)).resolves.toMatchObject({ status: 403 });
      await expect(call(checkToken, '')).resolves.toMatchObject({ status: 401 });
      expect(transport).not.toHaveBeenCalled();
      transport.mockResolvedValueOnce(json({ roles: ['catalog-admin'] }));
      await expect(call(checkToken)).resolves.toMatchObject({ status: 403 });
      expect(passwordAttempts).toEqual([]);

      transport.mockResolvedValueOnce(json({ roles: ['catalog-admin', 'catalog-checker'] }));
      await expect(call(checkToken)).resolves.toMatchObject({ status: 200, text: '{"ok":true}' });
      expect(passwordAttempts).toEqual([credential.username]);
      const [url, options] = transport.mock.calls[1] ?? [];
      expect(String(url)).toBe(adminOrigin + '/gateway/api/v1/admin/me');
      expect(new Headers(options?.headers).get('authorization')).toBe(administratorAuthorization);
      expect(new Headers(options?.headers).get('x-openscp-service-token')).toBeNull();

      transport.mockResolvedValueOnce(json({ roles: ['catalog-admin', 'catalog-checker'] }));
      const incorrectPin = { ...connection.target, fingerprint: 'SHA256:' + 'A'.repeat(43) };
      await expect(
        call(checkToken, administratorAuthorization, {
          ...checkBody,
          connection: { ...checkBody.connection, target: incorrectPin },
        }),
      ).resolves.toMatchObject({
        status: 200,
        text: '{"ok":false,"code":"ssh_fingerprint_mismatch"}',
      });
      expect(passwordAttempts).toEqual([credential.username]);
    } finally {
      await close();
    }
  });
});
