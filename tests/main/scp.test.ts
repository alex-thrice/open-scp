// @vitest-environment node
import type { Client } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScpChannel } from '../../src/main/providers/scp/scp-channel';
import { ScpConnection } from '../../src/main/providers/scp/scp-connection';
import { ScpProvider } from '../../src/main/providers/scp/scp-provider';
import { createRemoteProviderPath } from '../../src/shared/models/provider-path';

const scpPath = (path: string) => createRemoteProviderPath('scp', path);

class TestConnection extends ScpConnection {
  public override async connect(): Promise<void> {
    const client = {} as Client;
    await this.initialize(client);
    this.client = client;
    this.state = 'connected';
  }
}

const fixture = (probe: string) => {
  const connection = new TestConnection(
    {
      id: 'scp-test',
      name: 'SCP test server',
      kind: 'scp',
      host: 'fixture',
      port: 22,
      username: 'fixture',
      initialDirectory: '/',
      authentication: { method: 'agent' },
    },
    async () => ({}),
    { getHostKey: () => undefined },
  );
  const channel = {
    output: vi.fn().mockResolvedValue(Buffer.from(probe)),
    cancel: vi.fn(),
    acknowledge: vi.fn().mockResolvedValue(undefined),
    write: vi.fn().mockResolvedValue(undefined),
    finish: vi.fn().mockResolvedValue(undefined),
  };
  const open = vi.spyOn(ScpChannel, 'open').mockResolvedValue(channel as unknown as ScpChannel);
  return { provider: new ScpProvider(connection), open, channel };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SCP shell compatibility', () => {
  it('uses stat and exact-target moves when available', async () => {
    const { provider, open, channel } = fixture('stat:41ed 4096 0\nno-ls\ntarget\nno-clobber\n');
    await provider.connect();
    channel.output.mockResolvedValue(Buffer.from('81a4 9007199254740993 1700000000\n'));
    await expect(provider.stat(scpPath('/file'))).resolves.toMatchObject({
      kind: 'file',
      size: 9007199254740993n,
      permissions: 0o100644,
      modifiedAt: '2023-11-14T22:13:20.000Z',
    });
    expect(open.mock.lastCall?.[1]).toContain('stat -c');
    await provider.rename(scpPath('/file'), scpPath('/renamed'));
    expect(open.mock.lastCall?.[1]).toContain('mv -nT');
  });

  it('connects without stat, mktemp or GNU mv options and reads long listings', async () => {
    const { provider, open, channel } = fixture('stat:\nls\nportable\ninteractive\n');
    await provider.connect();
    expect(open.mock.lastCall?.[1]).not.toContain('mktemp');
    const name = ".файл 'quote'\n[&] -> literal";
    channel.output.mockResolvedValue(
      Buffer.from(
        [
          name,
          `-rwSr-sr--    1 0        0               4096 Jan  2  2020 ./${name}`,
          'folder',
          'drwxrwxrwt    2 0        0               4096 May 12  2021 ./folder',
          'link',
          'lrwxrwxrwx    1 0        0                  6 Dec  1  2019 ./link -> folder',
          'device',
          'crw-rw-rw-    1 0        0               1, 3 Jan  1  1970 ./device',
          '',
        ].join('\0'),
      ),
    );
    const entries = await provider.list(scpPath('/data'));
    expect(entries).toMatchObject([
      {
        name,
        path: scpPath(`/data/${name}`),
        kind: 'file',
        permissions: 0o106654,
        size: 4096n,
        modifiedAt: '2020-01-02T00:00:00.000Z',
      },
      { name: 'folder', kind: 'directory', permissions: 0o041777 },
      { name: 'link', kind: 'symbolic-link', permissions: 0o120777 },
      { name: 'device', kind: 'special', size: 0n },
    ]);
    expect(open.mock.lastCall?.[1]).toContain('ls -ldn');
    channel.output.mockResolvedValue(Buffer.from('drwxr-xr-x 2 0 0 4096 Jan 1 2020 /data\n'));
    await expect(provider.stat(scpPath('/data'))).resolves.toMatchObject({ kind: 'directory' });
    await provider.rename(scpPath('/data/file'), scpPath('/data/new'));
    expect(open.mock.lastCall?.[1]).toContain('mv -i');
    expect(open.mock.lastCall?.[1]).toContain('</dev/null');
    const upload = await provider.openWrite(scpPath('/data/new'), {
      expectedSize: 0n,
      overwrite: true,
    });
    const command = open.mock.lastCall?.[1];
    expect(command).toContain('umask 077; mkdir');
    expect(command).toContain('scp -t');
    expect(command).toContain('[ ! -d "$target" ]');
    expect(command).toContain('mv -f ');
    expect(command).not.toContain('mktemp');
    await upload.getWriter().close();
  });

  it('falls back to ls when stat returns incompatible metadata', async () => {
    const { provider } = fixture('stat:%f 4096 %Y\nls\nportable\nno-clobber\n');
    await provider.connect();
    expect(provider.connection.metadataFormat).toBe('ls');
    expect(provider.connection.supportsMoveNoClobber).toBe(true);
  });

  it('interprets recent ls timestamps across a year boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-03T12:00:00Z'));
    const { provider, channel } = fixture('stat:\nls\nportable\ninteractive\n');
    await provider.connect();
    channel.output.mockResolvedValue(Buffer.from('-rw-r--r-- 1 0 0 23 Dec 31 23:59 /file\n'));
    await expect(provider.stat(scpPath('/file'))).resolves.toMatchObject({
      modifiedAt: '2025-12-31T23:59:00.000Z',
    });
  });

  it('rejects a shell which cannot provide directory metadata', async () => {
    const { provider } = fixture('stat:\nno-ls\nportable\ninteractive\n');
    await expect(provider.connect()).rejects.toMatchObject({ code: 'SCP_SERVER_UNSUPPORTED' });
  });
});
