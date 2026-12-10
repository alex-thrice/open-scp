import { z } from 'zod';

const hostName = z
  .string()
  .min(1)
  .max(253)
  .refine(
    (host) =>
      host === host.trim().toLowerCase() && !/[\s@/\\?#]/u.test(host) && !host.includes('\0'),
  );
const portNumber = z.number().int().min(1).max(65535);
const sshFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u);
const entry = z.strictObject({ host: hostName, port: portNumber, fingerprint: sshFingerprint });
export type KnownHost = z.infer<typeof entry>;

// Keep short names, FQDNs, IP addresses and ports distinct. Do not resolve aliases.
const endpoint = (host: string, port: number): [string, number] => [
  hostName.parse(host.trim().toLowerCase()),
  portNumber.parse(port),
];

let database: Promise<IDBDatabase> | undefined;
const open = () => {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('openscp-known-hosts', 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore('hosts', { keyPath: ['host', 'port'] });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          database = undefined;
        };
        resolve(db);
      };
    }).catch((error: unknown) => {
      database = undefined;
      throw error;
    });
  }
  return database;
};

// Compare and write in a single IndexedDB transaction so concurrent tabs cannot
// overwrite a different key or revoke a key that has since been replaced.
const query = async <T>(
  mode: 'readonly' | 'readwrite',
  read: (store: IDBObjectStore) => IDBRequest,
  apply: (value: unknown, store: IDBObjectStore) => T,
) => {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction('hosts', mode);
    const store = transaction.objectStore('hosts');
    const request = read(store);
    let result: T;
    request.onsuccess = () => {
      try {
        result = apply(request.result, store);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error);
  });
};

export const knownHosts = {
  async get(host: string, port: number): Promise<string | undefined> {
    const key = endpoint(host, port);
    return query(
      'readonly',
      (store) => store.get(key),
      (value) => entry.optional().parse(value)?.fingerprint,
    );
  },
  async trust(host: string, port: number, fingerprint: string): Promise<'trusted' | 'mismatch'> {
    const key = endpoint(host, port);
    sshFingerprint.parse(fingerprint);
    return query(
      'readwrite',
      (store) => store.get(key),
      (value, store) => {
        if (value !== undefined)
          return entry.parse(value).fingerprint === fingerprint ? 'trusted' : 'mismatch';
        store.add({ host: key[0], port: key[1], fingerprint });
        return 'trusted';
      },
    );
  },
  async forget(host: string, port: number, expectedFingerprint: string): Promise<boolean> {
    const key = endpoint(host, port);
    sshFingerprint.parse(expectedFingerprint);
    return query(
      'readwrite',
      (store) => store.get(key),
      (value, store) => {
        if (entry.optional().parse(value)?.fingerprint !== expectedFingerprint) return false;
        store.delete(key);
        return true;
      },
    );
  },
  list(): Promise<KnownHost[]> {
    return query(
      'readonly',
      (store) => store.getAll(),
      (values) => z.array(entry).parse(values),
    );
  },
};
