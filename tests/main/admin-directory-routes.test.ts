// @vitest-environment node
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminRole } from '../../src/admin-api/authorization';
import {
  IdentityDirectoryQueryTooBroad,
  type IdentityDirectory,
} from '../../src/admin-api/identity-directory';
import { createAdminHandler, type AdminRepository } from '../../src/admin-api/router';
import type {
  DirectoryGroup,
  DirectoryQuery,
  DirectoryUser,
} from '../../src/shared/admin-directory';

const prefix = '/api/v1/admin/directory';
const issuer = 'https://keycloak.example.test/realms/openscp';
const externalId = 'f:storage:user-id';
const refreshedAt = '2026-12-10T12:00:00.000Z';
const user = {
  issuer,
  externalId,
  username: 'operator',
  firstName: null,
  lastName: null,
  email: null,
  enabled: false,
} satisfies DirectoryUser;
const group = {
  issuer,
  externalId: 'group-id',
  name: 'Reports',
  path: '/Division/Reports',
  parentId: 'parent-id',
} satisfies DirectoryGroup;

const page = <Item>(items: Item[], { offset, limit }: DirectoryQuery) => ({
  items,
  offset,
  limit,
  hasMore: false,
  refreshedAt,
});
const detail = <Item>(item: Item) => ({ item, refreshedAt });
const mockDirectory = () =>
  ({
    listUsers: vi.fn(async (query: DirectoryQuery) => page([user], query)),
    listGroups: vi.fn(async (query: DirectoryQuery) => page([group], query)),
    user: vi.fn(async (requestedId: string) => (requestedId === externalId ? detail(user) : null)),
    group: vi.fn(async (requestedId: string) =>
      requestedId === group.externalId ? detail(group) : null,
    ),
    userGroups: vi.fn(async (requestedId: string, query: DirectoryQuery) =>
      requestedId === externalId ? page([group], query) : null,
    ),
    groupMembers: vi.fn(async (requestedId: string, query: DirectoryQuery) =>
      requestedId === group.externalId ? page([user], query) : null,
    ),
    groupChildren: vi.fn(async (requestedId: string, query: DirectoryQuery) =>
      requestedId === group.externalId ? page([], query) : null,
    ),
    resolveSubject: vi.fn(async (requestedIssuer: string, subject: string) =>
      requestedIssuer === issuer && subject === externalId ? detail(user) : null,
    ),
  }) satisfies IdentityDirectory;

const shutdown: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(shutdown.splice(0).map((close) => close()));
});

const fixture = async ({ configured = true, role = 'access-admin' as AdminRole } = {}) => {
  const repository = {
    ready: vi.fn(async () => true),
    catalog: vi.fn(async () => ({ folders: [], connections: [] })),
    assignments: vi.fn(async () => ({ items: [] })),
    configuration: vi.fn(async () => ({ revision: 1 })),
  } satisfies AdminRepository;
  const directory = mockDirectory();
  const server = createServer(
    createAdminHandler({
      authenticate: async (authorization) =>
        authorization === 'Bearer fixture-admin'
          ? { issuer, subject: externalId, roles: [role] }
          : undefined,
      repository,
      ...(configured ? { directory } : {}),
    }),
  );
  server.listen(0, '127.0.0.1');
  shutdown.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, authorized = true, method = 'GET') =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(authorized ? { headers: { Authorization: 'Bearer fixture-admin' } } : {}),
    });
  return { call, directory, repository };
};

