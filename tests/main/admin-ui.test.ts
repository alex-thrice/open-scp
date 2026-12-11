// @vitest-environment node
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAdminUiConfiguration } from '../../src/admin-ui/server/configuration';
import { createAdminUiHandler } from '../../src/admin-ui/server/handler';
import type { AuthenticationProvider } from '../../src/web-server/keycloak';
import { WebAuthentication } from '../../src/web-server/web-authentication';

const origin = 'https://admin.example.test';
const issuer = 'https://login.example.test/realms/sandbox';
const me = '/api/v1/admin/me';
const directoryPage = {
  items: [],
  offset: 0,
  limit: 25,
  hasMore: false,
  refreshedAt: '2026-12-10T00:00:00.000Z',
};
const keycloak = {
  authorizationUrl: async (callback, challenge) =>
    new URL(
      issuer + '/login?' + new URLSearchParams({ state: challenge.state, callback: callback.href }),
    ),
  redeem: async () => ({
    identity: { issuer, subject: 'admin-1' },
    accessToken: 'internal-token',
    accessExpiresAt: Date.now() + 300_000,
  }),
  logoutUrl: (callback) => new URL(issuer + '/logout?return=' + encodeURIComponent(callback.href)),
  adminAuthorization: async () => 'Bearer internal-token',
  refresh: async () => {
    throw new Error('Refresh not expected');
  },
} satisfies AuthenticationProvider;
const host = new URL(origin).host;
const close: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(close.splice(0).map((closeServer) => closeServer()));
});

const run = async (
  prefix = 'openscp-admin',
  options: {
    staticRoot?: URL;
    draining?: AbortSignal;
    pathBase?: string;
    apiPathBase?: string;
  } = {},
) => {
  const { pathBase = '', apiPathBase = '', ...handlerOptions } = options;
  const resolved = {
    identityStatus: 200,
    healthStatus: 200,
    healthProbe: undefined as (() => Promise<Response>) | undefined,
    directoryStatus: 200,
    directoryError: 'directory_unavailable',
    catalog: undefined as (() => Response) | undefined,
    access: undefined as (() => Response) | undefined,
    operations: undefined as (() => Response) | undefined,
  };
  const transport = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.startsWith(apiPathBase + '/')) return new Response(null, { status: 404 });
    const path = url.pathname.slice(apiPathBase.length);
    if (path === '/health/ready') {
      return (
        resolved.healthProbe?.() ??
        Response.json({ status: 'ok' }, { status: resolved.healthStatus })
      );
    }
    if (path.startsWith('/api/v1/admin/catalog/') && resolved.catalog) return resolved.catalog();
    if (
      (path.startsWith('/api/v1/admin/access/') || path.startsWith('/api/v1/admin/assignments')) &&
      resolved.access
    )
      return resolved.access();
    if (
      (path.startsWith('/api/v1/admin/audit') || path.startsWith('/api/v1/admin/sessions')) &&
      resolved.operations
    )
      return resolved.operations();
    if (path.startsWith('/api/v1/admin/directory/')) {
      return resolved.directoryStatus === 200
        ? Response.json({ ...directoryPage, ignored: 'untrusted-extra-field' })
        : Response.json(
            { error: resolved.directoryError, secret: 'private' },
            { status: resolved.directoryStatus },
          );
    }
    return Response.json(
      {
        issuer,
        subject: 'admin-1',
        roles: ['catalog-admin'],
        ignored: 'untrusted-extra-field',
      },
      {
        headers: { 'Set-Cookie': 'upstream=fake', Location: 'https://evil.example.test' },
        status: resolved.identityStatus,
      },
    );
  });
  const publicUrl = new URL(origin + pathBase + '/');
  const authentication = new WebAuthentication(
    keycloak,
    publicUrl.href,
    Date.now,
    undefined,
    prefix,
  );
  const server = createServer();
  server.listen(0, '127.0.0.1');
  close.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  server.on(
    'request',
    createAdminUiHandler({
      authentication,
      publicUrl,
      apiUrl: new URL('http://admin:8080' + apiPathBase),
      staticRoot: new URL('../../src/admin-ui/', import.meta.url),
      transport,
      listenPort: port,
      ...handlerOptions,
    }),
  );
  const call = (
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
    payload?: string,
  ) =>
    new Promise<{
      status: number | undefined;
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
          headers: {
            Host: host,
            ...headers,
            ...(payload === undefined
              ? {}
              : { 'Content-Length': String(Buffer.byteLength(payload)) }),
          },
          agent: false,
        },
        (response) => {
          response.setEncoding('utf8');
          let body = '';
          response.on('data', (part: string) => (body += part));
          response.once('error', reject);
          response.once('end', () =>
            resolve({
              status: response.statusCode,
              cookies: response.headers['set-cookie'] ?? [],
              location: response.headers.location ?? '',
              body,
            }),
          );
        },
      )
        .once('error', reject)
        .end(payload);
    });
  const signIn = async () => {
    const initial = await call(pathBase + '/auth/login');
    expect(initial.status).toBe(303);
    expect(initial.cookies[0]).toMatch(new RegExp(`^__Host-${prefix}-oidc=`));
    const state = new URL(initial.location).searchParams.get('state');
    const callback = await call(pathBase + '/auth/callback?state=' + state + '&code=fake', {
      Cookie: initial.cookies[0]?.split(';')[0] ?? '',
    });
    expect(callback.status).toBe(303);
    expect(callback.location).toBe(pathBase + '/');
    const cookie = callback.cookies[1]?.split(';')[0] ?? '';
    expect(cookie).toMatch(new RegExp(`^__Host-${prefix}-session=`));
    const bootstrap = await call(pathBase + '/auth/me', { Cookie: cookie, 'X-OpenSCP': '1' });
    expect(bootstrap.status).toBe(200);
    const { sessionVersion } = JSON.parse(bootstrap.body) as { sessionVersion: string };
    expect(sessionVersion).not.toBe(cookie.split('=')[1]);
    return {
      cookie,
      headers: { Cookie: cookie, 'X-OpenSCP': '1', 'X-OpenSCP-Session-Version': sessionVersion },
    };
  };
  return { call, signIn, transport, resolved, port };
};

