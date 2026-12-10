import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { browserSession } from './browserSession';

type AccessMode = 'read' | 'readwrite';

interface PickerWindow extends Window {
  showDirectoryPicker?(options: {
    mode: AccessMode;
    id?: string;
  }): Promise<FileSystemDirectoryHandle>;
}

interface PermissionHandle extends FileSystemHandle {
  queryPermission(options: { mode: AccessMode }): Promise<PermissionState>;
  requestPermission(options: { mode: AccessMode }): Promise<PermissionState>;
}

export const supportsLocalFolders = (): boolean =>
  typeof window !== 'undefined' &&
  typeof (window as PickerWindow).showDirectoryPicker === 'function';

export const chooseLocalRoot = async (
  mode: AccessMode = 'readwrite',
): Promise<FileSystemDirectoryHandle> => {
  const browser: PickerWindow = window;
  if (!browser.showDirectoryPicker) {
    throw new DOMException(
      'Выбор локальной папки недоступен в этом браузере.',
      'NotSupportedError',
    );
  }
  const session = browserSession();
  session?.signal.throwIfAborted();
  const id = session
    ? 'osc-dir-' + session.scope.slice(0, 20)
    : mode === 'read'
      ? 'openscp-settings'
      : undefined;
  const root = await browser.showDirectoryPicker({ mode, ...(id === undefined ? {} : { id }) });
  session?.signal.throwIfAborted();
  return root;
};

export const checkLocalAccess = async (
  root: FileSystemHandle,
  mode: AccessMode,
  request = false,
): Promise<boolean> => {
  const handle = root as PermissionHandle;
  const status = request
    ? await handle.requestPermission({ mode })
    : await handle.queryPermission({ mode });
  return status === 'granted';
};

const validateName = (name: string): void => {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw new DOMException('Недопустимое имя файла или папки.', 'SyntaxError');
  }
};

const pathParts = (path: string): string[] => {
  if (path === '/') return [];
  if (!path.startsWith('/')) throw new DOMException('Неверный локальный путь.', 'SyntaxError');
  const parts = path.slice(1).split('/');
  parts.forEach(validateName);
  return parts;
};

const directoryAt = async (root: FileSystemDirectoryHandle, parts: string[]) => {
  let directory = root;
  for (const part of parts) directory = await directory.getDirectoryHandle(part);
  return directory;
};

const entryAt = async (root: FileSystemDirectoryHandle, path: string) => {
  const parts = pathParts(path);
  const name = parts.pop();
  if (!name) throw new DOMException('Выберите объект внутри папки.', 'SyntaxError');
  return { directory: await directoryAt(root, parts), name };
};

export const localDirectoryAt = (root: FileSystemDirectoryHandle, path: string) =>
  directoryAt(root, pathParts(path));

export const listLocalDirectory = async (
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<LocalDirectoryEntry[]> => {
  const directory = await localDirectoryAt(root, path);
  const entries: LocalDirectoryEntry[] = [];
  for await (const handle of directory.values()) {
    const file = handle.kind === 'file' ? await handle.getFile() : null;
    entries.push({
      name: handle.name,
      kind: handle.kind,
      path: path === '/' ? `/${handle.name}` : `${path}/${handle.name}`,
      size: BigInt(file?.size ?? 0),
      modifiedAt: file ? new Date(file.lastModified).toISOString() : null,
    });
  }
  return entries;
};

export const getLocalFile = async (
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<File> => {
  const { directory, name } = await entryAt(root, path);
  const handle = await directory.getFileHandle(name);
  return handle.getFile();
};

const findEntry = async (directory: FileSystemDirectoryHandle, name: string) => {
  try {
    return await directory.getFileHandle(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return null;
    if (error instanceof DOMException && error.name === 'TypeMismatchError') {
      return directory.getDirectoryHandle(name);
    }
    throw error;
  }
};

const conflict = (name: string) =>
  new DOMException(`Файл или папка «${name}» уже существует.`, 'InvalidModificationError');

const isUnchanged = async (handle: FileSystemFileHandle, initial: File): Promise<boolean> => {
  const current = await handle.getFile();
  return current.size === initial.size && current.lastModified === initial.lastModified;
};

export const writeLocalFile = async (
  root: FileSystemDirectoryHandle,
  path: string,
  source: ReadableStream<Uint8Array>,
  { overwrite, signal }: { overwrite: boolean; signal?: AbortSignal },
): Promise<void> => {
  try {
    signal?.throwIfAborted();
    const { directory, name } = await entryAt(root, path);
    const existing = await findEntry(directory, name);
    if (existing && (!overwrite || existing.kind === 'directory')) throw conflict(name);
    signal?.throwIfAborted();
    const handle = existing ?? (await directory.getFileHandle(name, { create: true }));
    const initial = await handle.getFile();
    if (!existing && initial.size > 0) throw conflict(name);
    const options = { keepExistingData: false, mode: 'exclusive' };
    let writable: FileSystemWritableFileStream | undefined;
    try {
      writable = await handle.createWritable(options);
      await source.pipeTo(writable, { preventClose: true, ...(signal && { signal }) });
      if (!(await isUnchanged(handle, initial))) {
        throw new DOMException(
          `Файл «${name}» изменился во время передачи.`,
          'InvalidModificationError',
        );
      }
      signal?.throwIfAborted();
      await writable.close();
    } catch (error) {
      await writable?.abort().catch(() => undefined);
      if (!existing && (await isUnchanged(handle, initial).catch(() => false))) {
        await directory.removeEntry(name).catch(() => undefined);
      }
      throw error;
    }
  } catch (error) {
    await source.cancel(error).catch(() => undefined);
    throw error;
  }
};

export const createLocalDirectory = async (root: FileSystemDirectoryHandle, path: string) => {
  const { directory, name } = await entryAt(root, path);
  if (await findEntry(directory, name)) throw conflict(name);
  await directory.getDirectoryHandle(name, { create: true });
};

export const deleteLocalEntry = async (
  root: FileSystemDirectoryHandle,
  path: string,
  recursive = false,
) => {
  const { directory, name } = await entryAt(root, path);
  await directory.removeEntry(name, { recursive });
};

export const renameLocalEntry = async (
  root: FileSystemDirectoryHandle,
  path: string,
  newName: string,
) => {
  validateName(newName);
  const { directory, name } = await entryAt(root, path);
  const handle = await findEntry(directory, name);
  if (!handle) throw new DOMException(`Объект «${name}» не найден.`, 'NotFoundError');
  if (name === newName) return;
  if (await findEntry(directory, newName)) throw conflict(newName);
  if (!('move' in handle) || typeof handle.move !== 'function') {
    throw new DOMException('Браузер не поддерживает переименование.', 'NotSupportedError');
  }
  await handle.move(newName);
};
