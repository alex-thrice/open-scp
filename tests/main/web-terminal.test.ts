// @vitest-environment node
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { Server, type Connection, type ServerChannel } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRemote } from '../../src/web-server/remote';
import { TerminalClosed, WebTerminal } from '../../src/web-server/terminal';

const host = '127.0.0.1';
const password = randomUUID();
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs1',
  format: 'pem',
});
const dimensions = { cols: 90, rows: 24 };

const fixture = async () => {
  const clients = new Set<Connection>();
  const shells = new Set<ServerChannel>();
  const state = {
    logins: 0,
    allowPty: true,
    sizes: [] as (typeof dimensions)[],
    probeReply: '',
    commands: [] as string[],
    allowStartup: true,
    input: '',
  };
  const ssh = new Server({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('error', () => undefined);
    client.on('close', () => clients.delete(client));
    client.on('authentication', (auth) => {
      if (auth.method === 'password' && auth.password === password) {
        state.logins++;
        auth.accept();
      } else auth.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        let pty = false;
        session.on('sftp', (open) => {
          const channel = open();
          channel.on('OPENDIR', (id) => channel.handle(id, Buffer.from('dir')));
          channel.on('READDIR', (id) => channel.status(id, 1));
          channel.on('CLOSE', (id) => channel.status(id, 0));
        });
        session.on('pty', (allow, reject, { cols, rows }) => {
          if (!state.allowPty) return reject();
          pty = true;
          state.sizes.push({ cols, rows });
          allow();
        });
        session.on('window-change', (allow, _reject, { cols, rows }) => {
          state.sizes.push({ cols, rows });
          allow?.();
        });
        const echo = (channel: ServerChannel) => {
          shells.add(channel);
          channel.once('close', () => shells.delete(channel));
          // Только эхо байтов, без системной оболочки и исполнения команд.
          channel.on('data', (data: Buffer) => {
            state.input += data.toString();
            channel.write(data);
          });
        };
        session.on('shell', (open) => echo(open()));
        session.on('exec', (open, reject, { command }) => {
          state.commands.push(command);
          if (pty) return state.allowStartup ? echo(open()) : reject();
          if (!state.probeReply) return reject();
          open().end(state.probeReply);
        });
      });
    });
  });
  const http = createServer((req, res) => {
    void handleRemote(req, res, new URL(req.url ?? '/', 'http://localhost'));
  });
  ssh.listen(0, host);
  http.listen(0, host);
  await Promise.all([once(ssh, 'listening'), once(http, 'listening')]);
  const endpoint = 'http://' + host + ':' + (http.address() as AddressInfo).port + '/api/remote/';
  const profile = { host, port: (ssh.address() as AddressInfo).port, kind: 'sftp' };
  const sessions = new Set<string>();
  const request = (path: string, sessionId = '', terminalId = '', body?: unknown) =>
    fetch(endpoint + path, {
      headers: {
        'X-OpenSCP': '1',
        'X-OpenSCP-Session': sessionId,
        'X-OpenSCP-Terminal': terminalId,
      },
      ...(body !== undefined && {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    });
  const login = async () => {
    const probe = await request('fingerprint', '', '', profile);
    const { fingerprint } = (await probe.json()) as { fingerprint: string };
    const response = await request('connect', '', '', {
      ...profile,
      username: 'fixture',
      password,
      fingerprint,
    });
    expect(response.status).toBe(200);
    const { sessionId } = (await response.json()) as { sessionId: string };
    sessions.add(sessionId);
    return sessionId;
  };
  const open = async (sessionId: string, directory?: string) => {
    const result = await request('terminal/open', sessionId, '', { ...dimensions, directory });
    expect(result.status).toBe(200);
    const { terminalId } = (await result.json()) as { terminalId: string };
    return terminalId;
  };
  const close = async () => {
    for (const id of sessions) await request('disconnect', id, '', {});
    http.closeAllConnections();
    for (const client of clients) client.end();
    await Promise.all([
      new Promise<void>((resolve) => http.close(() => resolve())),
      new Promise<void>((resolve) => ssh.close(() => resolve())),
    ]);
  };
  return { state, shells, login, request, open, close };
};

describe('Web terminal over an authenticated SFTP connection', () => {
  let server: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    server = await fixture();
  });
  afterEach(async () => server.close());

  it('streams a silent PTY, input and resizing without a second login or loss of SFTP', async () => {
    const { login, request, open, state } = server;
    const session = await login();
    const id = await open(session);
    expect(state.sizes).toEqual([dimensions]);
    expect((await request('terminal/open', session, '', dimensions)).status).toBe(409);
    const stream = await request('terminal/stream', session, id);
    expect(stream.headers.get('content-type')).toBe('application/octet-stream');
    expect(stream.headers.get('cache-control')).toBe('no-store');
    expect((await request('terminal/stream', session, id)).status).toBe(409);
    if (!stream.body) throw new Error('Missing terminal stream');
    const reader = stream.body.getReader();
    const sample = 'Привет\u0000\u001b[A';
    expect((await request('terminal/input', session, id, sample)).status).toBe(200);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(sample);
    const size = { rows: 36, cols: 110 };
    expect((await request('terminal/resize', session, id, size)).status).toBe(200);
    await expect.poll(() => state.sizes.at(-1)).toEqual(size);
    expect((await request('terminal/input', session, id, 'x'.repeat(65537))).status).toBe(400);
    expect((await request('terminal/close', session, id, {})).status).toBe(200);
    expect((await reader.read()).done).toBe(true);
    expect(await (await request('list?path=/', session)).json()).toEqual({ entries: [] });
    expect(state.logins).toBe(1);
  });

  it('rejects missing authorization, foreign terminal ids, commands and denied PTYs', async () => {
    const { login, request, open, state } = server;
    expect((await request('terminal/open', '', '', dimensions)).status).toBe(401);
    const session = await login();
    for (const invalid of [
      { cols: 513, rows: 24 },
      { ...dimensions, command: 'test' },
      { ...dimensions, directory: '../root' },
      { ...dimensions, directory: '/srv/name\nnext' },
      { ...dimensions, directory: '/srv/name\u001b' },
    ]) {
      expect((await request('terminal/open', session, '', invalid)).status).toBe(400);
    }
    state.allowPty = false;
    const denied = await request('terminal/open', session, '', dimensions);
    expect(denied.status).toBe(422);
    expect(await denied.json()).toMatchObject({ error: 'unsupported' });
    state.allowPty = true;
    const id = await open(session);
    const other = await login();
    const foreign = await request('terminal/stream', other, id);
    expect(foreign.status).toBe(410);
    expect(await foreign.json()).toMatchObject({ error: 'terminal_closed' });
    expect((await request('terminal/close', session, randomUUID(), {})).status).toBe(410);
    expect((await request('terminal/close', session, id, {})).status).toBe(200);
  });

  it('passes the selected folder as data only after a successful POSIX probe', async () => {
    const { login, request, open, state } = server;
    const session = await login();
    const directory = "/srv/it's here/Каталог $(echo test); &";
    state.probeReply = 'OpenSCP';
    const id = await open(session, directory);
    expect(state.commands).toHaveLength(2);
    const [probe, start] = state.commands;
    expect(probe).not.toContain(directory);
    expect(start).not.toContain('echo test');
    const argument = /openscp '((?:\\0[0-7]{3})+)'$/u.exec(start ?? '')?.[1] ?? '';
    const bytes = Array.from(argument.matchAll(/\\0([0-7]{3})/gu), (match) =>
      parseInt(match[1] ?? '', 8),
    );
    expect(Buffer.from(bytes).toString()).toBe(directory);
    expect(state.sizes).toEqual([dimensions]);
    expect(state.input).toBe('');
    expect((await request('terminal/close', session, id, {})).status).toBe(200);
  });

  it.each(['', 'not a POSIX server', 'OpenSCP'])(
    'uses a plain shell with no simulated keystrokes when startup is unsupported (%s)',
    async (probeReply) => {
      const { login, request, open, state } = server;
      const session = await login();
      state.probeReply = probeReply;
      state.allowStartup = false;
      const id = await open(session, '/srv/test');
      expect(state.commands).toHaveLength(probeReply === 'OpenSCP' ? 2 : 1);
      expect(state.input).toBe('');
      expect((await request('terminal/close', session, id, {})).status).toBe(200);
    },
  );

  it('releases the shell on stream cancellation and on SFTP disconnect', async () => {
    const { shells, login, request, open } = server;
    const session = await login();
    const first = await open(session);
    const stream = await request('terminal/stream', session, first);
    if (!stream.body) throw new Error('Missing terminal stream');
    await stream.body.cancel();
    await expect.poll(() => shells.size).toBe(0);
    const next = await open(session);
    expect(next).not.toBe(first);
    const second = await request('terminal/stream', session, next);
    expect((await request('terminal/close', session, first, {})).status).toBe(410);
    expect((await request('disconnect', session, '', {})).status).toBe(200);
    expect(await second.text()).toBe('');
    await expect.poll(() => shells.size).toBe(0);
    expect((await request('terminal/input', session, next, 'x')).status).toBe(401);
  });

  it('delivers buffered output and ends the stream on remote shell exit', async () => {
    const { login, request, open, shells } = server;
    const session = await login();
    const id = await open(session);
    const shell = [...shells][0];
    if (!shell) throw new Error('Missing test channel');
    shell.write('fixture prompt');
    const response = await request('terminal/stream', session, id);
    shell.stderr.write(' warning');
    shell.end();
    expect(await response.text()).toBe('fixture prompt warning');
    expect((await request('terminal/input', session, id, 'x')).status).toBe(410);
    expect((await request('list?path=/', session)).status).toBe(200);
  });
});

