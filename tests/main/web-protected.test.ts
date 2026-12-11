// @vitest-environment node
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteOwner } from '../../src/web-server/remote';
import type { AuthenticationProvider } from '../../src/web-server/keycloak';
import { createStorageProvisioning } from '../../src/web-server/storage-provisioning';
import { WebAuthentication } from '../../src/web-server/web-authentication';
import { createWebHandler } from '../../src/web-server/web-handler';

const remote = vi.hoisted(() =>
  vi.fn((_request: IncomingMessage, response: ServerResponse, _url: URL, owner?: RemoteOwner) =>
    response.writeHead(owner ? 204 : 500).end(),
  ),
);
vi.mock('../../src/web-server/remote', () => ({
  handleRemote: remote,
  isBrowserDownload: (request: IncomingMessage, url: URL) =>
    request.method === 'GET' && url.pathname.endsWith('/file'),
}));

const origin = 'https://web.example.test';
const issuer = 'https://keycloak.example.test/realms/openscp';
const host = new URL(origin).host;
const authHeader = 'x-openscp-auth-required';
const master = Buffer.alloc(32, 99).toString('base64url');

interface TestBootstrap {
  issuer: string;
  subject: string;
  sessionVersion: string;
  storageScope: string;
  storageKey: string;
  expiresAt: number;
}

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  remote.mockClear();
  await Promise.all(open.splice(0).map((close) => close()));
});

const fixture = async (pathBase = '', mode: 'keycloak' | 'guest' = 'keycloak') => {
  let now = Date.now();
  const provider: AuthenticationProvider = {
    authorizationUrl: async (callback, challenge) => {
      const url = new URL('/authorize', issuer);
      url.searchParams.set('state', challenge.state);
      url.searchParams.set('redirect_uri', callback.href);
      return url;
    },
    redeem: async (callback) => ({
      identity: { issuer, subject: callback.searchParams.get('code') ?? '' },
      accessToken: 'server-only-token',
      accessExpiresAt: now + 60 * 60 * 1000,
    }),
    refresh: async () => {
      throw new Error('Refresh failed');
    },
    logoutUrl: (callback) => new URL('/logout?return=' + encodeURIComponent(callback.href), issuer),
    adminAuthorization: async () => 'server-only-token',
  };
  const publicUrl = origin + pathBase;
  const authentication = new WebAuthentication(
    provider,
    publicUrl,
    () => now,
    createStorageProvisioning(master),
  );
  const server = createServer(
    mode === 'guest'
      ? createWebHandler(undefined, pathBase, publicUrl)
      : createWebHandler({ publicUrl, authentication }, pathBase),
  );
  server.listen(0, '127.0.0.1');
  open.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{
      status: number | undefined;
      authRequired: string | string[] | undefined;
      cookies: string[];
      location: string;
      body: string;
    }>((resolve, reject) => {
      request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: { Host: host, ...headers },
          agent: false,
        },
        (response) => {
          response.setEncoding('utf8');
          let body = '';
          response.on('data', (chunk: string) => (body += chunk));
          response.once('error', reject);
          response.once('end', () =>
            resolve({
              status: response.statusCode,
              authRequired: response.headers[authHeader],
              cookies: response.headers['set-cookie'] ?? [],
              location: response.headers.location ?? '',
              body,
            }),
          );
        },
      )
        .once('error', reject)
        .end();
    });
  const signIn = async (username: string, previous?: string) => {
    const start = await call(pathBase + '/auth/login');
    const pending = start.cookies[0]?.split(';')[0];
    const state = new URL(start.location).searchParams.get('state');
    expect(pending).toBeDefined();
    expect(new URL(start.location).searchParams.get('redirect_uri')).toBe(
      publicUrl + '/auth/callback',
    );
    const callback = await call(`${pathBase}/auth/callback?state=${state}&code=${username}`, {
      Cookie: [pending, previous].filter(Boolean).join('; '),
    });
    expect(callback).toMatchObject({ status: 303, location: pathBase + '/' });
    const cookie = callback.cookies[1]?.split(';')[0] ?? '';
    const bootstrap = await call(pathBase + '/auth/me', { Cookie: cookie, 'X-OpenSCP': '1' });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body).not.toContain('server-only-token');
    const session = JSON.parse(bootstrap.body) as TestBootstrap;
    return {
      cookie,
      session,
      headers: {
        Cookie: cookie,
        'X-OpenSCP': '1',
        'X-OpenSCP-Session-Version': session.sessionVersion,
      },
    };
  };
  return { call, signIn, elapse: (milliseconds: number) => (now += milliseconds) };
};