describe('Admin directory API', () => {
  it('protects every route with access-admin and only allows GET', async () => {
    const { call, directory } = await fixture({ role: 'catalog-admin' });
    for (const path of ['/users', '/groups/group-id/members', '/subject']) {
      const anonymous = await call(prefix + path, false);
      expect(anonymous.status).toBe(401);
      await anonymous.arrayBuffer();
      const forbidden = await call(prefix + path);
      expect(forbidden.status).toBe(403);
      await forbidden.arrayBuffer();
    }
    const write = await call(prefix + '/users', true, 'PUT');
    expect(write.status).toBe(405);
    expect(write.headers.get('Allow')).toBe('GET');
    await write.arrayBuffer();
    expect(directory.listUsers).not.toHaveBeenCalled();
  });

  it('validates pagination, details and membership paths with opaque external IDs', async () => {
    const { call, directory } = await fixture();
    const users = await call(prefix + '/users?search=%20staff%20&offset=2&limit=4');
    expect(users.status).toBe(200);
    expect(await users.json()).toEqual(page([user], { offset: 2, limit: 4 }));
    expect(directory.listUsers).toHaveBeenCalledWith({ search: 'staff', offset: 2, limit: 4 });
    const record = prefix + '/users/' + encodeURIComponent(externalId);
    expect(await (await call(record)).json()).toEqual(detail(user));
    expect(await (await call(record + '/groups')).json()).toEqual(
      page([group], { offset: 0, limit: 25 }),
    );
    expect(directory.user).toHaveBeenCalledWith(externalId);
    expect(directory.userGroups).toHaveBeenCalledWith(externalId, { offset: 0, limit: 25 });
    const folder = prefix + '/groups/' + group.externalId;
    expect(await (await call(folder)).json()).toEqual(detail(group));
    expect(await (await call(folder + '/members')).json()).toEqual(
      page([user], { offset: 0, limit: 25 }),
    );
    expect(await (await call(folder + '/children')).json()).toEqual(
      page([], { offset: 0, limit: 25 }),
    );
  });

  it('rejects attempts to supply a subject override and malformed query parameters', async () => {
    const { call, directory } = await fixture();
    for (const path of [
      '/subject?sub=another-user',
      '/users?offset=1&offset=2',
      '/groups?limit=101',
      '/users?offset=2147483547',
      '/users?limit=2e1',
      '/groups?target=https%3A%2F%2Fother.test',
      '/users/record%2Fchild',
      '/users/record%252Fchild',
      '/groups/record?offset=0',
      '/groups/record/members?search=not-supported',
    ]) {
      const invalid = await call(prefix + path);
      expect(invalid.status, path).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'invalid_request' });
    }
    expect(directory.listUsers).not.toHaveBeenCalled();
    const subject = await call(prefix + '/subject');
    expect(subject.status).toBe(200);
    expect(await subject.json()).toEqual(detail(user));
    expect(directory.resolveSubject).toHaveBeenCalledExactlyOnceWith(issuer, externalId);
  });

  it('separates a missing record, an empty page, and an unavailable directory', async () => {
    const { call, directory } = await fixture();
    const missing = await call(prefix + '/groups/unknown');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    directory.listUsers.mockResolvedValueOnce(page([], { offset: 0, limit: 25 }));
    const empty = await call(prefix + '/users');
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual(page([], { offset: 0, limit: 25 }));
    directory.listUsers.mockRejectedValueOnce(new Error('service credential: internal'));
    const unavailable = await call(prefix + '/users');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'directory_unavailable' });
  });

  it('returns a safe error when group search is too broad', async () => {
    const { call, directory } = await fixture();
    directory.listGroups.mockRejectedValueOnce(new IdentityDirectoryQueryTooBroad());
    const response = await call(prefix + '/groups?search=staff');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'directory_query_too_broad' });
  });

  it('keeps existing Admin reads available when the directory is not configured', async () => {
    const { call, repository } = await fixture({ configured: false });
    const unavailable = await call(prefix + '/users');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'directory_not_configured' });
    const existing = await call('/api/v1/admin/assignments');
    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({ items: [] });
    expect(repository.assignments).toHaveBeenCalledOnce();
  });

  it('describes read-only directory operations for Swagger bearer authorization', async () => {
    const { call } = await fixture();
    const response = await call('/openapi.json', false);
    const spec = (await response.json()) as {
      paths: Record<string, { get?: { security?: object[] }; post?: object }>;
    };
    for (const path of [
      '/users',
      '/groups',
      '/users/{externalId}',
      '/groups/{externalId}',
      '/users/{externalId}/groups',
      '/groups/{externalId}/members',
      '/groups/{externalId}/children',
      '/subject',
    ]) {
      expect(spec.paths[prefix + path]).toEqual({
        get: expect.objectContaining({ security: [{ adminBearer: [] }] }),
      });
    }
  });
});
