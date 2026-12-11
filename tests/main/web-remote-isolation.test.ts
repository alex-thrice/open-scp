// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applicationErrorCodes } from '@shared/errors/application-error';
import { ApplicationError } from '../../src/main/ipc/application-error';
import { handleRemote, type RemoteOwner } from '../../src/web-server/remote';

const mock = vi.hoisted(() => ({
  connect: vi.fn<(signal: AbortSignal) => Promise<void>>(),
  disconnect: vi.fn<() => Promise<void>>(),
  copy: vi.fn<(signal: AbortSignal, progress?: (bytes: bigint) => void) => Promise<void>>(),
  opened: vi.fn(),
  policy: vi.fn(),
}));

vi.mock('../../src/web-server/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web-server/providers')>();
  return {
    ...actual,
    readFingerprint: async (_body: unknown, _signal: AbortSignal, restrictOutbound: boolean) => {
      mock.policy(restrictOutbound);
      return 'fixture';
    },
    createProvider: (_body: unknown, restrictOutbound: boolean) => {
      mock.policy(restrictOutbound);
      const provider = {
        kind: 'sftp',
        capabilities: { read: true, write: true },
        connectionState: 'connected',
        connect: ({ signal }: { signal: AbortSignal }) => mock.connect(signal),
        disconnect: () => mock.disconnect(),
        list: async () => [],
        stat: async () => ({ kind: 'file' }),
        connection: {
          openTerminal: async () => {
            const channel = Object.assign(new PassThrough(), {
              stderr: new PassThrough(),
              setWindow: vi.fn(),
            });
            mock.opened(channel);
            return channel;
          },
        },
      };
      return { provider, path: '/' };
    },
    remoteEndpoint: () => 'fixture',
    remotePath: (provider: Parameters<typeof actual.remotePath>[0], path: unknown) => {
      if (path === '/fixture-denied')
        throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
      return actual.remotePath(provider, path);
    },
    closeProvider: async () => mock.disconnect(),
  };
});

vi.mock('../../src/web-server/transfers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web-server/transfers')>();
  return {
    ...actual,
    download: (_provider: unknown, _path: unknown, response: ServerResponse) =>
      response.writeHead(200).end('fixture data'),
    copyFile: (
      _source: unknown,
      _path: unknown,
      _target: unknown,
      _destination: unknown,
      _size: bigint,
      _overwrite: boolean,
      signal: AbortSignal,
      progress?: (bytes: bigint) => void,
    ) => mock.copy(signal, progress),
  };
});

type Client = 'alpha' | 'beta' | 'guest' | `public-${number}`;
type Api = 'remote' | 'sftp';

