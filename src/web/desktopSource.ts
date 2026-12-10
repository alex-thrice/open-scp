import type { readDesktopDatabase } from './readDesktopDatabase';
import { checkLocalAccess } from './local';
import type { DesktopSource } from './storage';
import { browserSession, sessionSignal } from './browserSession';

export type DesktopData = ReturnType<typeof readDesktopDatabase>;
const databaseName = 'settings.sqlite';

interface FilePickerWindow extends Window {
  showOpenFilePicker?: (options: {
    id: string;
    types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
}

export const pickDesktopFile = () => {
  const browser: FilePickerWindow = window;
  const session = browserSession();
  session?.signal.throwIfAborted();
  return browser
    .showOpenFilePicker?.({
      id: session ? 'osc-db-' + session.scope.slice(0, 20) : 'openscp-settings',
      types: [
        {
          description: databaseName,
          accept: { 'application/vnd.sqlite3': ['.sqlite', '.db', '.sqlite3'] },
        },
      ],
    })
    .then((handles) => {
      session?.signal.throwIfAborted();
      return handles[0];
    });
};

export const getDesktopFile = async (source: DesktopSource, request: boolean) => {
  if (
    !(await checkLocalAccess(source, 'read')) &&
    !(request && (await checkLocalAccess(source, 'read', true)))
  )
    throw new DOMException('', 'NotAllowedError');
  if (source.kind === 'file') return source.getFile();
  // SQLite в браузере читает снимок основного файла без журнала активной транзакции.
  for (const suffix of ['-journal', '-wal']) {
    try {
      const journal = await source.getFileHandle(databaseName + suffix);
      if ((await journal.getFile()).size) throw new DOMException('', 'NotReadableError');
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }
  const handle = await source.getFileHandle(databaseName);
  return handle.getFile();
};

export const readDesktopFile = async (file: File): Promise<DesktopData> => {
  if (file.size > 64 * 1024 * 1024) throw new DOMException('', 'QuotaExceededError');
  const signal = sessionSignal();
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./sqlite.worker.ts', import.meta.url), { type: 'module' });
  let timeout: number | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<DesktopData>((resolve, reject) => {
      const fail = () => reject(new Error('Invalid desktop database'));
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      timeout = window.setTimeout(fail, 30000);
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = (event: MessageEvent<DesktopData | null>) => {
        if (event.data) resolve(event.data);
        else fail();
      };
      worker.postMessage(file);
    });
  } finally {
    window.clearTimeout(timeout);
    if (abort) signal?.removeEventListener('abort', abort);
    worker.terminate();
  }
};
