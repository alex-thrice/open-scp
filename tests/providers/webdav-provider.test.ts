// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebDavConnection } from '../../src/main/providers/webdav/webdav-connection';
import { WebDavProvider } from '../../src/main/providers/webdav/webdav-provider';
import { WebDavTransport } from '../../src/main/providers/webdav/webdav-transport';
import { createRemoteProviderPath } from '../../src/shared/models/provider-path';
import {
  fixtureMailruPassword,
  fixtureMailruUsername,
  startWebDavFixture,
  type WebDavFixture,
} from '../fixtures/webdav-fixture';

const root = '/company office/remote.php/dav/files/uid+42';
const encodedRoot = '/company%20office/remote.php/dav/files/uid%2B42';
const path = (value: string) => createRemoteProviderPath('webdav', value);

function connection(url: string, fixture: WebDavFixture) {
  return new WebDavConnection(
    {
      kind: 'webdav',
      id: '00000000-0000-4000-8000-000000000033',
      name: 'Corporate WebDAV',
      url,
      username: fixtureMailruUsername,
      authentication: {
        method: 'password',
        secret: { id: '00000000-0000-4000-8000-000000000034', storage: 'safe-storage' },
      },
    },
    async () => ({ password: fixtureMailruPassword }),
    fixture.endpoint,
  );
}

