// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { exportWebProfiles, type WebProfile } from './profiles';
import { corporateVaultItem, PasswordVault, vaultItem, vaultScopeFor } from './vault';
import type { VaultStore } from './vaultStore';

const profile = {
  kind: 'sftp',
  name: 'Reports',
  id: 'one',
  group: 'Work',
  host: 'files.example.test',
  port: 22,
  username: 'reader',
  initialDirectory: '/incoming',
  timeout: 20000,
  keepalive: 10000,
} as const satisfies WebProfile;
const item = vaultItem('browser', profile, 'SHA256:server');
const master = 'test-only master password';
const password = 'one-only secret';

const memoryStore = (): VaultStore => {
  let record: string | undefined;
  return {
    async read() {
      return record;
    },
    async replace(previous, next) {
      if (record !== previous) return false;
      record = next;
      return true;
    },
  };
};

const setup = async () => {
  const store = memoryStore();
  const vault = new PasswordVault(store);
  await vault.refresh();
  expect(vault.snapshot().phase).toBe('empty');
  await vault.create(master);
  return { store, vault };
};

const readRecord = async (store: VaultStore) => {
  const value = await store.read();
  if (value === undefined) throw new Error('Expected an encrypted vault');
  return value;
};

describe('browser credentials vault', () => {
  it('rejects short new master passwords and keeps a queued refresh from undoing a lock', async () => {
    const store = memoryStore();
    const vault = new PasswordVault(store);
    await vault.refresh();
    await expect(vault.create('short')).rejects.toThrow('vault.short');
    expect(await store.read()).toBeUndefined();
    await vault.create(master);
    const refreshing = vault.refresh();
    vault.lock();
    await refreshing;
    expect(vault.snapshot().phase).toBe('locked');
  });

  it('does not offer a vault for unsaved profiles or stale tabs after an endpoint edit', () => {
    expect(vaultScopeFor(profile, [profile], [])).toBe('browser');
    expect(vaultScopeFor(profile, [], [profile])).toBe('desktop');
    expect(vaultScopeFor(profile, [], [])).toBeUndefined();
    expect(vaultScopeFor(profile, [{ ...profile, host: 'other.example' }], [])).toBeUndefined();
    expect(vaultScopeFor(profile, [], [{ ...profile, username: 'another' }])).toBeUndefined();
  });

  it('stores one encrypted document, rotates IVs and keeps credentials out of snapshots and exports', async () => {
    const before = exportWebProfiles([profile], ['Work']);
    const { store, vault } = await setup();
    const first = JSON.parse(await readRecord(store));
    await vault.save(item, { password });
    const stored = await readRecord(store);
    const second = JSON.parse(stored);
    expect(Object.keys(second).sort()).toEqual([
      'ciphertext',
      'iterations',
      'iv',
      'salt',
      'version',
    ]);
    expect(second.iterations).toBe(600000);
    expect(first.iv).not.toEqual(second.iv);
    expect(first.salt).toEqual(second.salt);
    for (const value of [master, password, item.name, profile.host, profile.username])
      expect(stored).not.toContain(value);
    expect(JSON.stringify(vault.snapshot())).not.toContain(password);
    expect(exportWebProfiles([profile], ['Work'])).toEqual(before);
    vault.lock();
    expect(vault.snapshot()).toMatchObject({ phase: 'locked', items: [] });
    await expect(vault.credentials(item.id)).rejects.toThrow('vault.changed');
    await expect(vault.unlock('wrong master')).rejects.toThrow('vault.invalid');
    expect(vault.snapshot()).toMatchObject({ phase: 'locked', items: [] });
    expect(await store.read()).toEqual(stored);
    const reopened = new PasswordVault(store);
    await reopened.refresh();
    await reopened.unlock(master);
    expect(await reopened.credentials(item.id)).toEqual({ password });
    await reopened.forget(item.id);
    await expect(reopened.credentials(item.id)).rejects.toThrow();
    await reopened.reset();
    expect(await store.read()).toBeUndefined();
    expect(reopened.snapshot().phase).toBe('empty');
  });

  it('preserves the envelope and isolates corporate credentials by scope and entry type', async () => {
    const { store, vault } = await setup();
    await vault.save(item, { password });
    const corporate = corporateVaultItem(
      profile.id,
      { mode: 'username-password', scope: 'original' },
      profile.name,
    );
    const changed = corporateVaultItem(
      profile.id,
      { mode: 'username-password', scope: 'changed' },
      profile.name,
    );
    const credentials = { username: 'corporate-reader', password: 'corporate-only-secret' };
    await vault.saveCorporate(corporate, credentials);
    const encrypted = await readRecord(store);
    expect(JSON.parse(encrypted).version).toBe(1);
    expect(encrypted).not.toContain(credentials.username);
    expect(encrypted).not.toContain(credentials.password);
    expect(JSON.stringify(vault.snapshot())).not.toContain(credentials.username);

    const reopened = new PasswordVault(store);
    await reopened.refresh();
    await reopened.unlock(master);
    expect(await reopened.credentials(item.id)).toEqual({ password });
    expect(await reopened.corporateCredentials(corporate.id)).toEqual(credentials);
    await expect(reopened.credentials(corporate.id)).rejects.toThrow('vault.changed');
    await expect(reopened.corporateCredentials(item.id)).rejects.toThrow('vault.changed');
    await expect(reopened.corporateCredentials(changed.id)).rejects.toThrow('vault.changed');
    await reopened.forget(corporate.id);
    await expect(reopened.corporateCredentials(corporate.id)).rejects.toThrow('vault.changed');
    expect(await reopened.credentials(item.id)).toEqual({ password });
  });

  it('serializes parallel changes and never overwrites concurrent changes from another tab', async () => {
    const { store, vault } = await setup();
    const other = new PasswordVault(store);
    await other.refresh();
    await other.unlock(master);
    const keys = {
      accessKeyId: 'identifier',
      secretAccessKey: 's3-secret',
      sessionToken: 'temporary-token',
    };
    await Promise.all([vault.save(item, { password }), vault.save({ ...item, id: 's3' }, keys)]);
    expect(vault.snapshot().items).toHaveLength(2);
    const stored = await store.read();
    expect(stored).not.toContain(keys.secretAccessKey);
    expect(stored).not.toContain(keys.sessionToken);
    await expect(other.save(item, { password: 'lost update' })).rejects.toThrow('vault.changed');
    expect(other.snapshot().phase).toBe('locked');
    expect(await store.read()).toEqual(stored);
    await other.unlock(master);
    expect(await other.credentials(item.id)).toEqual({ password });
    expect(await other.credentials('s3')).toEqual(keys);
    await other.reset();
    await expect(vault.credentials(item.id)).rejects.toThrow();
    expect(vault.snapshot().phase).toBe('empty');
  });

  it('rejects a modified envelope without clearing or replacing it', async () => {
    const { store, vault } = await setup();
    const original = await readRecord(store);
    const envelope = JSON.parse(original);
    const ciphertext =
      (envelope.ciphertext.startsWith('a') ? 'b' : 'a') + envelope.ciphertext.slice(1);
    const tampered = JSON.stringify({ ...envelope, ciphertext });
    await store.replace(original, tampered);
    await vault.refresh();
    await expect(vault.unlock(master)).rejects.toThrow('vault.invalid');
    expect(await store.read()).toBe(tampered);
    const unsupported = JSON.stringify({ ...envelope, version: 2 });
    await store.replace(tampered, unsupported);
    await vault.refresh();
    await expect(vault.unlock(master)).rejects.toThrow('vault.invalid');
    expect(await store.read()).toBe(unsupported);
  });

  it('binds secrets to the protocol, endpoint, account, profile and current SSH key', () => {
    for (const change of [
      { host: 'other.test' },
      { username: 'other' },
      { port: 2222 },
      { kind: 'scp' as const },
      { id: 'copy' },
    ])
      expect(vaultItem('browser', { ...profile, ...change }, 'SHA256:server').id).not.toEqual(
        item.id,
      );
    expect(vaultItem('browser', profile, 'SHA256:different').id).not.toEqual(item.id);
    const snapshot = vaultItem('desktop', profile, 'SHA256:server');
    expect(snapshot.id).not.toEqual(item.id);
    expect(vaultItem('desktop', { ...profile, id: 'fresh' }, 'SHA256:server')).toEqual(snapshot);
    const dav = { ...profile, kind: 'webdav' as const, url: 'https://example.test/dav/' };
    expect(vaultItem('browser', dav).id).not.toEqual(
      vaultItem('browser', { ...dav, url: 'https://example.test/private/' }).id,
    );
    const s3 = {
      ...profile,
      kind: 's3' as const,
      region: 'us-east-1',
      endpoint: '',
      bucket: 'reports',
      initialPrefix: '',
      forcePathStyle: false,
      accessKeyId: 'reader',
    };
    for (const change of [
      { bucket: 'private' },
      { endpoint: 'https://objects.example.test' },
      { accessKeyId: 'other' },
    ])
      expect(vaultItem('browser', s3).id).not.toEqual(
        vaultItem('browser', { ...s3, ...change }).id,
      );
  });
});