const fixture = async () => {
  const alpha = new AbortController();
  const beta = new AbortController();
  const controllers = new Set([alpha, beta]);
  const owners = new Map<string, RemoteOwner>([
    ['alpha', { signal: alpha.signal }],
    ['beta', { signal: beta.signal }],
  ]);
  const owner = (client: string) => {
    let current = owners.get(client);
    if (!current && client.startsWith('public-')) {
      const controller = new AbortController();
      controllers.add(controller);
      current = { signal: controller.signal, publicGuest: true };
      owners.set(client, current);
    }
    return current;
  };
  const existing: [Client, string][] = [];
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? '/', 'http://localhost');
    // Тестовая граница заменяет проверку сессии входа в основном HTTP-сервере.
    const client = url.searchParams.get('fixture-owner') ?? '';
    return void handleRemote(incoming, response, url, owner(client));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const request = (
    client: Client,
    action: string,
    options: { api?: Api; sessionId?: string; terminalId?: string; body?: object } = {},
  ) => {
    const url = new URL(
      '/api/' + (options.api ?? 'remote') + '/' + action,
      `http://127.0.0.1:${port}`,
    );
    url.searchParams.set('fixture-owner', client);
    return fetch(url, {
      headers: {
        'X-OpenSCP-Session': options.sessionId ?? '',
        'X-OpenSCP-Terminal': options.terminalId ?? '',
      },
      ...(options.body && { method: 'POST', body: JSON.stringify(options.body) }),
    });
  };
  const login = async (client: Client, api: Api = 'remote') => {
    const response = await request(client, 'connect', { api, body: {} });
    expect(response.status).toBe(200);
    const { sessionId } = (await response.json()) as { sessionId: string };
    existing.push([client, sessionId]);
    return sessionId;
  };
  const ticket = async (client: Client, sessionId: string) => {
    const response = await request(client, 'save', { sessionId, body: { path: '/test' } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { ticket: string }).ticket;
  };
  const close = async () => {
    for (const controller of controllers) controller.abort();
    for (const [client, sessionId] of existing) {
      if (client === 'guest')
        await (await request(client, 'disconnect', { sessionId, body: {} })).text();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { alpha, request, ticket, login, close };
};

describe('Web remote session ownership', () => {
  let server: Awaited<ReturnType<typeof fixture>>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mock.connect.mockResolvedValue(undefined);
    mock.disconnect.mockResolvedValue(undefined);
    mock.copy.mockResolvedValue(undefined);
    server = await fixture();
  });

  afterEach(async () => server.close());

  it('counts connecting and open sessions against the same public visitor limit', async () => {
    const client = 'public-0';
    await Promise.all(Array.from({ length: 3 }, () => server.login(client)));
    let finishConnect: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    mock.connect.mockImplementationOnce(async () => {
      await gate;
      throw new ApplicationError(applicationErrorCodes.connectionFailed);
    });
    const pending = server.request(client, 'connect', { body: {} });
    try {
      await vi.waitFor(() => expect(mock.connect).toHaveBeenCalledTimes(4));
      const rejected = await server.request(client, 'connect', { api: 'sftp', body: {} });
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toMatchObject({ error: 'busy' });
      expect(mock.policy.mock.calls).toEqual([[true], [true], [true], [true]]);
      await server.login('public-1');
    } finally {
      finishConnect?.();
      expect((await pending).status).toBe(502);
    }
    await server.login(client);
  });

  it('shares a connection limit across public visitors until a provider closes', async () => {
    const first = await server.login('public-0');
    await Promise.all(
      Array.from({ length: 63 }, (_, index) => server.login(`public-${index + 1}`)),
    );
    const client = 'public-64';
    const status = async () => {
      const response = await server.request(client, 'connect', { body: {} });
      await response.text();
      return response.status;
    };
    expect(await status()).toBe(429);
    await server.login('alpha');
    await server.login('guest');
    let finishClose: (() => void) | undefined;
    mock.disconnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    );
    try {
      const response = await server.request('public-0', 'disconnect', {
        sessionId: first,
        body: {},
      });
      expect(response.status).toBe(200);
      expect(await status()).toBe(429);
    } finally {
      finishClose?.();
    }
    await server.login(client);
  });

  it('rejects foreign session IDs on both prefixes and keeps the standalone scope separate', async () => {
    const alpha = await server.login('alpha');
    const anonymous = await server.login('guest', 'sftp');
    const operationId = randomUUID();
    for (const api of ['remote', 'sftp'] as const) {
      for (const client of ['beta', 'guest'] as const) {
        expect(
          (await server.request(client, 'list?path=/', { api, sessionId: alpha })).status,
        ).toBe(401);
        expect(
          (await server.request(client, 'progress?id=' + operationId, { api, sessionId: alpha }))
            .status,
        ).toBe(401);
        expect(
          (await server.request(client, 'disconnect', { api, sessionId: alpha, body: {} })).status,
        ).toBe(401);
      }
    }
    expect((await server.request('alpha', 'list?path=/', { sessionId: anonymous })).status).toBe(
      401,
    );
    expect((await server.request('alpha', 'list?path=/', { sessionId: alpha })).status).toBe(200);
    expect((await server.request('guest', 'list?path=/', { sessionId: anonymous })).status).toBe(
      200,
    );
    await (await server.request('alpha', 'fingerprint', { body: {} })).json();
    await (await server.request('guest', 'fingerprint', { body: {} })).json();
    expect(mock.policy.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it('does not consume another user’s ticket and allows a single authorized download', async () => {
    const alpha = await server.login('alpha');
    const ticket = await server.ticket('alpha', alpha);
    const action = 'file?ticket=' + ticket;
    expect((await server.request('beta', action, { api: 'sftp' })).status).toBe(401);
    expect((await server.request('guest', action)).status).toBe(401);
    const results = await Promise.all([
      server.request('alpha', action),
      server.request('alpha', action, { api: 'sftp' }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 401]);
    for (const result of results) {
      if (result.ok) expect(await result.text()).toBe('fixture data');
    }
    expect((await server.request('alpha', action)).status).toBe(401);
  });

  it('checks both copy participants before starting a transfer', async () => {
    const alpha = await server.login('alpha');
    const target = await server.login('alpha', 'sftp');
    const beta = await server.login('beta');
    const copy = (sessionId: string, destinationSessionId: string) =>
      server.request('alpha', 'copy', {
        sessionId,
        body: { path: '/test', destination: '/copied', destinationSessionId, expectedSize: '7' },
      });
    expect((await copy(beta, target)).status).toBe(401);
    expect((await copy(alpha, beta)).status).toBe(401);
    expect(mock.copy).not.toHaveBeenCalled();
    expect((await copy(alpha, target)).status).toBe(200);
    expect(mock.copy).toHaveBeenCalledTimes(1);
  });

  it('can retry with the same operation ID after a provider rejects the destination path', async () => {
    const source = await server.login('alpha');
    const destinationSessionId = await server.login('alpha', 'sftp');
    const operationId = randomUUID();
    const copy = (destination: string) =>
      server.request('alpha', 'copy', {
        sessionId: source,
        body: { path: '/test', destination, destinationSessionId, expectedSize: '7', operationId },
      });
    expect((await copy('/fixture-denied')).status).toBe(400);
    expect(mock.copy).not.toHaveBeenCalled();
    expect((await copy('/copied')).status).toBe(200);
    expect(mock.copy).toHaveBeenCalledOnce();
  });

  it('revokes tickets, terminals and both ends of a running copy when an owner leaves', async () => {
    const alpha = await server.login('alpha');
    const destinationSessionId = await server.login('alpha');
    const beta = await server.login('beta');
    const ticket = await server.ticket('alpha', alpha);
    const terminal = await server.request('alpha', 'terminal/open', {
      sessionId: alpha,
      body: { rows: 24, cols: 80 },
    });
    expect(terminal.status).toBe(200);
    const { terminalId } = (await terminal.json()) as { terminalId: string };
    expect(
      (await server.request('beta', 'terminal/stream', { sessionId: alpha, terminalId })).status,
    ).toBe(401);
    const stream = await server.request('alpha', 'terminal/stream', {
      sessionId: alpha,
      terminalId,
    });
    const reader = stream.body?.getReader();
    expect(reader).toBeDefined();
    mock.copy.mockImplementationOnce(async (signal, progress) => {
      progress?.(7n);
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
    });
    const operationId = randomUUID();
    const inFlight = server.request('alpha', 'copy', {
      sessionId: alpha,
      body: {
        path: '/test',
        destination: '/copy',
        destinationSessionId,
        operationId,
        expectedSize: '7',
      },
    });
    await vi.waitFor(() => expect(mock.copy).toHaveBeenCalledOnce());
    expect(
      await (
        await server.request('alpha', 'progress?id=' + operationId, { sessionId: alpha })
      ).json(),
    ).toEqual({ bytes: '7' });
    expect(
      (await server.request('beta', 'progress?id=' + operationId, { sessionId: alpha })).status,
    ).toBe(401);
    server.alpha.abort();
    expect((await inFlight).ok).toBe(false);
    expect((await reader?.read())?.done).toBe(true);
    expect((mock.opened.mock.calls[0]?.[0] as PassThrough).destroyed).toBe(true);
    expect((await server.request('alpha', 'file?ticket=' + ticket)).status).toBe(401);
    expect(
      (await server.request('alpha', 'list?path=/', { sessionId: destinationSessionId })).status,
    ).toBe(401);
    expect((await server.request('beta', 'list?path=/', { sessionId: beta })).status).toBe(200);
    expect(mock.disconnect).toHaveBeenCalledTimes(2);
  });

  it('aborts a connection in progress and cannot publish a remote session after logout', async () => {
    mock.connect.mockImplementationOnce(async (signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
    });
    const pending = server.request('alpha', 'connect', { body: {} });
    await vi.waitFor(() => expect(mock.connect).toHaveBeenCalledOnce());
    server.alpha.abort();
    const closed = await pending;
    expect(closed.ok).toBe(false);
    expect(await closed.json()).not.toHaveProperty('sessionId');
    expect(mock.disconnect).toHaveBeenCalled();
    expect((await server.request('alpha', 'connect', { body: {} })).status).toBe(401);
    expect(mock.connect).toHaveBeenCalledOnce();
  });
});