describe('WebDAV directory relative to a configured HTTPS endpoint', () => {
  let fixture: WebDavFixture;
  let provider: WebDavProvider;
  beforeEach(async () => {
    fixture = await startWebDavFixture();
    fixture.entries.set(root, { kind: 'directory', content: Buffer.alloc(0) });
    provider = new WebDavProvider(
      connection('https://cloud.example.test' + encodedRoot + '/', fixture),
    );
    await provider.connect();
  });
  afterEach(async () => {
    await provider?.disconnect();
    await fixture?.close();
  });

  it('uses the DAV root for list, mkdir, write, read, MOVE and delete', async () => {
    expect(await provider.list(path('/'))).toEqual([]);
    await provider.createDirectory(path('/docs'));
    const file = path('/docs/Отчёт %2F#.txt');
    const writer = (
      await provider.openWrite(file, { overwrite: false, expectedSize: 4n })
    ).getWriter();
    await writer.write(Buffer.from('data'));
    await writer.close();
    expect(await provider.list(path('/docs'))).toMatchObject([{ path: file, size: 4n }]);
    expect(await new Response(await provider.openRead(file)).text()).toBe('data');
    await provider.rename(file, path('/готово.txt'));
    const move = fixture.requests.find((request) => request.method === 'MOVE');
    expect(move?.headers.destination).toBe(
      fixture.endpoint + encodedRoot + '/' + encodeURIComponent('готово.txt'),
    );
    await provider.delete(path('/готово.txt'), { recursive: false });
    expect(
      fixture.requests.every(
        (request) => request.path === root || request.path.startsWith(root + '/'),
      ),
    ).toBe(true);
  });

  it.each([
    '/company%20office/remote.php/dav/files/uid%2B420/report.txt',
    '/company%20office/remote.php/dav/files/other/report.txt',
    encodedRoot + '/docs%2Freport.txt',
    'https://elsewhere.example/report.txt',
  ])('rejects invalid listing paths', async (href) => {
    fixture.overrides.set('PROPFIND ' + root, {
      status: 207,
      body:
        '<D:multistatus xmlns:D="DAV:"><D:response><D:href>' +
        href +
        '</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>0</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    });
    await expect(provider.list(path('/'))).rejects.toMatchObject({
      code: 'PROVIDER_IO_ERROR',
      protocolCause: { provider: 'webdav' },
    });
  });

  it('reports forbidden access to the configured collection', async () => {
    await provider.disconnect();
    fixture.overrides.set('PROPFIND ' + root, { status: 403 });
    await expect(provider.connect()).rejects.toMatchObject({
      code: 'PROVIDER_ACCESS_DENIED',
      protocolCause: { provider: 'webdav' },
    });
  });

  it('keeps an explicit Nextcloud DAV address on a missing collection error', async () => {
    await provider.disconnect();
    fixture.requests.length = 0;
    fixture.overrides.set('PROPFIND ' + root, { status: 404 });
    await expect(provider.connect()).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    expect(fixture.requests.map((r) => r.method)).toEqual(['PROPFIND']);
  });

  it('requires HTTPS even for a loopback address in a profile', () => {
    expect(() => new WebDavTransport('user', 'pass', 1000, fixture.endpoint, 'webdav')).toThrow();
  });

  it('keeps outgoing requests inside the configured collection', () => {
    expect(() => provider.connection.url('/../other')).toThrow();
    expect(() => provider.connection.url('//other')).toThrow();
  });
});

describe('manual login at a Nextcloud site URL', () => {
  let fixture: WebDavFixture;
  let provider: WebDavProvider;
  beforeEach(async () => {
    fixture = await startWebDavFixture();
  });
  afterEach(async () => {
    await provider.disconnect();
    await fixture.close();
  });

  it.each([
    { base: '', status: 405 },
    { base: '/company%20office', status: 404 },
    { base: '/cloud', status: 200 },
    { base: '/office', status: 302 },
  ])(
    'discovers the UID-specific DAV directory below $base after HTTP $status',
    async ({ base, status }) => {
      provider = new WebDavProvider(connection('https://cloud.example.test' + base, fixture));
      const root = decodeURIComponent(base);
      const uid = 'another user+42';
      const directory = root + '/remote.php/dav/files/' + uid;
      fixture.overrides.set('PROPFIND ' + (root || '/'), {
        status,
        body: '<!doctype html><html></html>',
        headers: { Location: 'https://other.invalid/login' },
      });
      fixture.overrides.set('GET ' + root + '/ocs/v1.php/cloud/user', {
        status: 200,
        body: JSON.stringify({ ocs: { meta: { status: 'ok' }, data: { id: uid } } }),
      });
      fixture.entries.set(directory, { kind: 'directory', content: Buffer.alloc(0) });
      await provider.connect();
      await provider.createDirectory(path('/docs'));
      expect(fixture.requests.map(({ method, path }) => method + ' ' + path)).toEqual([
        'PROPFIND ' + (root || '/'),
        'GET ' + root + '/ocs/v1.php/cloud/user',
        'PROPFIND ' + directory,
        'MKCOL ' + directory + '/docs',
      ]);
      expect(fixture.requests[1]?.headers['ocs-apirequest']).toBe('true');
      expect(provider.connection.url('/').pathname).toBe(
        base + '/remote.php/dav/files/' + encodeURIComponent(uid) + '/',
      );
    },
  );

  it.each([
    [401, 'AUTHENTICATION_FAILED'],
    [403, 'PROVIDER_ACCESS_DENIED'],
    [429, 'PROVIDER_RATE_LIMITED'],
  ] as const)('does not probe further on HTTP %i', async (status, code) => {
    provider = new WebDavProvider(connection('https://cloud.example.test', fixture));
    fixture.overrides.set('PROPFIND /', { status });
    await expect(provider.connect()).rejects.toMatchObject({ code });
    expect(fixture.requests).toHaveLength(1);
  });

  it.each([
    { status: 404, body: '', code: 'WEBDAV_ENDPOINT_NOT_FOUND' },
    { status: 200, body: '<html>login required</html>', code: 'WEBDAV_ENDPOINT_NOT_FOUND' },
    { status: 401, body: '', code: 'AUTHENTICATION_FAILED' },
    { status: 403, body: '', code: 'PROVIDER_ACCESS_DENIED' },
    ...(
      [
        [997, 'AUTHENTICATION_FAILED'],
        [401, 'AUTHENTICATION_FAILED'],
        [403, 'PROVIDER_ACCESS_DENIED'],
        [429, 'PROVIDER_RATE_LIMITED'],
      ] as const
    ).map(([statuscode, code]) => ({
      status: 200,
      body: JSON.stringify({ ocs: { meta: { status: 'failure', statuscode }, data: [] } }),
      code,
    })),
    {
      status: 200,
      body: '{"ocs":{"meta":{"status":"ok"},"data":{"id":"../other"}}}',
      code: 'WEBDAV_ENDPOINT_NOT_FOUND',
    },
  ])('handles a failed OCS discovery ($status, $code)', async ({ status, body, code }) => {
    provider = new WebDavProvider(connection('https://cloud.example.test', fixture));
    fixture.overrides.set('PROPFIND /', { status: 405 });
    fixture.overrides.set('GET /ocs/v1.php/cloud/user', { status, body });
    await expect(provider.connect()).rejects.toMatchObject({ code });
    expect(fixture.requests).toHaveLength(2);
  });
});
