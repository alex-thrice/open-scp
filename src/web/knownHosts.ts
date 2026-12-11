import { z } from 'zod';
import { browserSession, type BrowserSession } from './browserSession';
import { readPersonal, replacePersonal } from './protectedStorage';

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

const hostList = z.array(entry).optional();
const findHost = (hosts: KnownHost[], key: [string, number]) =>
  hosts.find((record) => record.host === key[0] && record.port === key[1]);

const updatePersonalHosts = async <Result>(
  session: BrowserSession,
  change: (hosts: KnownHost[]) => { result: Result; next?: KnownHost[] },
) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const previous = await readPersonal(session, 'knownHosts');
    const { result, next } = change(hostList.parse(previous) ?? []);
    if (!next || (await replacePersonal(session, 'knownHosts', previous, next))) return result;
  }
  throw new Error('SSH keys changed in another tab');
};

export const knownHosts = {
  async get(host: string, port: number): Promise<string | undefined> {
    const key = endpoint(host, port);
    const session = browserSession();
    if (session)
      return findHost(hostList.parse(await readPersonal(session, 'knownHosts')) ?? [], key)
        ?.fingerprint;
    return query(
      'readonly',
      (store) => store.get(key),
      (value) => entry.optional().parse(value)?.fingerprint,
    );
  },
  async trust(host: string, port: number, fingerprint: string): Promise<'trusted' | 'mismatch'> {
    const key = endpoint(host, port);
    sshFingerprint.parse(fingerprint);
    const session = browserSession();
    if (session)
      return updatePersonalHosts<'trusted' | 'mismatch'>(session, (hosts) => {
        const previous = findHost(hosts, key);
        if (previous)
          return { result: previous.fingerprint === fingerprint ? 'trusted' : 'mismatch' };
        return {
          result: 'trusted',
          next: [...hosts, { host: key[0], port: key[1], fingerprint }],
        };
      });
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
    const session = browserSession();
    if (session)
      return updatePersonalHosts(session, (hosts) => {
        const previous = findHost(hosts, key);
        return previous?.fingerprint === expectedFingerprint
          ? { result: true, next: hosts.filter((record) => record !== previous) }
          : { result: false };
      });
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
  async list(): Promise<KnownHost[]> {
    const session = browserSession();
    if (session) return hostList.parse(await readPersonal(session, 'knownHosts')) ?? [];
    return query(
      'readonly',
      (store) => store.getAll(),
      (values) => z.array(entry).parse(values),
    );
  },
};
