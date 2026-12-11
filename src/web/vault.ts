import { z } from 'zod';
import { describeProfile, type WebCredentials, type WebProfile } from './profiles';
import type { VaultStore } from './vaultStore';

const iterations = 600_000;
export const minMasterLength = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  iterations: z.literal(iterations),
  salt: z.string().length(24),
  iv: z.string().length(16),
  ciphertext: z.string().min(24),
});
const secret = z.string().min(1).max(65536);
const itemFields = { id: z.string().min(1), name: z.string(), detail: z.string() };
const personalEntry = z.strictObject({
  ...itemFields,
  credentials: z.union([
    z.strictObject({ password: secret }),
    z.strictObject({
      accessKeyId: z.string().min(1).max(256),
      secretAccessKey: secret,
      sessionToken: secret.optional(),
    }),
  ]),
});
const corporateCredentials = z.strictObject({
  password: secret,
  username: z.string().min(1).max(512).optional(),
});
const corporateEntry = z.strictObject({
  ...itemFields,
  kind: z.literal('enterprise'),
  credentials: corporateCredentials,
});
const entrySchema = z.union([personalEntry, corporateEntry]);

export type VaultScope = 'desktop' | 'browser';
export interface VaultItem {
  id: string;
  name: string;
  detail: string;
}
export type CorporateCredentials = z.infer<typeof corporateCredentials>;

interface CorporateVaultItem extends VaultItem {
  kind: 'enterprise';
}

type Entry = z.infer<typeof entrySchema>;

export const corporateVaultItem = (
  connectionId: string,
  challenge: { mode: 'password' | 'username-password'; scope: string },
  name: string,
): CorporateVaultItem => ({
  id: JSON.stringify(['enterprise', connectionId, challenge.mode, challenge.scope]),
  kind: 'enterprise',
  name,
  detail: 'OpenSCP Enterprise',
});

export const vaultItem = (
  scope: VaultScope,
  profile: WebProfile,
  fingerprint?: string,
): VaultItem => {
  // Browser profiles retain their IDs. Desktop snapshots deliberately get fresh
  // browser IDs on every read, so identify those by their source group and name.
  const identity = scope === 'desktop' ? [profile.group, profile.name] : profile.id;
  const target =
    profile.kind === 's3'
      ? [
          profile.endpoint,
          profile.region,
          profile.bucket,
          profile.initialPrefix,
          profile.forcePathStyle,
          profile.accessKeyId,
        ]
      : profile.kind === 'webdav'
        ? [profile.url, profile.username]
        : [profile.host, profile.port, profile.username];
  return {
    id: JSON.stringify([scope, identity, profile.kind, target, fingerprint]),
    name: profile.name,
    detail: profile.kind.toUpperCase() + ' · ' + describeProfile(profile),
  };
};

export const vaultScopeFor = (
  profile: WebProfile,
  browser: readonly WebProfile[],
  desktop: readonly WebProfile[],
): VaultScope | undefined => {
  const matches = (scope: VaultScope, candidate: WebProfile) =>
    candidate.id === profile.id && vaultItem(scope, candidate).id === vaultItem(scope, profile).id;
  if (desktop.some((candidate) => matches('desktop', candidate))) return 'desktop';
  if (browser.some((candidate) => matches('browser', candidate))) return 'browser';
  return undefined;
};

const encode = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};
const decode = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

const deriveKey = async (password: string, salt: Uint8Array<ArrayBuffer>) => {
  if (!password || salt.byteLength !== 16) throw new Error('vault.invalid');
  const bytes = encoder.encode(password);
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    bytes.fill(0);
  }
};
const algorithm = (iv: Uint8Array<ArrayBuffer>, salt: string) => ({
  name: 'AES-GCM',
  iv,
  additionalData: encoder.encode(JSON.stringify(['OpenSCP Web vault', 1, iterations, salt])),
});

interface Session {
  key: CryptoKey;
  salt: string;
  entries: Entry[];
}

const seal = async ({ key, salt, entries }: Session) => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(entries));
  try {
    const ciphertext = await crypto.subtle.encrypt(algorithm(iv, salt), key, plaintext);
    return JSON.stringify({
      version: 1,
      iterations,
      salt,
      iv: encode(iv),
      ciphertext: encode(new Uint8Array(ciphertext)),
    });
  } finally {
    plaintext.fill(0);
  }
};

const decrypt = async (record: string, password: string): Promise<Session> => {
  const { salt, iv, ciphertext } = envelopeSchema.parse(JSON.parse(record));
  const key = await deriveKey(password, decode(salt));
  const plaintext = await crypto.subtle.decrypt(
    algorithm(decode(iv), salt),
    key,
    decode(ciphertext),
  );
  try {
    const entries = z.array(entrySchema).parse(JSON.parse(decoder.decode(plaintext)));
    return { key, salt, entries: entries as Entry[] };
  } finally {
    new Uint8Array(plaintext).fill(0);
  }
};