// Виртуальные часы не должны останавливать таймеры живых HTTP- и SSH-соединений.
describe('Web terminal deadlines', () => {
  const open = async () => {
    const channel = Object.assign(new PassThrough(), {
      stderr: new PassThrough(),
      setWindow: vi.fn(),
    });
    const connection = { openTerminal: async () => channel };
    const terminal = new WebTerminal();
    const signal = new AbortController().signal;
    await terminal.open(connection, dimensions, signal);
    return { terminal, channel, signal };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires an unattached terminal after 30 seconds', async () => {
    const { terminal, channel } = await open();
    vi.advanceTimersByTime(29999);
    expect(terminal.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(terminal.closed).toBe(true);
    expect(channel.destroyed).toBe(true);
  });

  it('ends a stream after 15 idle minutes from the last activity', async () => {
    const { terminal, channel, signal } = await open();
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    const stream = terminal.stream(response, signal);
    const idle = 15 * 60 * 1000;
    vi.advanceTimersByTime(idle - 1);
    expect(terminal.closed).toBe(false);
    const activity = once(channel, 'data');
    channel.write('activity');
    await activity;
    vi.advanceTimersByTime(idle - 1);
    expect(terminal.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(terminal.closed).toBe(true);
    await stream;
    expect(channel.destroyed).toBe(true);
    expect(response.writableEnded).toBe(true);
    await expect(terminal.input(async () => Buffer.from('x'), signal)).rejects.toThrow(
      TerminalClosed,
    );
  });
});