describe('Public Web gateway without a login', () => {
  it('serves the page and keeps remote requests in the visitor’s own session', async () => {
    const { call } = await fixture('/web', 'guest');
    const first = await call('/web/');
    const second = await call('/web/');
    expect(first.status).toBe(200);
    expect(first.body).toContain('<meta name="openscp-path-base" content="/web">');
    expect(first.body).not.toContain('name="openscp-mode"');
    expect(first.cookies[0]).toMatch(/^__Host-openscp-guest=/u);
    expect(first.cookies[0]).toMatch(/; Secure; HttpOnly; SameSite=Lax/u);
    const firstCookie = first.cookies[0]?.split(';')[0] ?? '';
    const secondCookie = second.cookies[0]?.split(';')[0] ?? '';
    expect(secondCookie).not.toBe(firstCookie);

    const headers = { 'X-OpenSCP': '1', Origin: origin };
    const list = '/web/api/remote/list';
    const missing = await call(list, headers, 'POST');
    expect(missing).toMatchObject({ status: 401, authRequired: undefined });
    expect(JSON.parse(missing.body)).toMatchObject({ error: 'session_expired' });
    expect(
      await call(
        list,
        { ...headers, Cookie: firstCookie, Origin: 'https://other.example.test' },
        'POST',
      ),
    ).toMatchObject({ status: 403 });
    expect(
      await call(list, { ...headers, Cookie: firstCookie, Host: 'localhost' }, 'POST'),
    ).toMatchObject({
      status: 403,
    });
    expect(remote).not.toHaveBeenCalled();

    expect(await call(list, { ...headers, Cookie: firstCookie }, 'POST')).toMatchObject({
      status: 204,
    });
    expect(await call(list, { ...headers, Cookie: secondCookie }, 'POST')).toMatchObject({
      status: 204,
    });
    expect(
      await call('/web/api/remote/file', { Cookie: firstCookie, 'Sec-Fetch-Site': 'same-origin' }),
    ).toMatchObject({ status: 204 });
    expect(remote.mock.calls[0]?.[3]).toMatchObject({ publicGuest: true });
    expect(remote.mock.calls[0]?.[3]).not.toBe(remote.mock.calls[1]?.[3]);
    expect(remote.mock.calls[0]?.[3]).toBe(remote.mock.calls[2]?.[3]);
    expect(await call('/web/auth/login')).toMatchObject({ status: 404 });
    expect(await call('/web/api/web/enterprise/catalog', headers)).toMatchObject({ status: 404 });
  });

  it('starts a new remote connection after a visitor cookie expires', async () => {
    const { call } = await fixture('/web', 'guest');
    const response = await call(
      '/web/api/remote/connect',
      { 'X-OpenSCP': '1', Origin: origin, Cookie: '__Host-openscp-guest=unknown' },
      'POST',
    );
    expect(response.status).toBe(204);
    expect(response.cookies[0]).toMatch(/^__Host-openscp-guest=/u);
    expect(remote.mock.calls[0]?.[3]).toMatchObject({ publicGuest: true });
  });
});