export interface VaultSnapshot {
  phase: 'loading' | 'empty' | 'locked' | 'unlocked' | 'unavailable';
  busy: boolean;
  items: readonly VaultItem[];
}

export class PasswordVault {
  private record: string | undefined;
  private session: Session | undefined;
  private generation = 0;
  private queue = Promise.resolve();
  private state: VaultSnapshot = { phase: 'loading', busy: false, items: [] };
  private listeners = new Set<() => void>();

  constructor(private readonly store: VaultStore) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(changes: Partial<VaultSnapshot>) {
    this.state = { ...this.state, ...changes };
    this.listeners.forEach((listener) => listener());
  }

  private setSession(session?: Session) {
    this.session = session;
    this.publish({
      phase: session ? 'unlocked' : this.record === undefined ? 'empty' : 'locked',
      items: session?.entries.map(({ id, name, detail }) => ({ id, name, detail })) ?? [],
    });
  }

  lock() {
    this.generation++;
    if (this.session) this.setSession();
  }

  // Serialise the full read-modify-encrypt-write sequence, not just the IDB transaction.
  private run<T>(action: (generation: number) => Promise<T>) {
    const generation = this.generation;
    const task = this.queue.then(async () => {
      if (generation !== this.generation) throw new Error('vault.changed');
      this.publish({ busy: true });
      try {
        return await action(generation);
      } finally {
        this.publish({ busy: false });
      }
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async refresh() {
    await this.run(async () => {
      if (!globalThis.crypto?.subtle) throw new Error('vault.unavailable');
      const current = await this.store.read();
      if (this.record !== current || ['loading', 'unavailable'].includes(this.state.phase)) {
        this.record = current;
        this.setSession();
      }
    }).catch((reason: unknown) => {
      if (reason instanceof Error && reason.message === 'vault.changed') return;
      this.session = undefined;
      this.publish({ phase: 'unavailable', items: [] });
    });
  }

  private async commit(session: Session | undefined, generation: number) {
    const next = session ? await seal(session) : undefined;
    if (generation !== this.generation) throw new Error('vault.changed');
    if (!(await this.store.replace(this.record, next))) {
      this.record = await this.store.read();
      this.lock();
      this.setSession();
      throw new Error('vault.changed');
    }
    this.record = next;
    this.setSession(generation === this.generation ? session : undefined);
  }

  create(password: string) {
    return this.run(async (generation) => {
      if (this.state.phase !== 'empty') throw new Error('vault.changed');
      if (Array.from(password).length < minMasterLength) throw new Error('vault.short');
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKey(password, salt);
      await this.commit({ key, salt: encode(salt), entries: [] }, generation);
    });
  }

  unlock(password: string) {
    return this.run(async (generation) => {
      if (this.record === undefined) throw new Error('vault.changed');
      const session = await decrypt(this.record, password).catch(() => {
        this.setSession();
        throw new Error('vault.invalid');
      });
      if (generation !== this.generation) throw new Error('vault.changed');
      this.setSession(session);
    });
  }

  async credentials(id: string): Promise<WebCredentials> {
    await this.refresh();
    const entry = this.session?.entries.find((item) => item.id === id);
    if (!entry || 'kind' in entry) throw new Error('vault.changed');
    if ('password' in entry.credentials) return entry.credentials;
    const { sessionToken, ...keys } = entry.credentials;
    return { ...keys, ...(sessionToken === undefined ? {} : { sessionToken }) };
  }

  async corporateCredentials(id: string) {
    await this.refresh();
    const entry = this.session?.entries.find((item) => item.id === id);
    if (!entry || !('kind' in entry)) throw new Error('vault.changed');
    return entry.credentials;
  }

  save(item: VaultItem, credentials: WebCredentials) {
    return this.saveEntry(personalEntry, { ...item, credentials });
  }

  saveCorporate(item: CorporateVaultItem, credentials: CorporateCredentials) {
    return this.saveEntry(corporateEntry, { ...item, credentials });
  }

  private saveEntry(schema: z.ZodType<Entry>, value: Entry) {
    return this.run(async (generation) => {
      if (!this.session) throw new Error('vault.changed');
      const entry = schema.safeParse(value);
      if (!entry.success) throw new Error('vault.failed');
      const entries = this.session.entries.filter(({ id }) => id !== entry.data.id);
      entries.push(entry.data);
      await this.commit({ ...this.session, entries }, generation);
    });
  }

  forget(id: string) {
    return this.run(async (generation) => {
      if (!this.session) throw new Error('vault.changed');
      const entries = this.session.entries.filter((entry) => entry.id !== id);
      await this.commit({ ...this.session, entries }, generation);
    });
  }

  reset() {
    return this.run((generation) => this.commit(undefined, generation));
  }
}
