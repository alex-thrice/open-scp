// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebDavConnection } from '../../src/main/providers/webdav/webdav-connection';
import { WebDavProvider } from '../../src/main/providers/webdav/webdav-provider';
import {
  createProvider,
  displayPath,
  remoteEndpoint,
  remotePath,
} from '../../src/web-server/providers';
import { copyFile } from '../../src/web-server/transfers';
import {
  fixtureMailruPassword,
  fixtureMailruUsername,
  startWebDavFixture,
  type WebDavFixture,
} from '../fixtures/webdav-fixture';

describe('Web remote profiles', () => {
  it('preserves S3 bucket, prefix and virtual directory paths', () => {
    const { provider, path } = createProvider({
      kind: 's3',
      region: 'us-east-1',
      endpoint: 'https://objects.example.test',
      forcePathStyle: true,
      bucket: 'files',
      initialPrefix: 'Folder A/тест',
      accessKeyId: 'fixture',
      secretAccessKey: randomUUID(),
    });
    expect(path).toBe('/files/Folder A/тест/');
    expect(displayPath(remotePath(provider, path))).toBe(path);
    expect(remotePath(provider, path + 'file.txt')).toEqual({
      provider: 's3',
      bucket: 'files',
      key: 'Folder A/тест/file.txt',
    });
    expect(() => remotePath(provider, '/files/../outside')).toThrow();
  });

  it('rejects missing SSH trust, insecure WebDAV URLs and local provider requests', () => {
    const fields = { username: 'fixture', password: randomUUID(), host: 'localhost', port: 22 };
    for (const kind of ['sftp', 'scp', 'local'])
      expect(() => createProvider({ ...fields, kind })).toThrow();
    expect(() => createProvider({ ...fields, kind: 'webdav', url: 'http://server/' })).toThrow();
  });

  it('identifies the same remote files across SSH protocols and host casing', () => {
    const fields = {
      username: 'fixture',
      password: randomUUID(),
      fingerprint: 'SHA256:' + 'A'.repeat(43),
      port: 22,
    };
    const sftp = createProvider({ ...fields, kind: 'sftp', host: 'TEST.example.' });
    const scp = createProvider({ ...fields, kind: 'scp', host: 'test.example' });
    expect(remoteEndpoint(sftp.provider)).toBe(remoteEndpoint(scp.provider));
  });

  it('validates optional transfer settings only for SFTP, including legacy logins', () => {
    const login = {
      host: 'test.example',
      port: 22,
      username: 'fixture',
      password: randomUUID(),
      fingerprint: 'SHA256:' + 'A'.repeat(43),
    };
    const valid = { sftpUploadConcurrency: 1, sftpDownloadConcurrency: 128 };
    expect(createProvider(login).provider.kind).toBe('sftp');
    expect(createProvider({ ...login, transferSettings: valid }).provider.kind).toBe('sftp');
    for (const transferSettings of [
      { ...valid, sftpUploadConcurrency: 0 },
      { ...valid, sftpDownloadConcurrency: 129 },
      { sftpUploadConcurrency: 2 },
      { ...valid, additional: true },
    ]) {
      expect(() => createProvider({ ...login, kind: 'sftp', transferSettings })).toThrow();
      expect(createProvider({ ...login, kind: 'scp', transferSettings }).provider.kind).toBe('scp');
    }
  });
});

describe('Web gateway streaming between remote sessions', () => {
  let fixture: WebDavFixture;
  let source: WebDavProvider;
  let target: WebDavProvider;
  const original = Buffer.from('Входной файл');
  const previous = Buffer.from('Previous');
  const open = () =>
    new WebDavProvider(
      new WebDavConnection(
        {
          kind: 'webdav',
          id: randomUUID(),
          name: 'Fixture',
          url: 'https://files.example.test/',
          username: fixtureMailruUsername,
          authentication: {
            method: 'password',
            secret: { id: randomUUID(), storage: 'safe-storage' },
          },
        },
        async () => ({ password: fixtureMailruPassword }),
        fixture.endpoint,
      ),
    );
  const transfer = (overwrite: boolean, progress?: (bytes: bigint) => void) =>
    copyFile(
      source,
      remotePath(source, '/source'),
      target,
      remotePath(target, '/копия 1'),
      BigInt(original.length),
      overwrite,
      new AbortController().signal,
      progress,
    );

  beforeEach(async () => {
    fixture = await startWebDavFixture();
    fixture.entries.set('/source', { kind: 'file', content: original });
    fixture.entries.set('/копия 1', { kind: 'file', content: previous });
    source = open();
    target = open();
    await Promise.all([source.connect(), target.connect()]);
  });

  afterEach(async () => {
    await Promise.all([source.disconnect(), target.disconnect()]);
    await fixture.close();
  });

  it('publishes a verified file only after explicit replacement', async () => {
    await expect(transfer(false)).rejects.toMatchObject({ code: 'PROVIDER_CONFLICT' });
    expect(fixture.entries.get('/копия 1')?.content).toEqual(previous);
    const counts: bigint[] = [];
    await transfer(true, (bytes) => counts.push(bytes));
    expect(counts.at(-1)).toBe(BigInt(original.length));
    expect(fixture.entries.get('/копия 1')?.content).toEqual(original);
    expect(fixture.entries.size).toBe(3);
  });

  it('prevents same-file replacement across two connections to one resource', async () => {
    const path = remotePath(source, '/source');
    await expect(
      copyFile(
        source,
        path,
        target,
        path,
        BigInt(original.length),
        true,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_INVALID_PATH' });
    expect(fixture.requests.some((request) => request.method === 'PUT')).toBe(false);
  });

  it('keeps the old file when a source sends fewer bytes than advertised', async () => {
    fixture.overrides.set('GET /source', { status: 200, body: 'short' });
    await expect(transfer(true)).rejects.toMatchObject({ code: 'PROVIDER_IO_ERROR' });
    expect(fixture.entries.get('/копия 1')?.content).toEqual(previous);
    expect(fixture.requests.some((request) => request.method === 'MOVE')).toBe(false);
    expect(fixture.entries.size).toBe(3);
  });

  it('cleans up a partial WebDAV upload that appears after the first cleanup probe', async () => {
    fixture.overrides.set('GET /source', { status: 200, body: 'short' });
    const remove = target.delete.bind(target);
    vi.spyOn(target, 'delete').mockImplementationOnce(async (path, options) => {
      // Сервер ещё не обработал обрыв PUT в момент первого PROPFIND.
      const temporary = displayPath(path);
      const probe = 'PROPFIND ' + temporary;
      fixture.overrides.set(probe, { status: 404 });
      try {
        await remove(path, options);
      } finally {
        fixture.overrides.delete(probe);
        fixture.entries.set(temporary, { kind: 'file', content: Buffer.from('short') });
      }
    });

    await expect(transfer(true)).rejects.toMatchObject({ code: 'PROVIDER_IO_ERROR' });
    expect(fixture.entries.get('/копия 1')?.content).toEqual(previous);
    expect(fixture.requests.some((request) => request.method === 'MOVE')).toBe(false);
    expect(fixture.requests.filter(({ method }) => method === 'DELETE')).toEqual([
      expect.objectContaining({ path: expect.stringMatching(/^\/\.openscp-[\da-f-]+\.part$/u) }),
    ]);
    expect(fixture.entries.size).toBe(3);
  });
});
