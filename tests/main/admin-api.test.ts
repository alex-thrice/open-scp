// @vitest-environment node
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAdminAuthenticator } from '../../src/admin-api/authorization';
import { createAdminHandler, type AdminRepository } from '../../src/admin-api/router';
import { withSwaggerUi } from '../../src/admin-api/swagger';

const issuer = 'https://identity.example.test/realms/openscp';
const audience = 'openscp-admin-api';
const clientId = 'openscp-admin-ui';
const cliClientId = 'openscp-admin-cli';
const user = 'fixture-admin-subject';
const protocol = 'sftp';
const folderId = '8e3f7689-3fe0-4b79-9c58-c9d85d3865ab';
const connectionId = 'ff7572df-c521-4cb0-85cb-0959b8beb81c';
const assignmentId = '787f103e-af2a-4643-955a-3c475517aca3';
const permissions = ['view', 'read'] satisfies ('view' | 'read')[];
const catalog = {
  folders: [{ id: folderId, parentId: null, name: 'Reports' }],
  connections: [{ id: connectionId, folderId, name: 'Archive', protocol, enabled: true }],
} satisfies Awaited<ReturnType<AdminRepository['catalog']>>;
const assignments = {
  items: [
    {
      id: assignmentId,
      subjectType: 'group',
      issuer,
      externalId: 'group-1',
      folderId,
      connectionId: null,
      permissions,
      validFrom: null,
      validUntil: null,
    },
  ],
} satisfies Awaited<ReturnType<AdminRepository['assignments']>>;
type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let key: KeyPair;
let wrongKey: KeyPair;
const cleanup: (() => Promise<void>)[] = [];

beforeAll(async () => {
  [key, wrongKey] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
});

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

interface TokenOptions {
  roles?: string[];
  outsideRoles?: boolean;
  type?: string;
  azp?: string;
  aud?: string;
  iss?: string;
  lifetime?: number;
  key?: KeyPair;
  emptySubject?: boolean;
}

const sign = ({
  roles = ['catalog-admin'],
  outsideRoles,
  type = 'Bearer',
  azp = clientId,
  aud = audience,
  iss = issuer,
  lifetime = 60,
  key: signWith = key,
  emptySubject,
}: TokenOptions = {}) =>
  new SignJWT({
    typ: type,
    azp,
    ...(outsideRoles
      ? {
          realm_access: { roles },
          resource_access: { 'unrelated-app': { roles } },
        }
      : { resource_access: { [audience]: { roles } } }),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'admin-key' })
    .setIssuer(iss)
    .setSubject(emptySubject ? '' : user)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + lifetime)
    .sign(signWith.privateKey);

const fixture = async ({
  unavailableKeys = false,
  drainSignal,
  pathBase = '',
}: { unavailableKeys?: boolean; drainSignal?: AbortSignal; pathBase?: string } = {}) => {
  const keys = [
    { ...(await exportJWK(key.publicKey)), kid: 'admin-key', alg: 'RS256', use: 'sig' },
  ];
  const fetchKeys = vi.fn<typeof fetch>(async (url, init) => {
    expect(url.toString()).toBe(issuer + '/protocol/openid-connect/certs');
    expect(init?.redirect).toBe('error');
    return unavailableKeys ? new Response(null, { status: 503 }) : Response.json({ keys });
  });
  const repository = {
    ready: vi.fn(async () => true),
    catalog: vi.fn(async () => ({
      folders: catalog.folders,
      connections: catalog.connections.map((item) => ({ ...item, password: 'fixture-secret' })),
    })),
    assignments: vi.fn(async () => assignments),
    configuration: vi.fn(async () => ({ revision: 1 })),
  } satisfies AdminRepository;
  const handler = createAdminHandler({
    authenticate: createAdminAuthenticator(
      { issuer, authorizedClientIds: [clientId, cliClientId] },
      fetchKeys,
    ),
    repository,
    pathBase,
    ...(drainSignal && { drainSignal }),
  });
  const server = createServer(withSwaggerUi(handler, pathBase));
  server.listen(0, '127.0.0.1');
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, token?: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (token) headers.set('Authorization', 'Bearer ' + token);
    return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  };
  return { call, fetchKeys, repository };
};

const pendingReadiness = () => {
  let resolve: (value: boolean) => void = () => undefined;
  const promise = new Promise<boolean>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};

const admin = '/api/v1/admin';

