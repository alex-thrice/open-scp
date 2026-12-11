// @vitest-environment node
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandler, type AdminRepository } from '../../src/admin-api/router';
import type { AdminRole } from '../../src/admin-api/authorization';
import {
  CatalogError,
  type CatalogConnection,
  type CatalogConnectionInput,
  type CatalogCredential,
  type CatalogManager,
} from '../../src/shared/admin-catalog';

const prefix = '/api/v1/admin/catalog';
const folderId = '8e3f7689-3fe0-4b79-9c58-c9d85d3865ab';
const connectionId = 'ff7572df-c521-4cb0-85cb-0959b8beb81c';
const credentialId = '787f103e-af2a-4643-955a-3c475517aca3';
const folder = { id: folderId, name: 'Reports', parentId: null };
const credential = {
  id: credentialId,
  kind: 'password',
  name: 'Fixture credential',
  version: 1,
} satisfies CatalogCredential;
const secret = { kind: 'password', username: 'operator', password: 'internal-credential' } as const;
const connection = {
  id: connectionId,
  name: 'Archive',
  folderId: null,
  credentialId,
  target: {
    protocol: 'sftp',
    host: 'archive.example.test',
    port: 22,
    fingerprint: 'SHA256:' + 'A'.repeat(43),
  },
  enabled: true,
} satisfies CatalogConnection;
const connectionInput: CatalogConnectionInput = {
  name: connection.name,
  folderId: connection.folderId,
  credentialId: connection.credentialId,
  target: connection.target,
  enabled: connection.enabled,
};

const catalog = () => ({
  createFolder: vi.fn<CatalogManager['createFolder']>(async () => folder),
  updateFolder: vi.fn<CatalogManager['updateFolder']>(async () => folder),
  deleteFolder: vi.fn<CatalogManager['deleteFolder']>(async () => undefined),
  createConnection: vi.fn<CatalogManager['createConnection']>(async () => ({
    ...connection,
    secret,
  })),
  getConnection: vi.fn<CatalogManager['getConnection']>(async () => ({ ...connection, secret })),
  updateConnection: vi.fn<CatalogManager['updateConnection']>(async (...[, input]) => ({
    ...connection,
    folderId: input.folderId ?? null,
  })),
  deleteConnection: vi.fn<CatalogManager['deleteConnection']>(async () => undefined),
  copyConnection: vi.fn<CatalogManager['copyConnection']>(async () => connection),
  listCredentials: vi.fn<CatalogManager['listCredentials']>(async () => [
    { ...credential, secret, sealed: 'private-envelope' },
  ]),
  createCredential: vi.fn<CatalogManager['createCredential']>(async () => ({
    ...credential,
    secret,
  })),
  updateCredential: vi.fn<CatalogManager['updateCredential']>(async () => ({
    ...credential,
    secret,
    version: 2,
  })),
  deleteCredential: vi.fn<CatalogManager['deleteCredential']>(async () => undefined),
  checkConnection: vi.fn<CatalogManager['checkConnection']>(async () => ({
    ok: false,
    code: 'ssh_fingerprint_mismatch',
  })),
});

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(close.splice(0).map((dispose) => dispose()));
});

const rolesByHeader = new Map<string, AdminRole[]>([
  ['Bearer catalog-admin', ['catalog-admin']],
  ['Bearer checker', ['catalog-checker']],
  ['Bearer admin-checker', ['catalog-admin', 'catalog-checker']],
  ['Bearer audit', ['audit-reader']],
]);

const fixture = async ({ configured = true } = {}) => {
  const repository = {
    ready: vi.fn(async () => true),
    catalog: vi.fn<AdminRepository['catalog']>(async () => ({
      folders: [folder],
      connections: [
        {
          id: connection.id,
          folderId: null,
          protocol: 'sftp',
          name: connection.name,
          enabled: true,
        },
      ],
    })),
    assignments: vi.fn(async () => ({ items: [] })),
    configuration: vi.fn(async () => ({ revision: 1 })),
  } satisfies AdminRepository;
  const manager = catalog();
  const server = createServer(
    createAdminHandler({
      authenticate: async (authorization) => {
        const roles = authorization && rolesByHeader.get(authorization);
        return roles
          ? { issuer: 'https://keycloak.example.test/realms/openscp', subject: 'admin', roles }
          : undefined;
      },
      repository,
      ...(configured ? { catalogManager: manager } : {}),
    }),
  );
  server.listen(0, '127.0.0.1');
  close.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, method = 'GET', body?: unknown, token = 'Bearer catalog-admin') =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: token } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { call, manager };
};