describe('Protected Web gateway', () => {
  it('keeps requests and auth redirects within a nested base path', async () => {
    const pathBase = '/tools/files';
    const { call, signIn } = await fixture(pathBase);
    expect(await call(pathBase + '?from=site')).toMatchObject({
      status: 308,
      location: pathBase + '/?from=site',
    });
    expect((await call('/auth/login')).status).toBe(404);
    expect((await call('/tools/files-extra/auth/login')).status).toBe(404);
    const alice = await signIn('alice');
    expect((await call(pathBase + '/api/remote/check', alice.headers)).status).toBe(204);
    expect(remote.mock.calls[0]?.[2].pathname).toBe('/api/remote/check');
    const exit = await call(
      pathBase + '/auth/logout',
      { ...alice.headers, Origin: origin, Accept: 'application/json' },
      'POST',
    );
    expect(exit.status).toBe(200);
    const logoutUrl = new URL(JSON.parse(exit.body).location);
    expect(logoutUrl.searchParams.get('return')).toBe(origin + pathBase + '/auth/signed-out');
    expect(await call(pathBase + '/auth/signed-out')).toMatchObject({
      status: 303,
      location: pathBase + '/',
    });
  });

  it('authenticates both API prefixes and native downloads and ignores spoofed proxy headers', async () => {
    const { call, signIn } = await fixture();
    for (const prefix of ['/api/remote/', '/api/sftp/', '/api/unsupported/']) {
      const response = await call(prefix + 'check', {
        'X-OpenSCP': '1',
        'X-OpenSCP-Session-Version': 'forged-version',
      });
      expect(response).toMatchObject({ status: 401, authRequired: '1' });
    }
    expect((await call('/api/remote/file', { 'Sec-Fetch-Site': 'same-origin' })).status).toBe(401);
    expect(
      (await call('/auth/login', { Host: 'attacker.example.test', 'X-Forwarded-Host': host }))
        .status,
    ).toBe(403);
    expect(remote).not.toHaveBeenCalled();

    const alice = await signIn('alice');
    for (const prefix of ['/api/remote/', '/api/sftp/']) {
      expect((await call(prefix + 'check', alice.headers)).status).toBe(204);
      expect(
        (
          await call(prefix + 'check', {
            ...alice.headers,
            Origin: 'https://attacker.example.test',
            Forwarded: 'host=web.example.test;proto=https',
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await call('/api/remote/file', {
          Cookie: alice.cookie,
          'Sec-Fetch-Site': 'same-origin',
        })
      ).status,
    ).toBe(204);
    expect((await call('/auth/me', { Cookie: alice.cookie })).status).toBe(403);
    expect((await call('/api/unsupported/check', alice.headers)).status).toBe(404);
    expect(remote).toHaveBeenCalledTimes(3);
  });

  it('uses separate owner and storage identities and rejects the previous tab version', async () => {
    const { call, signIn } = await fixture();
    const alice = await signIn('alice');
    await call('/api/remote/check', alice.headers);
    const aliceOwner = remote.mock.calls[0]?.[3];
    expect(aliceOwner?.signal.aborted).toBe(false);

    const otherBrowser = await signIn('alice');
    expect(otherBrowser.session.storageScope).toBe(alice.session.storageScope);
    expect(otherBrowser.session.storageKey).toBe(alice.session.storageKey);
    expect(otherBrowser.session.sessionVersion).not.toBe(alice.session.sessionVersion);
    expect(alice.cookie).not.toContain(alice.session.sessionVersion);

    const bob = await signIn('bob', alice.cookie);
    expect(bob.session.storageKey).not.toBe(alice.session.storageKey);
    expect(bob.session.storageScope).not.toBe(alice.session.storageScope);
    expect(aliceOwner?.signal.aborted).toBe(true);
    const stale = { ...alice.headers, Cookie: bob.cookie };
    expect(await call('/api/remote/check', stale)).toMatchObject({
      status: 401,
      authRequired: '1',
    });
    expect((await call('/auth/logout', { ...stale, Origin: origin }, 'POST')).status).toBe(401);
    expect((await call('/api/remote/check', otherBrowser.headers)).status).toBe(204);
    expect((await call('/api/remote/check', bob.headers)).status).toBe(204);
    const bobOwner = remote.mock.calls.at(-1)?.[3];
    expect(bobOwner?.signal.aborted).toBe(false);
    const exit = await call(
      '/auth/logout',
      { ...bob.headers, Origin: origin, Accept: 'application/json' },
      'POST',
    );
    expect(exit.status).toBe(200);
    expect(JSON.parse(exit.body)).toEqual({ location: expect.stringContaining('/logout') });
    expect(bobOwner?.signal.aborted).toBe(true);
    expect((await call('/api/remote/check', otherBrowser.headers)).status).toBe(204);
  });

  it('revokes the owner when renewal fails', async () => {
    const { call, signIn, elapse } = await fixture();
    const alice = await signIn('alice');
    expect((await call('/api/remote/check', alice.headers)).status).toBe(204);
    const owner = remote.mock.calls[0]?.[3];
    elapse(60 * 60 * 1000);
    expect(await call('/api/remote/check', alice.headers)).toMatchObject({
      status: 401,
      authRequired: '1',
    });
    expect(owner?.signal.aborted).toBe(true);
  });

  it('derives distinct keys for the same subject across issuers', () => {
    const derive = createStorageProvisioning(master);
    expect(derive({ issuer, subject: 'shared' }).storageKey).not.toBe(
      derive({ issuer: issuer + '-other', subject: 'shared' }).storageKey,
    );
  });
});
