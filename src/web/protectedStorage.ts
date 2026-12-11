import type { BrowserSession } from './browserSession';

interface EncryptedRecord {
  version: string;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

const storeName = 'encrypted';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
let databasePromise: Promise<IDBDatabase> | undefined;
const open = () =>
  (databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('openscp-personal', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = undefined;
      };
      resolve(database);
    };
  }).catch((failure: unknown) => {
    databasePromise = undefined;
    throw failure;
  }));

const additionalData = (session: BrowserSession, key: string) =>
  encoder.encode(JSON.stringify([session.scope, key]));

export const encryptPersonalRecord = async (
  session: BrowserSession,
  key: string,
  value: unknown,
): Promise<EncryptedRecord> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(session, key) },
      session.key,
      plaintext,
    );
    session.signal.throwIfAborted();
    return { version: crypto.randomUUID(), iv, ciphertext };
  } finally {
    plaintext.fill(0);
  }
};

export const decryptPersonalRecord = async (
  session: BrowserSession,
  key: string,
  record: EncryptedRecord,
): Promise<unknown> => {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: record.iv, additionalData: additionalData(session, key) },
    session.key,
    record.ciphertext,
  );
  try {
    session.signal.throwIfAborted();
    return JSON.parse(decoder.decode(plaintext)) as unknown;
  } finally {
    new Uint8Array(plaintext).fill(0);
  }
};

const readRecord = async (session: BrowserSession, key: string) => {
  session.signal.throwIfAborted();
  const database = await open();
  session.signal.throwIfAborted();
  const record = await new Promise<EncryptedRecord | undefined>((resolve, reject) => {
    const request = database
      .transaction(storeName)
      .objectStore(storeName)
      .get([session.scope, key]);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  session.signal.throwIfAborted();
  return record;
};

export const readPersonal = async (session: BrowserSession, key: string): Promise<unknown> => {
  const record = await readRecord(session, key);
  return record && decryptPersonalRecord(session, key, record);
};

const writeRecord = async (
  session: BrowserSession,
  key: string,
  record: EncryptedRecord | undefined,
  expectedVersion?: string | null,
) => {
  const database = await open();
  session.signal.throwIfAborted();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    let matched = false;
    const abort = () => {
      try {
        transaction.abort();
      } catch (reason) {
        if (!(reason instanceof DOMException && reason.name === 'InvalidStateError')) throw reason;
      }
    };
    const id = [session.scope, key];
    session.signal.addEventListener('abort', abort, { once: true });
    transaction.onabort = () => {
      session.signal.removeEventListener('abort', abort);
      reject(transaction.error ?? session.signal.reason);
    };
    transaction.oncomplete = () => {
      session.signal.removeEventListener('abort', abort);
      if (session.signal.aborted) reject(session.signal.reason);
      else resolve(matched);
    };
    const apply = () => {
      matched = true;
      if (record) store.put(record, id);
      else store.delete(id);
    };
    if (expectedVersion === undefined) apply();
    else {
      const request = store.get(id);
      request.onsuccess = () => {
        const previous = request.result as EncryptedRecord | undefined;
        if ((previous?.version ?? null) === expectedVersion) apply();
      };
    }
  });
};

export const writePersonal = async (
  session: BrowserSession,
  key: string,
  value: unknown,
): Promise<void> => {
  await writeRecord(
    session,
    key,
    value === undefined ? undefined : await encryptPersonalRecord(session, key, value),
  );
};

export const replacePersonal = async (
  session: BrowserSession,
  key: string,
  expected: unknown,
  value: unknown,
): Promise<boolean> => {
  const previous = await readRecord(session, key);
  const before = previous && (await decryptPersonalRecord(session, key, previous));
  if (JSON.stringify(before) !== JSON.stringify(expected)) return false;
  const next = value === undefined ? undefined : await encryptPersonalRecord(session, key, value);
  return writeRecord(session, key, next, previous?.version ?? null);
};