describe('OpenSCP Admin API', () => {
  it.each(['/admin', '/tools/api'])('serves the API and Swagger under %s', async (pathBase) => {
    const { call } = await fixture({ pathBase });
    expect((await call('/health/live')).status).toBe(404);
    expect((await call(pathBase + '-other/health/live')).status).toBe(404);
    expect((await call(pathBase + '/health/live')).status).toBe(200);
    expect((await call(pathBase + admin + '/me')).status).toBe(401);
    expect((await call(pathBase + admin + '/me', await sign())).status).toBe(200);

    const redirect = await call(pathBase + '/docs', undefined, { redirect: 'manual' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('Location')).toBe(pathBase + '/docs/');

    const docs = await call(pathBase + '/docs/');
    expect(docs.status).toBe(200);
    const html = await docs.text();
    expect(html).toContain(`href="${pathBase}/docs/swagger-ui.css"`);
    expect(html).toContain(`src="${pathBase}/docs/swagger-ui-bundle.js"`);
    expect(html).toContain(`src="${pathBase}/docs/initialize.js"`);
    expect(await (await call(pathBase + '/docs/initialize.js')).text()).toContain(
      `url: '${pathBase}/openapi.json'`,
    );
    expect(
      (await call(pathBase + '/docs/swagger-ui.css', undefined, { method: 'HEAD' })).status,
    ).toBe(200);

    const spec = await call(pathBase + '/openapi.json');
    expect(spec.status).toBe(200);
    expect(await spec.json()).toMatchObject({ servers: [{ url: pathBase }] });
  });

  it('keeps API readiness, liveness and OpenAPI separate from login', async () => {
    const { call, repository, fetchKeys } = await fixture();
    const live = await call('/health/live');
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ status: 'ok' });
    expect(repository.ready).not.toHaveBeenCalled();

    const ready = await call('/health/ready');
    expect(ready.status).toBe(200);
    expect(repository.ready).toHaveBeenCalledOnce();
    await ready.arrayBuffer();

    const doc = await call('/openapi.json');
    expect(doc.status).toBe(200);
    expect(doc.headers.get('Cache-Control')).toBe('no-store');
    expect(await doc.json()).toMatchObject({
      openapi: '3.1.0',
      components: {
        securitySchemes: { adminBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      paths: {
        [admin + '/catalog']: {
          get: { security: [{ adminBearer: [] }] },
        },
      },
    });
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it('uses the verified subject and accepts only known administrative roles', async () => {
    const { call, repository } = await fixture();
    const token = await sign({ roles: ['catalog-admin', 'catalog-admin', 'unknown'] });
    const me = await call(admin + '/me?subject=untrusted', token, {
      headers: { 'X-User-Id': 'untrusted', 'X-User-Role': 'access-admin' },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ issuer, subject: user, roles: ['catalog-admin'] });

    const list = await call(admin + '/catalog', token);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual(catalog);
    expect(repository.catalog).toHaveBeenCalledOnce();
    const settings = await call(admin + '/configuration', token);
    expect(settings.status).toBe(200);
    expect(await settings.json()).toEqual({ revision: 1 });

    const denied = await call(admin + '/assignments', token);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'forbidden' });
    expect(repository.assignments).not.toHaveBeenCalled();
  });

  it('enforces access and audit roles independently and allows an authorized CLI client', async () => {
    const { call } = await fixture();
    const token = await sign({ roles: ['access-admin', 'audit-reader'], azp: cliClientId });
    const access = await call(admin + '/assignments', token);
    expect(access.status).toBe(200);
    expect(await access.json()).toEqual(assignments);
    const audit = await call(admin + '/audit', token);
    expect(audit.status).toBe(501);
    expect(await audit.json()).toEqual({ error: 'not_implemented' });
    const denied = await call(admin + '/catalog', token);
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();
  });

  it('does not trust role claims from another client, realm roles, or headers', async () => {
    const { call, repository } = await fixture();
    const token = await sign({ outsideRoles: true });
    const denied = await call(admin + '/catalog', token, {
      headers: { 'X-Role': 'catalog-admin' },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'forbidden' });
    const noRoles = await call(admin + '/me', await sign({ roles: [] }));
    expect(noRoles.status).toBe(403);
    await noRoles.arrayBuffer();
    expect(repository.catalog).not.toHaveBeenCalled();
  });

  it.each([
    { lifetime: -10 },
    { aud: 'wrong-audience' },
    { iss: issuer + '-untrusted' },
    { type: 'ID' },
    { azp: 'untrusted-web-client' },
    { emptySubject: true },
  ])('rejects invalid token claims %o', async (options) => {
    const { call, repository } = await fixture();
    const denied = await call(admin + '/catalog', await sign(options));
    expect(denied.status).toBe(401);
    expect(denied.headers.get('WWW-Authenticate')).toMatch(/^Bearer /u);
    expect(await denied.json()).toEqual({ error: 'unauthenticated' });
    expect(repository.catalog).not.toHaveBeenCalled();
  });

  it('rejects missing credentials, malformed credentials and a forged signature', async () => {
    const { call, fetchKeys, repository } = await fixture();
    for (const token of [undefined, 'not-a-token']) {
      const denied = await call(admin + '/catalog', token);
      expect(denied.status).toBe(401);
      await denied.arrayBuffer();
    }
    expect(fetchKeys).not.toHaveBeenCalled();
    const forged = await call(admin + '/catalog', await sign({ key: wrongKey }));
    expect(forged.status).toBe(401);
    await forged.arrayBuffer();
    expect(repository.catalog).not.toHaveBeenCalled();
  });

  it('accepts GET and HEAD on fixed probe paths without accessing Keycloak', async () => {
    const { call, fetchKeys, repository } = await fixture();
    for (const route of ['/health/live', '/health/ready']) {
      const badQuery = await call(route + '?probe=1');
      expect(badQuery.status).toBe(400);
      expect(badQuery.headers.get('Cache-Control')).toBe('no-store');
      expect(await badQuery.json()).toEqual({ error: 'invalid_request' });
      const badMethod = await call(route, undefined, { method: 'POST' });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get('Allow')).toBe('GET, HEAD');
    }
    expect(repository.ready).not.toHaveBeenCalled();
    const live = await call('/health/live', undefined, { method: 'HEAD' });
    expect(live.status).toBe(200);
    expect(await live.text()).toBe('');
    expect(repository.ready).not.toHaveBeenCalled();
    const ready = await call('/health/ready', undefined, { method: 'HEAD' });
    expect(ready.status).toBe(200);
    expect(ready.headers.get('Cache-Control')).toBe('no-store');
    expect(await ready.text()).toBe('');
    expect(repository.ready).toHaveBeenCalledOnce();
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it('shares an in-flight readiness check and briefly reuses only success', async () => {
    const { call, repository } = await fixture();
    const pending = pendingReadiness();
    repository.ready.mockReturnValueOnce(pending.promise);
    const probes = Array.from({ length: 4 }, () => call('/health/ready'));
    await vi.waitFor(() => expect(repository.ready).toHaveBeenCalledOnce());
    pending.resolve(true);
    for (const response of await Promise.all(probes)) {
      expect(response.status).toBe(200);
      await response.text();
    }
    const cached = await call('/health/ready');
    expect(cached.status).toBe(200);
    expect(repository.ready).toHaveBeenCalledOnce();

    const fresh = await fixture();
    fresh.repository.ready.mockResolvedValueOnce(false);
    expect((await fresh.call('/health/ready')).status).toBe(503);
    expect((await fresh.call('/health/ready')).status).toBe(200);
    expect(fresh.repository.ready).toHaveBeenCalledTimes(2);
  });

  it('bounds a slow readiness response without repeating a pending database probe or caching its late success', async () => {
    const { call, repository } = await fixture();
    const pending = pendingReadiness();
    repository.ready.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(false);
    const probes = [call('/health/ready'), call('/health/ready')];
    const began = performance.now();
    const stopped = await Promise.all(probes);
    expect(performance.now() - began).toBeLessThan(2500);
    for (const response of stopped) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'service_unavailable' });
    }
    expect((await call('/health/ready')).status).toBe(503);
    expect(repository.ready).toHaveBeenCalledOnce();
    pending.resolve(true);
    expect((await call('/health/ready')).status).toBe(503);
    expect(repository.ready).toHaveBeenCalledTimes(2);
    expect((await call('/health/ready')).status).toBe(200);
    expect(repository.ready).toHaveBeenCalledTimes(3);
  });

  it('reports liveness during drain and makes an already-running readiness probe unavailable', async () => {
    const drain = new AbortController();
    const { call, repository } = await fixture({ drainSignal: drain.signal });
    const pending = pendingReadiness();
    repository.ready.mockReturnValueOnce(pending.promise);
    const readiness = call('/health/ready');
    await vi.waitFor(() => expect(repository.ready).toHaveBeenCalledOnce());
    drain.abort();
    const result = await readiness;
    expect(result.status).toBe(503);
    pending.resolve(true);
    const head = await call('/health/ready', undefined, { method: 'HEAD' });
    expect(head.status).toBe(503);
    expect(await head.text()).toBe('');
    expect((await call('/health/live')).status).toBe(200);
    expect(repository.ready).toHaveBeenCalledOnce();
  });

  it('returns safe readiness and data errors when PostgreSQL is unavailable', async () => {
    const { call, repository } = await fixture();
    repository.ready.mockResolvedValueOnce(false);
    const notReady = await call('/health/ready');
    expect(notReady.status).toBe(503);
    expect(await notReady.json()).toEqual({ error: 'service_unavailable' });
    repository.catalog.mockRejectedValueOnce(new Error('postgres://service:fixture-secret@db'));
    const data = await call(admin + '/catalog', await sign());
    expect(data.status).toBe(503);
    expect(await data.json()).toEqual({ error: 'service_unavailable' });
  });

  it('returns a safe error when JWKS is unavailable', async () => {
    const { call, repository } = await fixture({ unavailableKeys: true });
    const denied = await call(admin + '/catalog', await sign());
    expect(denied.status).toBe(503);
    expect(await denied.json()).toEqual({ error: 'identity_unavailable' });
    expect(repository.catalog).not.toHaveBeenCalled();
  });

  it('keeps future API namespaces closed and accepts only GET on implemented routes', async () => {
    const { call, fetchKeys } = await fixture();
    for (const path of [
      '/api/v1/me',
      '/internal/v1/connections/fixture/resolve',
      '/internal/v1/access/check',
    ]) {
      const missing = await call(path);
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
    }
    const invalidMethod = await call(admin + '/catalog', undefined, { method: 'POST' });
    expect(invalidMethod.status).toBe(405);
    expect(invalidMethod.headers.get('Allow')).toBe('GET');
    expect(await invalidMethod.json()).toEqual({ error: 'method_not_allowed' });
    expect(fetchKeys).not.toHaveBeenCalled();
  });
});
