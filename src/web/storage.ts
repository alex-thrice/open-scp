import { defaultAppearance, type Appearance } from '@shared/ipc/workspace';
import type { WebProfile } from './profiles';
import type { DesktopData } from './desktopSource';
import { browserSession } from './browserSession';
import { readPersonal, writePersonal } from './protectedStorage';
import {
  defaultKeyboardShortcuts,
  type KeyboardShortcuts,
} from '@shared/models/keyboard-shortcuts';
import type { TransferSettings } from '@shared/models/transfer-settings';

export type ConflictPolicy = 'ask' | 'overwrite' | 'skip' | 'rename';

export const webDefaultShortcuts: KeyboardShortcuts = {
  ...defaultKeyboardShortcuts,
  newWorkspace: { key: 'F7', shift: true, alt: false, primary: false },
  closeWorkspace: { key: 'F8', shift: true, alt: false, primary: false },
};

export interface Preferences {
  language: 'ru' | 'en';
  appearance: Appearance;
  profiles: readonly WebProfile[];
  folders?: readonly string[];
  useDesktopAppearance?: boolean;
  useDesktopLanguage?: boolean;
  rememberPaths?: boolean;
  confirmTabClose?: boolean;
  keyboardShortcuts?: KeyboardShortcuts;
  transferSettings?: TransferSettings;
  conflictPolicy?: ConflictPolicy;
}

export const defaults: Preferences = {
  language: navigator.language.startsWith('ru') ? 'ru' : 'en',
  appearance: defaultAppearance,
  profiles: [],
};

export interface SavedFolder {
  root: FileSystemDirectoryHandle;
  path: string;
}

export type SavedRemoteTab =
  | { kind: 'remote'; profile: WebProfile; path: string }
  | { kind: 'enterprise'; connectionId: string };

export type SavedTabLocation = { kind: 'local'; folder: SavedFolder } | SavedRemoteTab;

export interface SavedPane {
  readonly active: string;
  readonly tabs: readonly { id: string; location?: SavedTabLocation | undefined }[];
}

export type DesktopSource = FileSystemDirectoryHandle | FileSystemFileHandle;

interface BrowserData {
  preferences: Preferences;
  desktopDatabase: DesktopSource;
  desktopSnapshot: DesktopData;
  left: SavedFolder;
  right: SavedFolder;
  leftPane: SavedPane;
  rightPane: SavedPane;
}

let databasePromise: Promise<IDBDatabase> | undefined;
const open = () =>
  (databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('openscp', 2);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        request.result.createObjectStore('workspace');
        return;
      }
      const store = request.transaction?.objectStore('workspace');
      if (!store) return;
      for (const key of ['preferences', 'desktopSnapshot']) {
        const existing = store.get(key);
        existing.onsuccess = () => {
          // Version 1 stored SFTP profiles without a protocol discriminator in both records.
          const current: { profiles: { kind?: string }[] } | undefined = existing.result;
          if (!current || !Array.isArray(current.profiles)) return;
          const profiles = current.profiles.map((profile) =>
            profile.kind === undefined ? { ...profile, kind: 'sftp' } : profile,
          );
          store.put({ ...current, profiles }, key);
        };
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  }));

const usesLocalHandle = (key: keyof BrowserData) =>
  key === 'desktopDatabase' || key === 'left' || key === 'right';

export const restore = async <Key extends keyof BrowserData>(key: Key) => {
  const session = browserSession();
  if (session) {
    session.signal.throwIfAborted();
    if (usesLocalHandle(key)) return undefined;
    return (await readPersonal(session, key)) as BrowserData[Key] | undefined;
  }
  const database = await open();
  return new Promise<BrowserData[Key] | undefined>((resolve, reject) => {
    const request = database.transaction('workspace').objectStore('workspace').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
};

export const save = async <Key extends keyof BrowserData>(
  key: Key,
  value: BrowserData[Key] | null,
) => {
  const session = browserSession();
  if (session) {
    session.signal.throwIfAborted();
    if (key === 'desktopDatabase') return writePersonal(session, 'desktopSnapshot', undefined);
    if (usesLocalHandle(key)) return;
    if (value !== null && (key === 'leftPane' || key === 'rightPane')) {
      const pane = value as SavedPane;
      return writePersonal(session, key, {
        active: pane.active,
        tabs: pane.tabs.map(({ id, location }) =>
          location?.kind === 'remote' ? { id, location } : { id },
        ),
      });
    }
    return writePersonal(session, key, value ?? undefined);
  }
  const database = await open();
  return new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('workspace', 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    const store = transaction.objectStore('workspace');
    // Переключаем источник атомарно, чтобы после перезапуска остался только выбранный режим.
    if (key === 'desktopDatabase') store.delete('desktopSnapshot');
    if (key === 'desktopSnapshot') store.delete('desktopDatabase');
    if (value === null) store.delete(key);
    else store.put(value, key);
  });
};
