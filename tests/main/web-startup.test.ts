// @vitest-environment node
import { once } from 'node:events';
import { request, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const handleRemote = vi.hoisted(() =>
  vi.fn((_request, response: import('node:http').ServerResponse) => {
    response.writeHead(204).end();
  }),
);
vi.mock('../../src/web-server/remote', () => ({ handleRemote, isBrowserDownload: () => false }));

const discover = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../../src/web-server/keycloak', () => ({ createKeycloakAuthentication: discover }));

const logging = vi.hoisted(() => ({ observe: vi.fn(), write: vi.fn() }));
vi.mock('../../src/server-common/backend-logging', () => ({ createBackendLogger: () => logging }));

const listen = Server.prototype.listen;
let server: Server | undefined;

const status = (port: number, path: string, host: string, origin: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    request(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: { Host: host, Origin: origin, 'X-OpenSCP': '1' },
        agent: false,
      },
      (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
        response.once('error', reject);
      },
    )
      .once('error', reject)
      .end();
  });

beforeEach(() => {
  vi.resetModules();
  handleRemote.mockClear();
  discover.mockClear();
  logging.observe.mockClear();
  logging.write.mockClear();
  for (const field of [
    'OPENSCP_AUTH_PROVIDER',
    'OPENSCP_AUTH_ISSUER',
    'OPENSCP_AUTH_CLIENT_ID',
    'OPENSCP_AUTH_CLIENT_SECRET',
    'OPENSCP_ADMIN_URL',
    'OPENSCP_ADMIN_SERVICE_TOKEN',
    'OPENSCP_ADMIN_CHECK_SERVICE_TOKEN',
    'OPENSCP_PUBLIC_URL',
    'OPENSCP_WEB_HOST',
    'OPENSCP_WEB_PATH_BASE',
    'OPENSCP_WEB_STORAGE_SECRET',
  ]) {
    vi.stubEnv(field, undefined);
  }
});

afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Web entry point', () => {
  it.each(['127.0.0.1', '0.0.0.0'])(
    'keeps the normal listening configuration and request guards for %s',
    async (bindHost) => {
      if (bindHost !== '127.0.0.1') vi.stubEnv('OPENSCP_WEB_HOST', bindHost);
      const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server,
      ) {
        return listen.call(this, { host: '127.0.0.1', port: 0 });
      });

      await import('../../src/web-server/index');
      const context = listenSpy.mock.contexts[0];
      if (context instanceof Server) server = context;
      expect(listenSpy).toHaveBeenCalledExactlyOnceWith(8080, bindHost);
      if (!server) throw new Error('Web server did not start listening');
      if (!server.listening) await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const loopback = `127.0.0.1:${port}`;
      const origin = `http://${loopback}`;
      for (const path of ['/web/api/remote/check', '/web/api/sftp/check']) {
        await expect(status(port, path, 'untrusted.example.test', origin)).resolves.toBe(403);
        await expect(status(port, path, loopback, 'https://untrusted.example.test')).resolves.toBe(
          403,
        );
        await expect(status(port, path, loopback, origin)).resolves.toBe(204);
      }
      expect(handleRemote).toHaveBeenCalledTimes(2);
      expect(logging.observe).toHaveBeenCalledTimes(6);
      expect(logging.write).toHaveBeenCalledExactlyOnceWith('info', 'startup.ready');
    },
  );

  const auth = {
    OPENSCP_AUTH_CLIENT_ID: 'web',
    OPENSCP_AUTH_ISSUER: 'https://id.example.test/realms/openscp',
  };
  const secret = 'fixture-client-secret';
  const adminUrl = 'https://admin.example.test';
  const adminToken = 'T'.repeat(43);
  const protectedOrigin = 'https://web.example.test';
  const storageSecret = Buffer.alloc(32, 7).toString('base64url');

  it('starts guest Web on its public origin without discovery or a storage secret', async () => {
    const origin = 'https://guest.example.test:8443';
    const host = new URL(origin).host;
    vi.stubEnv('OPENSCP_PUBLIC_URL', origin + '/web/');
    vi.stubEnv('OPENSCP_WEB_HOST', '0.0.0.0');
    const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return listen.call(this, { host: '127.0.0.1', port: 0 });
    });

    await import('../../src/web-server/index');
    const context = listenSpy.mock.contexts[0];
    if (context instanceof Server) server = context;
    expect(listenSpy).toHaveBeenCalledExactlyOnceWith(8080, '0.0.0.0');
    if (!server) throw new Error('Web server did not start listening');
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    await expect(status(port, '/web', host, origin)).resolves.toBe(308);
    await expect(status(port, '/web', `127.0.0.1:${port}`, origin)).resolves.toBe(403);
    expect(discover).not.toHaveBeenCalled();
    expect(logging.write).toHaveBeenCalledExactlyOnceWith('info', 'startup.ready');
  });

  it('starts the Keycloak-only mode after discovery and protects the gateway', async () => {
    for (const [field, value] of Object.entries({
      ...auth,
      OPENSCP_PUBLIC_URL: protectedOrigin,
      OPENSCP_WEB_STORAGE_SECRET: storageSecret,
    })) {
      vi.stubEnv(field, value);
    }
    const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return listen.call(this, { host: '127.0.0.1', port: 0 });
    });
    await import('../../src/web-server/index');
    const context = listenSpy.mock.contexts[0];
    if (context instanceof Server) server = context;
    expect(discover).toHaveBeenCalledOnce();
    expect(listenSpy).toHaveBeenCalledExactlyOnceWith(8080, '127.0.0.1');
    if (!server) throw new Error('Web server did not start listening');
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const externalHost = new URL(protectedOrigin).host;
    await expect(
      status(port, '/web/api/remote/check', externalHost, protectedOrigin),
    ).resolves.toBe(401);
    expect(handleRemote).not.toHaveBeenCalled();
  });

  it('logs a failed discovery without the upstream error text', async () => {
    for (const [field, value] of Object.entries({
      ...auth,
      OPENSCP_PUBLIC_URL: protectedOrigin,
      OPENSCP_WEB_STORAGE_SECRET: storageSecret,
    })) {
      vi.stubEnv(field, value);
    }
    discover.mockRejectedValueOnce(
      new Error('Failed to reach https://user:' + secret + '@id.example.test'),
    );
    const stopped = new Error('Startup stopped');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw stopped;
    });

    await expect(import('../../src/web-server/index')).rejects.toBe(stopped);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logging.write).toHaveBeenCalledExactlyOnceWith(
      'error',
      'startup.keycloak_unavailable',
      undefined,
    );
    expect(JSON.stringify(logging.write.mock.calls)).not.toContain(secret);
  });

  it.each<{ environment: NodeJS.ProcessEnv; reason: string }>([
    { environment: auth, reason: 'OPENSCP_PUBLIC_URL' },
    {
      environment: { OPENSCP_PUBLIC_URL: 'http://web.example.test' },
      reason: 'OPENSCP_PUBLIC_URL',
    },
    { environment: { OPENSCP_WEB_PATH_BASE: 'web' }, reason: 'OPENSCP_WEB_PATH_BASE' },
    {
      environment: { ...auth, OPENSCP_PUBLIC_URL: protectedOrigin },
      reason: 'OPENSCP_WEB_STORAGE_SECRET',
    },
    {
      environment: { ...auth, OPENSCP_ADMIN_URL: adminUrl },
      reason: 'OPENSCP_ADMIN_SERVICE_TOKEN',
    },
    {
      environment: {
        ...auth,
        OPENSCP_ADMIN_URL: adminUrl,
        OPENSCP_ADMIN_SERVICE_TOKEN: adminToken,
        OPENSCP_ADMIN_CHECK_SERVICE_TOKEN: adminToken,
      },
      reason: 'OPENSCP_ADMIN_CHECK_SERVICE_TOKEN',
    },
    { environment: { OPENSCP_ADMIN_SERVICE_TOKEN: adminToken }, reason: 'OPENSCP_ADMIN_URL' },
    { environment: { OPENSCP_ADMIN_URL: adminUrl }, reason: 'OPENSCP_ADMIN_URL' },
    { environment: { OPENSCP_AUTH_CLIENT_ID: 'web' }, reason: 'OPENSCP_AUTH_ISSUER' },
    {
      environment: { ...auth, OPENSCP_ADMIN_URL: `https://user:${secret}@admin.example.test` },
      reason: 'OPENSCP_ADMIN_URL',
    },
  ])('stops before listening with $reason', async ({ environment, reason }) => {
    for (const [field, value] of Object.entries(environment)) vi.stubEnv(field, value);
    const listenSpy = vi.spyOn(Server.prototype, 'listen');
    const outboundFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected request'));
    const stopped = new Error('Startup stopped');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw stopped;
    });

    await expect(import('../../src/web-server/index')).rejects.toBe(stopped);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logging.write).toHaveBeenCalledExactlyOnceWith(
      'error',
      'startup.configuration_invalid',
      {
        configurationFields: expect.arrayContaining([reason]),
      },
    );
    expect(JSON.stringify(logging.write.mock.calls)).not.toContain(secret);
    expect(outboundFetch).not.toHaveBeenCalled();
    expect(listenSpy).not.toHaveBeenCalled();
  });
});