describe('Corporate catalog API', () => {
  it('creates flat folders and supports root profiles and moves to and from folders', async () => {
    const { call, manager } = await fixture();
    const folders = await call(prefix + '/folders', 'POST', { name: folder.name });
    expect(folders.status).toBe(201);
    expect(await folders.json()).toEqual(folder);
    const nested = await call(prefix + '/folders', 'POST', {
      name: folder.name,
      parentId: folder.id,
    });
    expect(nested.status).toBe(400);
    expect(await nested.json()).toEqual({ error: 'invalid_request' });

    const list = await call(prefix);
    expect(list.status).toBe(200);
    expect((await list.json()).connections[0].folderId).toBeNull();

    const added = await call(prefix + '/connections', 'POST', connectionInput);
    expect(added.status).toBe(201);
    expect(await added.json()).toEqual(connection);
    const idPath = prefix + '/connections/' + connection.id;
    const move = await call(idPath, 'PATCH', { folderId: folder.id });
    expect(move.status).toBe(200);
    expect((await move.json()).folderId).toBe(folder.id);
    const toRoot = await call(idPath, 'PATCH', { folderId: null });
    expect(toRoot.status).toBe(200);
    expect((await toRoot.json()).folderId).toBeNull();
    expect(manager.updateConnection).toHaveBeenLastCalledWith(connection.id, { folderId: null });
  });

  it('returns only credential metadata after list, create or replace and copies by reference', async () => {
    const { call, manager } = await fixture();
    const listed = await call(prefix + '/credentials');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ items: [credential] });

    const created = await call(prefix + '/credentials', 'POST', { name: credential.name, secret });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(credential);
    expect(manager.createCredential).toHaveBeenCalledWith({ name: credential.name, secret });

    const patched = await call(prefix + '/credentials/' + credential.id, 'PATCH', { secret });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual({ ...credential, version: 2 });
    const copied = await call(prefix + '/connections/' + connection.id + '/copy', 'POST', {
      name: 'Copy',
      folderId: null,
      credentialId: credential.id,
    });
    expect(copied.status).toBe(201);
    expect(await copied.json()).toEqual(connection);
    expect(manager.copyConnection).toHaveBeenCalledWith(connection.id, {
      name: 'Copy',
      folderId: null,
      credentialId: credential.id,
    });

    const deleted = await call(prefix + '/credentials/' + credential.id, 'DELETE');
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe('');
    expect(manager.deleteCredential).toHaveBeenCalledWith(credential.id);
  });

  it('requires both catalog roles and forwards only the authenticated Bearer for check', async () => {
    const { call, manager } = await fixture();
    const path = prefix + '/connections/' + connection.id + '/check';
    for (const token of ['Bearer catalog-admin', 'Bearer checker', 'Bearer audit']) {
      const response = await call(path, 'POST', undefined, token);
      expect(response.status).toBe(403);
      await response.arrayBuffer();
    }
    const anonymous = await call(path, 'POST', undefined, '');
    expect(anonymous.status).toBe(401);
    await anonymous.arrayBuffer();
    expect(manager.checkConnection).not.toHaveBeenCalled();
    const unsupported = await call(path, 'GET', undefined, 'Bearer admin-checker');
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get('Allow')).toBe('POST');
    await unsupported.arrayBuffer();
    const checked = await call(path, 'POST', undefined, 'Bearer admin-checker');
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual({ ok: false, code: 'ssh_fingerprint_mismatch' });
    expect(manager.checkConnection).toHaveBeenCalledExactlyOnceWith(
      connection.id,
      'Bearer admin-checker',
    );
  });

  it('rejects unsafe target fields and oversized requests without echoing secrets', async () => {
    const { call, manager } = await fixture();
    for (const target of [
      { ...connection.target, protocol: 'ftp' },
      { ...connection.target, fingerprint: undefined },
      { ...connection.target, host: '[::1]:443' },
      { ...connection.target, initialDirectory: '/outside/../secret' },
      { protocol: 'webdav', url: 'http://dav.example.test/files' },
      { protocol: 'webdav', url: 'https://inline:secret@dav.example.test/files' },
      { protocol: 'webdav', url: 'https://dav.example.test/files?auth=secret' },
      {
        protocol: 's3',
        region: 'us-west-1',
        bucket: 'reports',
        endpoint: 'http://s3.example.test',
      },
    ]) {
      const response = await call(prefix + '/connections', 'POST', { ...connectionInput, target });
      expect(response.status, JSON.stringify(target)).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(manager.createConnection).not.toHaveBeenCalled();
    const oversized = await call(prefix + '/credentials', 'POST', {
      name: credential.name,
      secret: { ...secret, password: 'p'.repeat(65536) },
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: 'payload_too_large' });
    expect(manager.createCredential).not.toHaveBeenCalled();
  });

  it('returns safe conflict and availability errors and preserves legacy list reads', async () => {
    const { call, manager } = await fixture();
    manager.updateConnection.mockRejectedValueOnce(
      new CatalogError(409, 'fingerprint_confirmation_required'),
    );
    const conflict = await call(prefix + '/connections/' + connection.id, 'PATCH', {
      target: { ...connection.target, fingerprint: 'SHA256:' + 'B'.repeat(42) + 'A' },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'fingerprint_confirmation_required' });

    manager.createCredential.mockRejectedValueOnce(new Error('secret: internal-credential'));
    const failure = await call(prefix + '/credentials', 'POST', { name: credential.name, secret });
    expect(failure.status).toBe(503);
    expect(await failure.json()).toEqual({ error: 'catalog_unavailable' });

    const legacy = await fixture({ configured: false });
    expect((await legacy.call(prefix)).status).toBe(200);
    const unavailable = await legacy.call(prefix + '/credentials');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'catalog_unavailable' });
  });
});
