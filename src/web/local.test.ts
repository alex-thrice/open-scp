import { describe, expect, it, vi } from 'vitest';
import { checkLocalAccess, getLocalFile, writeLocalFile } from './local';

const destination = (onWrite: (chunk: Uint8Array) => void = () => undefined) => {
  const close = vi.fn();
  const abort = vi.fn();
  const file = new File(['original'], 'report.csv', { lastModified: 123 });
  const getFile = vi.fn(async () => file);
  const createWritable = vi.fn(async () => new WritableStream({ write: onWrite, close, abort }));
  const root = {
    getFileHandle: async () => ({ getFile, createWritable }),
  } as unknown as FileSystemDirectoryHandle;
  return { root, createWritable, getFile, close, abort };
};

describe('browser local folder', () => {
  it('checks a restored handle without prompting until explicitly requested', async () => {
    const requestPermission = vi.fn(async () => 'granted');
    const root = {
      queryPermission: async () => 'prompt',
      requestPermission,
    } as unknown as FileSystemDirectoryHandle;
    expect(await checkLocalAccess(root, 'readwrite')).toBe(false);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(await checkLocalAccess(root, 'readwrite', true)).toBe(true);
    expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
  });

  it('rejects malformed paths before accessing the selected directory', async () => {
    const { root } = destination();
    for (const path of ['/', 'a', '/a/../b', '/a//b', '/a\\b']) {
      await expect(getLocalFile(root, path)).rejects.toMatchObject({ name: 'SyntaxError' });
    }
  });

  it('cancels the download without opening an existing file for writing on conflict', async () => {
    const { root, createWritable } = destination();
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel });
    await expect(
      writeLocalFile(root, '/report.csv', source, { overwrite: false }),
    ).rejects.toMatchObject({
      name: 'InvalidModificationError',
    });
    expect(createWritable).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('streams an accepted replacement and closes the writer once', async () => {
    const write = vi.fn();
    const { root, close, abort } = destination(write);
    const source = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array([1, 2]));
        stream.enqueue(new Uint8Array([3]));
        stream.close();
      },
    });
    await writeLocalFile(root, '/report.csv', source, { overwrite: true });
    expect(write).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
  });

  it('aborts a partial download without committing the replacement', async () => {
    const controller = new AbortController();
    const { root, close, abort } = destination(() => controller.abort());
    const source = new ReadableStream<Uint8Array>({
      start: (stream) => stream.enqueue(new Uint8Array([1, 2])),
    });
    await expect(
      writeLocalFile(root, '/report.csv', source, { overwrite: true, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('checks for external edits before committing the downloaded file', async () => {
    const { root, close, abort, getFile } = destination();
    getFile.mockResolvedValueOnce(new File(['old'], 'report.csv'));
    const source = new ReadableStream<Uint8Array>({ start: (stream) => stream.close() });
    await expect(
      writeLocalFile(root, '/report.csv', source, { overwrite: true }),
    ).rejects.toMatchObject({
      name: 'InvalidModificationError',
    });
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
});
