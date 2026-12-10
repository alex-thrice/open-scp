import { describe, expect, it, vi } from 'vitest';
import { getDesktopFile, readDesktopFile } from './desktopSource';

const fixture = (state: PermissionState, journal?: string) => {
  const database = new File(['example'], 'settings.sqlite');
  const requestPermission = vi.fn(async () => 'granted');
  const queryPermission = vi.fn(async () => state);
  const getFileHandle = vi.fn(async (name: string) => {
    if (name === database.name) return { getFile: async () => database };
    if (name === journal) return { getFile: async () => new File(['busy'], name) };
    throw new DOMException('', 'NotFoundError');
  });
  const folder = {
    kind: 'directory',
    getFileHandle,
    queryPermission,
    requestPermission,
  } as unknown as FileSystemDirectoryHandle;
  return { database, folder, getFileHandle, queryPermission, requestPermission };
};

describe('read-only Desktop source', () => {
  it('does not prompt or access any files when the previous grant expires', async () => {
    const { folder, queryPermission, requestPermission, getFileHandle } = fixture('prompt');
    await expect(getDesktopFile(folder, false)).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(queryPermission).toHaveBeenCalledWith({ mode: 'read' });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(getFileHandle).not.toHaveBeenCalled();
  });

  it('requests only read access on a user action and resolves the known database name', async () => {
    const { folder, requestPermission, database, getFileHandle } = fixture('prompt');
    expect(await getDesktopFile(folder, true)).toBe(database);
    expect(requestPermission).toHaveBeenCalledWith({ mode: 'read' });
    expect(getFileHandle.mock.calls).toEqual([
      ['settings.sqlite-journal'],
      ['settings.sqlite-wal'],
      ['settings.sqlite'],
    ]);
  });

  it.each(['settings.sqlite-journal', 'settings.sqlite-wal'])(
    'skips a snapshot with a nonempty %s',
    async (journal) => {
      const { folder, getFileHandle } = fixture('granted', journal);
      await expect(getDesktopFile(folder, false)).rejects.toMatchObject({
        name: 'NotReadableError',
      });
      expect(getFileHandle).not.toHaveBeenCalledWith('settings.sqlite');
    },
  );

  it('accepts a direct file grant without asking for its parent folder', async () => {
    const { database, queryPermission, requestPermission } = fixture('granted');
    const handle = {
      kind: 'file',
      getFile: async () => database,
      queryPermission,
      requestPermission,
    } as unknown as FileSystemFileHandle;
    expect(await getDesktopFile(handle, false)).toBe(database);
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('rejects an oversized database before launching a worker', async () => {
    const file = { size: 64 * 1024 * 1024 + 1 } as File;
    await expect(readDesktopFile(file)).rejects.toMatchObject({ name: 'QuotaExceededError' });
  });
});
