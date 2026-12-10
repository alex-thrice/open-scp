import { randomBytes, randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScpConnection } from '../../src/main/providers/scp/scp-connection';
import { ScpProvider } from '../../src/main/providers/scp/scp-provider';
import { createRemoteProviderPath } from '../../src/shared/models/provider-path';
import { fixtureProfile } from './sftp-harness';

const scpPath = (path: string) => createRemoteProviderPath('scp', path);

describe('OpenSSH SCP', () => {
  let provider: ScpProvider;
  let root: string | undefined;
  let trusted: string | undefined;

  beforeEach(() => {
    root = undefined;
    trusted = undefined;
    provider = new ScpProvider(
      new ScpConnection(
        { ...fixtureProfile(), kind: 'scp' },
        async () => ({ password: 'fixture-password-only' }),
        { getHostKey: () => trusted },
      ),
    );
  });

  afterEach(async () => {
    try {
      if (root) await provider.delete(scpPath(root), { recursive: true });
    } finally {
      await provider.disconnect();
    }
  });

  const connect = async () => {
    await expect(provider.connect()).rejects.toMatchObject({ code: 'HOST_KEY_UNKNOWN' });
    trusted = provider.connection.hostKey?.fingerprint;
    await provider.connect();
    expect(provider.connectionState).toBe('connected');
  };

  it('browses, uploads, downloads, renames and deletes files with literal names', async () => {
    await connect();
    const directory = `/home/fixture/data/scp-${randomUUID()}`;
    await provider.createDirectory(scpPath(directory));
    root = directory;
    const original = scpPath(`${root}/.файл 'quote' [$NAME].bin`);
    const content = randomBytes(256 * 1024);
    const writer = (
      await provider.openWrite(original, { expectedSize: BigInt(content.length), overwrite: false })
    ).getWriter();
    await writer.write(content.subarray(0, 100000));
    await writer.write(content.subarray(100000));
    await writer.close();

    await expect(provider.list(scpPath(root))).resolves.toEqual([
      expect.objectContaining({ path: original, kind: 'file', size: BigInt(content.length) }),
    ]);
    expect(await buffer(await provider.openRead(original))).toEqual(content);
    const renamed = scpPath(`${root}/renamed.bin`);
    await provider.rename(original, renamed);
    await expect(provider.stat(original)).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    await expect(provider.delete(scpPath(root), { recursive: false })).rejects.toMatchObject({
      code: 'PROVIDER_CONFLICT',
    });
    await provider.delete(renamed, { recursive: false });
    await expect(provider.list(scpPath(root))).resolves.toEqual([]);
  });

  it('preserves the published file when an upload is canceled or a concurrent write wins', async () => {
    await connect();
    const directory = `/home/fixture/data/scp-${randomUUID()}`;
    await provider.createDirectory(scpPath(directory));
    root = directory;
    const destination = scpPath(`${root}/destination.bin`);
    const first = (
      await provider.openWrite(destination, { expectedSize: 0n, overwrite: false })
    ).getWriter();
    const second = (
      await provider.openWrite(destination, { expectedSize: 1n, overwrite: false })
    ).getWriter();
    await second.write(Uint8Array.of(7));
    await first.close();
    await expect(second.close()).rejects.toMatchObject({ code: 'PROVIDER_CONFLICT' });

    const cancellation = new AbortController();
    const pending = (
      await provider.openWrite(destination, {
        expectedSize: 4n,
        overwrite: true,
        signal: cancellation.signal,
      })
    ).getWriter();
    await pending.write(Uint8Array.of(8));
    cancellation.abort();
    await expect(pending.close()).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(await buffer(await provider.openRead(destination))).toHaveLength(0);
    await vi.waitFor(async () => {
      expect((await provider.list(scpPath(directory))).map((entry) => entry.name)).toEqual([
        'destination.bin',
      ]);
    });
  });
});
