// @vitest-environment node
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../src/main/oauth/http-client';
import { nextcloudLogin } from '../../src/main/providers/webdav/nextcloud-login';

const root = 'https://cloud.example.org:8443/office';
const browser = `${root}/index.php/login/v2/flow/single-use`;
const poll = `${root}/login/v2/poll`;
const challenge = { login: browser, poll: { endpoint: poll, token: 'fixture+p/oll=' } };
const credentials = { server: root, loginName: 'alex@example.org', appPassword: 'fixture-secret' };
const startRequest = HttpClient.prototype.start;

describe('Nextcloud Login Flow v2', () => {
  const server = createServer();
  const openBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
  let replies: { status: number; body: unknown }[];
  let requests: {
    method?: string;
    path?: string;
    authorization?: string;
    ocs?: string;
    body: string;
  }[];

  beforeEach(async () => {
    replies = [];
    requests = [];
    openBrowser.mockClear();
    server.on('request', async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      requests.push({
        method: request.method ?? '',
        path: request.url ?? '',
        body: Buffer.concat(chunks).toString(),
        authorization: request.headers.authorization ?? '',
        ocs: String(request.headers['ocs-apirequest'] ?? ''),
      });
      const reply = replies.shift();
      response.writeHead(reply?.status ?? 500);
      response.end(JSON.stringify(reply?.body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback fixture unavailable');
    vi.spyOn(HttpClient.prototype, 'start').mockImplementation(function (
      this: HttpClient,
      url,
      ...args
    ) {
      expect(url.origin).toBe('https://cloud.example.org:8443');
      return startRequest.call(
        this,
        new URL(url.pathname + url.search, `http://127.0.0.1:${address.port}`),
        ...args,
      );
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.removeAllListeners('request');
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('uses the returned poll endpoint, waits for approval and builds the DAV root from the OCS UID', async () => {
    replies.push(
      { status: 200, body: challenge },
      { status: 404, body: null },
      { status: 200, body: credentials },
      { status: 200, body: { ocs: { meta: { status: 'ok' }, data: { id: 'Иван 1' } } } },
    );
    await expect(nextcloudLogin(root, openBrowser, new AbortController().signal)).resolves.toEqual({
      url: `${root}/remote.php/dav/files/${encodeURIComponent('Иван 1')}/`,
      username: credentials.loginName,
      password: credentials.appPassword,
    });
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(browser);
    const expectedPoll = {
      method: 'POST',
      path: '/office/login/v2/poll',
      body: 'token=fixture%2Bp%2Foll%3D',
      authorization: '',
      ocs: '',
    };
    expect(requests).toEqual([
      { method: 'POST', path: '/office/index.php/login/v2', authorization: '', body: '', ocs: '' },
      expectedPoll,
      expectedPoll,
      {
        method: 'GET',
        path: '/office/ocs/v1.php/cloud/user?format=json',
        authorization: `Basic ${Buffer.from('alex@example.org:fixture-secret').toString('base64')}`,
        ocs: 'true',
        body: '',
      },
    ]);
  });
  it.each([
    { ...challenge, login: 'file:///path' },
    {
      ...challenge,
      poll: { ...challenge.poll, endpoint: 'https://other.example.org/login/v2/poll' },
    },
    { ...challenge, poll: { ...challenge.poll, endpoint: poll.replace('/office/', '/other/') } },
  ])('rejects untrusted server-supplied endpoints before opening a browser', async (invalid) => {
    replies.push({ status: 200, body: invalid });
    await expect(
      nextcloudLogin(root, openBrowser, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'PROVIDER_INVALID_PATH' });
    expect(openBrowser).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });
  it('checks the returned instance before using the app password', async () => {
    replies.push(
      { status: 200, body: challenge },
      { status: 200, body: { ...credentials, server: root + '/other' } },
    );
    await expect(
      nextcloudLogin(root, openBrowser, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'PROVIDER_INVALID_PATH' });
    expect(requests).toHaveLength(2);
  });
  it('reports an unsupported login flow and limits the challenge response size', async () => {
    replies.push(
      { status: 404, body: {} },
      { status: 200, body: { ...challenge, filler: 'x'.repeat(65536) } },
    );
    const signal = new AbortController().signal;
    await expect(nextcloudLogin(root, openBrowser, signal)).rejects.toMatchObject({
      code: 'PROVIDER_UNSUPPORTED',
    });
    await expect(nextcloudLogin(root, openBrowser, signal)).rejects.toMatchObject({
      code: 'CONNECTION_FAILED',
    });
    expect(openBrowser).not.toHaveBeenCalled();
  });
  it('stops when the user cancels while the browser is launching', async () => {
    const controller = new AbortController();
    replies.push({ status: 200, body: challenge });
    openBrowser.mockImplementationOnce(() => {
      controller.abort();
      return new Promise<void>(() => undefined);
    });
    await expect(nextcloudLogin(root, openBrowser, controller.signal)).rejects.toMatchObject({
      code: 'PROVIDER_CANCELLED',
    });
    expect(requests).toHaveLength(1);
  });
});