describe('Admin UI BFF', () => {
  it('mounts the console, sign-in flow, API proxy, and health probes under configured paths', async () => {
    const pathBase = '/ops/console';
    const apiPathBase = '/services/admin';
    const { call, port, signIn, transport } = await run('openscp-admin', { pathBase, apiPathBase });

    expect(await call(pathBase + '?source=site')).toMatchObject({
      status: 308,
      location: pathBase + '/?source=site',
    });
    expect(await call('/')).toMatchObject({ status: 404 });
    expect(await call(pathBase + '-other/')).toMatchObject({ status: 404 });
    expect(await call(pathBase + '/', { Host: 'different.example.test' })).toMatchObject({
      status: 403,
    });
    expect(await call(pathBase + '/')).toMatchObject({
      status: 200,
      body: expect.stringContaining(`<meta name="openscp-path-base" content="${pathBase}">`),
    });
    expect(await call('/auth/login')).toMatchObject({ status: 404 });
    const login = await call(pathBase + '/auth/login');
    expect(new URL(login.location).searchParams.get('callback')).toBe(
      origin + pathBase + '/auth/callback',
    );
    expect(await call(pathBase + '/auth/signed-out')).toMatchObject({
      status: 303,
      location: pathBase + '/',
    });

    expect(await call(pathBase + '/health/ready', { Host: '127.0.0.1:' + port })).toMatchObject({
      status: 200,
    });
    expect(await call('/health/ready')).toMatchObject({ status: 404 });
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + apiPathBase + '/health/ready'),
      expect.objectContaining({ redirect: 'error' }),
    );
    const { headers } = await signIn();
    expect(await call(pathBase + me, headers)).toMatchObject({ status: 200 });
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + apiPathBase + me),
      expect.objectContaining({
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
      }),
    );
    const logout = await call(
      pathBase + '/auth/logout',
      { ...headers, Origin: origin, Accept: 'application/json' },
      'POST',
    );
    expect(logout.status).toBe(200);
    const { location } = JSON.parse(logout.body) as { location: string };
    expect(new URL(location).searchParams.get('return')).toBe(
      origin + pathBase + '/auth/signed-out',
    );
  });

  it('only serves direct GET and HEAD health probes under the public or loopback Host', async () => {
    const { call, port, transport } = await run();
    expect(await call('/health/live', {}, 'HEAD')).toMatchObject({ status: 200, body: '' });
    expect(await call('/health/live', { Host: '127.0.0.1:' + port })).toMatchObject({
      status: 200,
    });
    expect(
      await call('/health/ready', { Host: 'openscp-admin-ui:' + port, 'X-Forwarded-Host': host }),
    ).toMatchObject({ status: 403 });
    expect(await call(me, { Host: '127.0.0.1:' + port })).toMatchObject({ status: 403 });
    for (const path of ['/health/ready?detail=1', '/health/live?', '/section/../health/live']) {
      expect(await call(path)).toMatchObject({ status: 404 });
    }
    expect(await call('/health/ready', {}, 'POST')).toMatchObject({ status: 404 });
    expect(await call('/metrics')).toMatchObject({ status: 404 });
    expect(transport).not.toHaveBeenCalled();

    expect(await call('/health/ready', { Host: 'localhost:' + port }, 'HEAD')).toMatchObject({
      status: 200,
      body: '',
    });
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      new URL('http://admin:8080/health/ready'),
      expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
    );
  });

  it('reports an absent UI build as unready without calling Admin API', async () => {
    const { call, transport } = await run('openscp-admin', {
      staticRoot: new URL('../../src/admin-ui/absent-build/', import.meta.url),
    });
    expect(await call('/health/ready')).toMatchObject({
      status: 503,
      body: JSON.stringify({ error: 'service_unavailable' }),
    });
    expect(await call('/health/live')).toMatchObject({ status: 200 });
    expect(transport).not.toHaveBeenCalled();
  });

  it('coalesces slow upstream probes inside the readiness budget while live stays independent', async () => {
    const { call, resolved, transport } = await run();
    resolved.healthProbe = () => new Promise(() => undefined);
    const first = call('/health/ready');
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const second = call('/health/ready', {}, 'HEAD');
    expect(await call('/health/live')).toMatchObject({ status: 200 });
    expect(await first).toMatchObject({ status: 503 });
    expect(await second).toMatchObject({ status: 503, body: '' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.lastCall?.[1]?.signal?.reason).toMatchObject({ name: 'TimeoutError' });

    resolved.healthProbe = undefined;
    expect(await call('/health/ready')).toMatchObject({ status: 200 });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('fails an in-flight readiness check when draining and skips later upstream checks', async () => {
    const draining = new AbortController();
    const { call, resolved, transport } = await run('openscp-admin', { draining: draining.signal });
    resolved.healthProbe = () => new Promise(() => undefined);
    const checked = call('/health/ready');
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    draining.abort();
    expect(await checked).toMatchObject({ status: 503 });
    expect(transport.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    expect(await call('/health/ready')).toMatchObject({ status: 503 });
    expect(await call('/health/live')).toMatchObject({ status: 200 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('only sends the server token to allowlisted API paths and strips upstream headers', async () => {
    const { call, signIn, transport } = await run();
    expect((await call(me, { 'X-OpenSCP': '1' })).status).toBe(401);
    const { headers } = await signIn();
    expect((await call(me, { ...headers, Origin: 'https://evil.example.test' })).status).toBe(403);
    expect((await call(me, { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect(
      (await call(me, { ...headers, Host: 'evil.example.test', 'X-Forwarded-Host': host })).status,
    ).toBe(403);
    expect((await call(me, headers, 'POST')).status).toBe(405);
    expect((await call(me + '?target=evil', headers)).status).toBe(403);
    expect((await call('/api/v1/me', headers)).status).toBe(404);
    expect((await call('/internal/v1/access/check', headers)).status).toBe(404);
    expect((await call(me, { Cookie: headers.Cookie })).status).toBe(403);
    expect(transport).not.toHaveBeenCalled();

    const result = await call(me, { ...headers, Authorization: 'Bearer from-browser' });
    expect(result.status).toBe(200);
    expect(result.cookies).toEqual([]);
    expect(result.location).toBe('');
    expect(result.body).not.toContain('internal-token');
    expect(JSON.parse(result.body)).toEqual({
      issuer,
      subject: 'admin-1',
      roles: ['catalog-admin'],
    });
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      new URL('http://admin:8080' + me),
      expect.objectContaining({
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
        redirect: 'error',
      }),
    );
  });

  it('keeps Web and Admin cookies separate and rejects stale versions on logout', async () => {
    const web = await run('openscp');
    const admin = await run();
    const browserWeb = await web.signIn();
    const browserAdmin = await admin.signIn();
    expect(browserWeb.cookie.split('=')[0]).toBe('__Host-openscp-session');
    expect(browserAdmin.cookie.split('=')[0]).toBe('__Host-openscp-admin-session');
    expect(
      (await admin.call('/auth/me', { Cookie: browserWeb.cookie, 'X-OpenSCP': '1' })).status,
    ).toBe(401);

    const Cookie = browserAdmin.cookie + '; ' + browserWeb.cookie;
    const stale = { ...browserWeb.headers, Cookie };
    expect((await admin.call(me, stale)).status).toBe(401);
    expect((await admin.call('/auth/logout', { ...stale, Origin: origin }, 'POST')).status).toBe(
      401,
    );

    const valid = { ...browserAdmin.headers, Cookie };
    expect((await admin.call('/auth/logout', valid, 'POST')).status).toBe(403);
    const result = await admin.call(
      '/auth/logout',
      { ...valid, Origin: origin, Accept: 'application/json' },
      'POST',
    );
    expect(result.status).toBe(200);
    expect(result.cookies.every((cookie) => cookie.startsWith('__Host-openscp-admin-'))).toBe(true);
    expect((await admin.call(me, valid)).status).toBe(401);
    expect((await web.call(me, { ...browserWeb.headers, Cookie })).status).toBe(200);
  });

  it('reports role and dependency refusals without forwarding upstream error bodies', async () => {
    const { call, signIn, resolved } = await run();
    const { headers } = await signIn();
    resolved.identityStatus = 403;
    const denied = await call(me, headers);
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toEqual({ error: 'forbidden' });

    expect((await call('/health/ready')).status).toBe(200);
    resolved.healthStatus = 503;
    const readiness = await call('/health/ready');
    expect(readiness.status).toBe(503);
    expect(JSON.parse(readiness.body)).toEqual({ error: 'service_unavailable' });
    expect((await call('/health/live')).status).toBe(200);
  });

  it('forwards only canonical directory paths and validated pagination with the server token', async () => {
    const { call, signIn, transport } = await run();
    const { headers } = await signIn();
    const directory = '/api/v1/admin/directory';
    const list = directory + '/groups?search=%20team%20&limit=20&offset=3';
    const response = await call(list, { ...headers, Authorization: 'Bearer from-browser' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual(directoryPage);
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + directory + '/groups?offset=3&limit=20&search=team'),
      expect.objectContaining({
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
        redirect: 'error',
      }),
    );
    const memberships = directory + '/users/f%3Astorage%3Auser/groups?offset=2';
    expect((await call(memberships, headers)).status).toBe(200);
    expect(transport).toHaveBeenLastCalledWith(
      new URL(
        'http://admin:8080' + directory + '/users/f%3Astorage%3Auser/groups?offset=2&limit=25',
      ),
      expect.any(Object),
    );
    for (const path of [
      '/groups?redirect=https%3A%2F%2Fexample.test',
      '/users?limit=101',
      '/groups?offset=1&offset=2',
      '/users/record%2Fchild',
      '/subject?issuer=other',
      '/groups/record/members?search=team',
    ]) {
      expect((await call(directory + path, headers)).status, path).toBe(400);
    }
    expect((await call(directory + '/users/record/other', headers)).status).toBe(404);
    expect((await call(list, { ...headers, Origin: 'https://evil.example.test' })).status).toBe(
      403,
    );
    expect((await call(list, headers, 'POST')).status).toBe(405);
    expect((await call(list, { 'X-OpenSCP': '1' })).status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('passes safe directory errors without leaking upstream error bodies', async () => {
    const { call, signIn, resolved } = await run();
    const { headers } = await signIn();
    const path = '/api/v1/admin/directory/groups/group-id';
    for (const [status, code, expected] of [
      [400, 'directory_query_too_broad', 'directory_query_too_broad'],
      [400, 'upstream-service-credential', 'invalid_request'],
      [404, 'private-record', 'not_found'],
      [503, 'directory_not_configured', 'directory_not_configured'],
      [503, 'upstream-service-credential', 'directory_unavailable'],
    ] as const) {
      resolved.directoryStatus = status;
      resolved.directoryError = code;
      const requestPath = status === 400 ? '/api/v1/admin/directory/groups?search=team' : path;
      const response = await call(requestPath, headers);
      expect(response.status).toBe(status);
      expect(JSON.parse(response.body)).toEqual({ error: expected });
    }
  });

  it('only proxies catalog changes with the expected Origin and validated input', async () => {
    const { call, signIn, transport, resolved } = await run();
    const { headers } = await signIn();
    const target = '/api/v1/admin/catalog/credentials';
    const input = {
      name: 'stage 6 credential',
      secret: { kind: 'password', username: 'test-user', password: 'write-only-fixture' },
    };
    const write = JSON.stringify(input);
    const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };

    expect((await call(target, jsonHeaders, 'POST', write)).status).toBe(403);
    expect(
      (await call(target, { ...jsonHeaders, Origin: 'https://evil.example.test' }, 'POST', write))
        .status,
    ).toBe(403);
    expect(
      (await call(target + '?dest=other', { ...jsonHeaders, Origin: origin }, 'POST', write))
        .status,
    ).toBe(403);
    expect((await call(target, { ...headers, Origin: origin }, 'POST', write)).status).toBe(400);
    expect(
      (
        await call(
          target,
          { ...jsonHeaders, Origin: origin },
          'POST',
          JSON.stringify({
            ...input,
            override: true,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await call(target, { ...jsonHeaders, Origin: origin }, 'POST', 'x'.repeat(65_537))).status,
    ).toBe(413);
    expect(transport).not.toHaveBeenCalled();

    const metadata = {
      id: '00000000-0000-4000-8000-000000000022',
      name: input.name,
      kind: 'password',
      version: 1,
    };
    resolved.catalog = () =>
      Response.json(
        {
          ...metadata,
          secret: input.secret,
          password: input.secret.password,
        },
        {
          status: 201,
          headers: { 'Set-Cookie': 'upstream=fake', Location: 'https://evil.example.test' },
        },
      );
    const created = await call(
      target,
      { ...jsonHeaders, Origin: origin, Authorization: 'Bearer from-browser' },
      'POST',
      write,
    );
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body)).toEqual(metadata);
    expect(created.cookies).toEqual([]);
    expect(created.location).toBe('');
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + target),
      expect.objectContaining({
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer internal-token',
          'Content-Type': 'application/json',
        },
        body: write,
      }),
    );

    resolved.catalog = () =>
      Response.json({ error: 'credential_in_use', secret: input.secret }, { status: 409 });
    const conflict = await call(
      target + '/' + metadata.id,
      { ...headers, Origin: origin },
      'DELETE',
    );
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.body)).toEqual({ error: 'credential_in_use' });
    resolved.catalog = () => new Response(null, { status: 204 });
    const deleted = await call(
      target + '/' + metadata.id,
      { ...headers, Origin: origin },
      'DELETE',
    );
    expect(deleted).toMatchObject({ status: 204, body: '' });
  });

  it('cuts diagnostic fields from connection checks and disallows unrelated paths', async () => {
    const { call, signIn, transport, resolved } = await run();
    const { headers } = await signIn();
    const target = '/api/v1/admin/catalog/connections/00000000-0000-4000-8000-000000000011/check';
    const check = { ok: false, code: 'tls_validation_failed' };
    resolved.catalog = () => Response.json({ ...check, host: 'hidden', secret: 'private' });

    expect((await call(target, { ...headers, Origin: origin }, 'GET')).status).toBe(405);
    expect((await call(target + '/more', { ...headers, Origin: origin }, 'POST')).status).toBe(404);
    expect(
      (
        await call(
          target,
          { ...headers, Origin: origin, 'Content-Type': 'application/json' },
          'POST',
          '{}',
        )
      ).status,
    ).toBe(400);
    expect(transport).not.toHaveBeenCalled();

    const checked = await call(target, { ...headers, Origin: origin }, 'POST');
    expect(checked.status).toBe(200);
    expect(JSON.parse(checked.body)).toEqual(check);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      new URL('http://admin:8080' + target),
      expect.objectContaining({
        method: 'POST',
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
      }),
    );
  });

  it('requires a valid issuer and HTTPS outside the local API network', () => {
    const base = {
      OPENSCP_ADMIN_ISSUER: issuer,
      OPENSCP_ADMIN_UI_PUBLIC_URL: origin,
      OPENSCP_ADMIN_API_URL: 'http://admin:8080',
      OPENSCP_ADMIN_UI_LISTEN_PORT: '8081',
    };
    expect(parseAdminUiConfiguration(base)).toMatchObject({
      auth: { client: { kind: 'public', id: 'openscp-admin-ui' } },
      host: '127.0.0.1',
      listenPort: 8081,
    });
    expect(() =>
      parseAdminUiConfiguration({ ...base, OPENSCP_ADMIN_API_URL: 'http://evil.example.test' }),
    ).toThrow('OPENSCP_ADMIN_API_URL');
    expect(() =>
      parseAdminUiConfiguration({ ...base, OPENSCP_ADMIN_ISSUER: issuer + '/' }),
    ).toThrow('OPENSCP_ADMIN_ISSUER');
    expect(() =>
      parseAdminUiConfiguration({ ...base, OPENSCP_ADMIN_UI_LISTEN_PORT: '65536' }),
    ).toThrow('OPENSCP_ADMIN_UI_LISTEN_PORT');
  });

  it('selects default mount paths and validates explicit public path and root overrides', () => {
    const base = {
      OPENSCP_ADMIN_ISSUER: issuer,
      OPENSCP_ADMIN_UI_PUBLIC_URL: origin,
      OPENSCP_ADMIN_API_URL: 'http://admin:8080/admin',
    };
    expect(parseAdminUiConfiguration(base)).toMatchObject({
      pathBase: '/admin-ui',
      publicUrl: new URL(origin + '/admin-ui/'),
      apiUrl: new URL('http://admin:8080/admin'),
    });
    expect(
      parseAdminUiConfiguration({
        ...base,
        OPENSCP_ADMIN_UI_PATH_BASE: '/ops/console/',
        OPENSCP_ADMIN_UI_PUBLIC_URL: origin + '/ops/console',
        OPENSCP_ADMIN_API_URL: 'https://api.example.test/internal/admin/',
      }),
    ).toMatchObject({
      pathBase: '/ops/console',
      publicUrl: new URL(origin + '/ops/console/'),
      apiUrl: new URL('https://api.example.test/internal/admin/'),
    });
    expect(
      parseAdminUiConfiguration({
        ...base,
        OPENSCP_ADMIN_UI_PATH_BASE: '/',
        OPENSCP_ADMIN_API_URL: 'http://admin:8080',
      }),
    ).toMatchObject({
      pathBase: '',
      publicUrl: new URL(origin),
      apiUrl: new URL('http://admin:8080'),
    });
    expect(() =>
      parseAdminUiConfiguration({ ...base, OPENSCP_ADMIN_UI_PUBLIC_URL: origin + '/other' }),
    ).toThrow('OPENSCP_ADMIN_UI_PUBLIC_URL');
    expect(() =>
      parseAdminUiConfiguration({ ...base, OPENSCP_ADMIN_UI_PATH_BASE: '//other' }),
    ).toThrow('OPENSCP_ADMIN_UI_PATH_BASE');
  });

  it('validates assignment mutations and forwards only the authenticated token and documented fields', async () => {
    const { call, signIn, transport, resolved } = await run();
    const { headers } = await signIn();
    const collection = '/api/v1/admin/assignments';
    const id = '00000000-0000-4000-8000-000000000011';
    const input = {
      subjectType: 'group',
      externalId: 'group-from-directory',
      folderId: '00000000-0000-4000-8000-000000000022',
      connectionId: null,
      permissions: ['read', 'edit'],
      validFrom: null,
      validUntil: null,
    };
    const good = { ...headers, Origin: origin, 'Content-Type': 'application/json' };
    const record = { id, issuer, ...input };
    expect((await call(collection, headers, 'POST', JSON.stringify(input))).status).toBe(403);
    expect(
      (
        await call(
          collection,
          { ...good, Origin: 'https://evil.example.test' },
          'POST',
          JSON.stringify(input),
        )
      ).status,
    ).toBe(403);
    expect((await call(collection + '/' + id, good, 'PATCH', JSON.stringify(input))).status).toBe(
      405,
    );
    expect(
      (await call(collection + '/invalid-id', good, 'PUT', JSON.stringify(input))).status,
    ).toBe(404);
    for (const body of [
      { ...input, issuer: 'https://untrusted.example.test' },
      { ...input, connectionId: id },
      { ...input, permissions: ['terminal'] },
      { ...input, validFrom: '2027-01-03T00:00:00Z', validUntil: '2027-01-02T00:00:00Z' },
    ]) {
      expect((await call(collection, good, 'POST', JSON.stringify(body))).status).toBe(400);
    }
    expect((await call(collection, good, 'POST', 'x'.repeat(65_537))).status).toBe(413);
    expect(transport).not.toHaveBeenCalled();

    resolved.access = () => Response.json({ ...record, private: 'do not expose' }, { status: 201 });
    const created = await call(
      collection,
      { ...good, Authorization: 'Bearer from-browser' },
      'POST',
      JSON.stringify(input),
    );
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body)).toEqual(record);
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + collection),
      expect.objectContaining({
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer internal-token',
          'Content-Type': 'application/json',
        },
      }),
    );
    expect(JSON.parse(String(transport.mock.lastCall?.[1]?.body))).toEqual(input);

    resolved.access = () => Response.json({ ...record, permissions: ['delete'] });
    const updated = await call(
      collection + '/' + id,
      good,
      'PUT',
      JSON.stringify({ ...input, permissions: ['delete'] }),
    );
    expect(updated.status).toBe(200);
    expect(JSON.parse(updated.body)).toEqual({ ...record, permissions: ['delete'] });

    resolved.access = () =>
      Response.json({ items: [{ ...record, hiddenField: 17 }], private: true });
    const listed = await call(collection, headers);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toEqual({ items: [record] });

    resolved.access = () => new Response(null, { status: 204 });
    expect(
      await call(collection + '/' + id, { ...headers, Origin: origin }, 'DELETE'),
    ).toMatchObject({ status: 204, body: '' });
  });

  it('only proxies valid access targets and effective checks for the authenticated session', async () => {
    const { call, signIn, resolved, transport } = await run();
    const { headers } = await signIn();
    const targets = '/api/v1/admin/access/targets';
    const effective = '/api/v1/admin/access/effective';
    const folderId = '00000000-0000-4000-8000-000000000011';
    const folder = { id: folderId, name: 'Projects', parentId: null };
    const input = { subjectId: 'user-from-directory', folderId, connectionId: null };
    const options = { ...headers, Origin: origin, 'Content-Type': 'application/json' };
    const source = {
      permission: 'read',
      assignmentId: '00000000-0000-4000-8000-000000000022',
      externalId: 'group-from-directory',
      subjectType: 'group',
      folderId,
      validFrom: null,
      validUntil: null,
    };

    expect((await call(targets, { 'X-OpenSCP': '1' })).status).toBe(401);
    expect((await call(effective, options)).status).toBe(405);
    expect(
      (await call(effective + '?extra=value', options, 'POST', JSON.stringify(input))).status,
    ).toBe(403);
    expect(
      (await call(effective, options, 'POST', JSON.stringify({ ...input, folderId: null }))).status,
    ).toBe(400);
    expect(transport).not.toHaveBeenCalled();

    resolved.access = () =>
      Response.json({ folders: [{ ...folder, secret: 'private' }], connections: [] });
    const targetList = await call(targets, headers);
    expect(targetList.status).toBe(200);
    expect(JSON.parse(targetList.body)).toEqual({ folders: [folder], connections: [] });

    resolved.access = () =>
      Response.json({
        permissions: ['read'],
        sources: [{ ...source, extra: 'private' }],
        token: 'private',
      });
    const checked = await call(effective, options, 'POST', JSON.stringify(input));
    expect(checked.status).toBe(200);
    expect(JSON.parse(checked.body)).toEqual({ permissions: ['read'], sources: [source] });

    resolved.access = () => Response.json({ upstreamMessage: 'private' }, { status: 403 });
    expect(await call(effective, options, 'POST', JSON.stringify(input))).toMatchObject({
      status: 403,
      body: JSON.stringify({ error: 'forbidden' }),
    });
  });

  it('proxies session termination only as an authenticated same-origin command', async () => {
    const { call, signIn, transport, resolved } = await run();
    const { headers } = await signIn();
    const id = '00000000-0000-4000-8000-000000000022';
    const target = '/api/v1/admin/sessions/' + id + '/terminate';
    const jsonHeaders = { ...headers, Origin: origin, 'Content-Type': 'application/json' };
    expect((await call(target, headers)).status).toBe(405);
    expect((await call(target, headers, 'POST')).status).toBe(403);
    expect(
      (await call(target, { ...jsonHeaders, Origin: 'https://other.example.test' }, 'POST', '{}'))
        .status,
    ).toBe(403);
    expect((await call(target, jsonHeaders, 'POST', '{"otherId":"ignored"}')).status).toBe(400);
    expect((await call(target.replace(id, 'malformed'), jsonHeaders, 'POST')).status).toBe(404);
    expect(transport).not.toHaveBeenCalled();

    resolved.operations = () =>
      Response.json({ requested: true, internalToken: 'hidden' }, { status: 202 });
    expect(await call(target, jsonHeaders, 'POST', '{}')).toMatchObject({
      status: 202,
      body: JSON.stringify({ requested: true }),
    });
    expect(await call(target, { ...headers, Origin: origin }, 'POST')).toMatchObject({
      status: 202,
      body: JSON.stringify({ requested: true }),
    });
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + target),
      expect.objectContaining({
        method: 'POST',
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
      }),
    );
  });

  it('allows only documented audit query filters and strips non-contract response fields', async () => {
    const { call, signIn, transport, resolved } = await run();
    const { headers } = await signIn();
    const target = '/api/v1/admin/audit';
    const event = {
      id: '00000000-0000-4000-8000-000000000011',
      requestId: '00000000-0000-4000-8000-000000000022',
      issuer,
      subject: 'user-from-directory',
      action: 'login',
      outcome: 'success',
      targetId: null,
      reason: null,
      occurredAt: '2026-12-10T00:00:00.000Z',
    };

    for (const query of [
      'limit=201',
      'limit=2&limit=1',
      'limit=2e2',
      'secret=value',
      'outcome=invalid',
      'from=2026-12-11T00:00:00Z&until=2026-12-10T00:00:00Z',
    ]) {
      expect((await call(target + '?' + query, headers)).status, query).toBe(400);
    }
    expect((await call(target + '/file-operations', { 'X-OpenSCP': '1' })).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();

    resolved.operations = () => Response.json({ items: [{ ...event, token: 'hidden' }] });
    const queried = target + '?subject=user-from-directory&action=login&limit=12';
    const history = await call(queried, headers);
    expect(history.status).toBe(200);
    expect(JSON.parse(history.body)).toEqual({ items: [event] });
    expect(transport).toHaveBeenLastCalledWith(
      new URL('http://admin:8080' + queried),
      expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer internal-token' },
      }),
    );

    resolved.operations = () => Response.json({ error: 'private' }, { status: 403 });
    expect(await call(target + '/file-operations?limit=1', headers)).toMatchObject({
      status: 403,
      body: JSON.stringify({ error: 'forbidden' }),
    });
  });
});
