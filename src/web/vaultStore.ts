import { browserSession } from './browserSession';
import { readPersonal, replacePersonal } from './protectedStorage';

// Store one opaque envelope. Never put a password, a CryptoKey or an unencrypted
// index of the accounts into IndexedDB.
export interface VaultStore {
  read(): Promise<string | undefined>;
  replace(previous: string | undefined, next: string | undefined): Promise<boolean>;
}

let database: Promise<IDBDatabase> | undefined;
const open = () =>
  (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('openscp-vault', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('vault');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  }));

export const browserVaultStore: VaultStore = {
  async read() {
    const session = browserSession();
    if (session) {
      const value = await readPersonal(session, 'vault');
      if (value === undefined || typeof value === 'string') return value;
      throw new Error('Invalid vault record');
    }
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction('vault').objectStore('vault').get('credentials');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },
  async replace(previous, next) {
    const session = browserSession();
    if (session) return replacePersonal(session, 'vault', previous, next);
    const db = await open();
    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction('vault', 'readwrite');
      const store = transaction.objectStore('vault');
      let matched = false;
      // Recheck in the same transaction as the write. A stale tab cannot
      // overwrite another tab's changes or recreate a reset vault.
      const request = store.get('credentials');
      request.onsuccess = () => {
        if (request.result !== previous) return;
        matched = true;
        if (next === undefined) store.delete('credentials');
        else store.put(next, 'credentials');
      };
      transaction.oncomplete = () => resolve(matched);
      transaction.onabort = () => reject(transaction.error);
    });
  },
};
