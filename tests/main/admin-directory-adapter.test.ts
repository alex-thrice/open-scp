// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createKeycloakIdentityDirectory,
  IdentityDirectoryQueryTooBroad,
  IdentityDirectoryUnavailable,
} from '../../src/admin-api/identity-directory';
import { directoryGroupSchema, directoryPageSchema } from '../../src/shared/admin-directory';

const host = 'https://identity.example.test';
const issuer = host + '/keycloak/realms/openscp';
const base = '/keycloak/admin/realms/openscp';
const tokenPath = '/keycloak/realms/openscp/protocol/openid-connect/token';
const options = { issuer, clientId: 'openscp-directory', clientSecret: 'test-secret' };
const pagination = { offset: 0, limit: 2 };
const serviceToken = (access_token = 'directory-token', expires_in = 10) =>
  Response.json({ access_token, token_type: 'Bearer', expires_in });

const user = (id: string, username: string, enabled = true) => ({ id, username, enabled });

type Receive = (url: URL, init: RequestInit) => Response | Promise<Response>;
const fixture = (receive: Receive) => {
  const calls: { url: URL; init: RequestInit }[] = [];
  const directory = createKeycloakIdentityDirectory(options, async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe(host);
    expect(init).toMatchObject({ redirect: 'error', cache: 'no-store', signal: expect.anything() });
    calls.push({ url, init });
    return receive(url, init);
  });
  return { directory, calls };
};
const adminHeaders = (init: RequestInit) => new Headers(init.headers);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Keycloak identity directory', () => {
  it('uses a dedicated server credential and returns paginated public user fields', async () => {
    const { directory, calls } = fixture((url, init) => {
      if (url.pathname === tokenPath) {
        expect(init.method).toBe('POST');
        expect(url.search).toBe('');
        expect(init.body).toBeInstanceOf(URLSearchParams);
        expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
          grant_type: 'client_credentials',
          client_id: options.clientId,
          client_secret: options.clientSecret,
        });
        return serviceToken();
      }
      expect(url.pathname).toBe(base + '/users');
      expect(init.method).toBe('GET');
      expect(adminHeaders(init).get('authorization')).toBe('Bearer directory-token');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        first: '10',
        max: '3',
        briefRepresentation: 'true',
        search: 'Ирина + Жукова',
      });
      return Response.json([
        {
          ...user('user-1', 'irina'),
          firstName: 'Ирина',
          lastName: 'Жукова',
          email: 'irina@example.test',
          attributes: { secret: ['hidden'] },
        },
        user('user-2', 'ivan', false),
        user('user-3', 'petr'),
      ]);
    });

    const page = await directory.listUsers({ limit: 2, offset: 10, search: ' Ирина + Жукова ' });
    expect(page).toEqual({
      items: [
        {
          issuer,
          externalId: 'user-1',
          username: 'irina',
          firstName: 'Ирина',
          lastName: 'Жукова',
          email: 'irina@example.test',
          enabled: true,
        },
        {
          issuer,
          externalId: 'user-2',
          username: 'ivan',
          firstName: null,
          lastName: null,
          email: null,
          enabled: false,
        },
      ],
      offset: 10,
      limit: 2,
      hasMore: true,
      refreshedAt: expect.any(String),
    });
    expect(calls.map(({ url }) => url.pathname)).toEqual([tokenPath, base + '/users']);
  });

  it('keeps stable group IDs through search, pagination, rename and recreation', async () => {
    let rows = [
      { id: 'group-one', parentId: 'parent-a', name: 'reviewers', path: '/first/reviewers' },
      { id: 'group-two', parentId: 'parent-b', name: 'reviewers', path: '/second/reviewers' },
    ];
    let groupRequests = 0;
    const { directory } = fixture((url) => {
      if (url.pathname === tokenPath) return serviceToken();
      if (url.pathname === base + '/groups') {
        expect(url.searchParams.get('populateHierarchy')).toBe('false');
        expect(url.searchParams.get('subGroupsCount')).toBe('false');
        expect(url.searchParams.get('search')).toBe('reviewers');
        expect(url.searchParams.get('first')).toBe('0');
        expect(url.searchParams.get('max')).toBe('10001');
        return Response.json(++groupRequests % 2 ? [...rows].reverse() : rows);
      }
      const matching = rows.find((row) => url.pathname === base + '/groups/' + row.id);
      return matching ? Response.json(matching) : new Response(null, { status: 404 });
    });

    const first = await directory.listGroups({ offset: 0, limit: 1, search: 'reviewers' });
    const second = await directory.listGroups({ offset: 1, limit: 1, search: 'reviewers' });
    expect(first.hasMore).toBe(true);
    expect(second.hasMore).toBe(false);
    expect(first.items[0]?.externalId).toBe('group-one');
    expect(second.items[0]?.externalId).toBe('group-two');
    expect(directoryPageSchema(directoryGroupSchema).safeParse(second).success).toBe(true);

    rows = [{ id: 'group-one', name: 'renamed', parentId: 'parent-a', path: '/first/renamed' }];
    await expect(directory.group('group-one')).resolves.toMatchObject({
      item: { issuer, externalId: 'group-one', name: 'renamed' },
    });
    rows = [{ id: 'new-id', name: 'reviewers', parentId: 'parent-a', path: '/first/reviewers' }];
    await expect(directory.group('group-one')).resolves.toBeNull();
    await expect(directory.group('new-id')).resolves.toMatchObject({
      item: { issuer, externalId: 'new-id', name: 'reviewers' },
    });
  });

  it('breaks equal group paths by external ID and leaves unfiltered root pagination native', async () => {
    const complete = [
      { id: 'group-two', name: 'reviewers' },
      { id: 'group-one', name: 'reviewers' },
    ];
    const { directory } = fixture((url) => {
      if (url.pathname === tokenPath) return serviceToken();
      if (url.pathname === base + '/groups') {
        expect(url.searchParams.get('first')).toBe('5');
        expect(url.searchParams.get('max')).toBe('2');
        return Response.json(complete);
      }
      expect(url.pathname).toBe(base + '/users/person/groups');
      expect(url.searchParams.get('first')).toBe('0');
      expect(url.searchParams.get('max')).toBe('10001');
      return Response.json(complete);
    });

    await expect(directory.listGroups({ offset: 5, limit: 1 })).resolves.toMatchObject({
      items: [{ externalId: 'group-two' }],
      hasMore: true,
    });
    await expect(directory.userGroups('person', { offset: 0, limit: 1 })).resolves.toMatchObject({
      items: [{ externalId: 'group-one' }],
      hasMore: true,
    });
    await expect(directory.userGroups('person', { offset: 1, limit: 1 })).resolves.toMatchObject({
      items: [{ externalId: 'group-two' }],
      hasMore: false,
    });
  });

  it('rejects a group result beyond the safe sorting limit without a partial page', async () => {
    const large = Array.from({ length: 10_001 }, (_, index) => ({
      id: 'group-' + index,
      name: 'reviewers',
    }));
    const { directory } = fixture((url) =>
      url.pathname === tokenPath ? serviceToken() : Response.json(large),
    );

    await expect(
      directory.listGroups({ ...pagination, search: 'reviewers' }),
    ).rejects.toBeInstanceOf(IdentityDirectoryQueryTooBroad);
    await expect(directory.userGroups('person', pagination)).rejects.toBeInstanceOf(
      IdentityDirectoryQueryTooBroad,
    );
  });

  it('uses live paginated membership in both directions and reads subgroup children', async () => {
    let groups = [{ id: 'operators', name: 'Operators', path: '/Operators' }];
    const { directory, calls } = fixture((url) => {
      if (url.pathname === tokenPath) return serviceToken();
      if (url.pathname === base + '/users/f%3Aldap%3Airina/groups') return Response.json(groups);
      if (url.pathname === base + '/groups/operators/members') {
        return Response.json([user('f:ldap:irina', 'irina')]);
      }
      if (url.pathname === base + '/groups/operators/children') {
        expect(url.searchParams.get('subGroupsCount')).toBe('false');
        return Response.json([
          { id: 'child', name: 'Child', path: '/Operators/Child', parentId: 'operators' },
        ]);
      }
      return new Response(null, { status: 404 });
    });

    await expect(directory.userGroups('f:ldap:irina', pagination)).resolves.toMatchObject({
      items: [{ issuer, externalId: 'operators', name: 'Operators', parentId: null }],
    });
    await expect(directory.groupMembers('operators', pagination)).resolves.toMatchObject({
      items: [{ issuer, externalId: 'f:ldap:irina', username: 'irina' }],
    });
    await expect(directory.groupChildren('operators', pagination)).resolves.toMatchObject({
      items: [{ issuer, externalId: 'child', parentId: 'operators' }],
    });
    groups = [];
    await expect(directory.userGroups('f:ldap:irina', pagination)).resolves.toMatchObject({
      items: [],
      hasMore: false,
    });
    await expect(directory.userGroups('deleted', pagination)).resolves.toBeNull();
    await expect(directory.groupMembers('deleted', pagination)).resolves.toBeNull();
    await expect(directory.groupChildren('deleted', pagination)).resolves.toBeNull();
    expect(calls.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
  });

  it('resolves the verified issuer and subject without looking up usernames', async () => {
    let representation = user('same-id', 'renamed');
    const { directory, calls } = fixture((url) => {
      if (url.pathname === tokenPath) return serviceToken();
      expect(url.pathname).toBe(base + '/users/same-id');
      expect(url.search).toBe('');
      return Response.json(representation);
    });

    await expect(
      directory.resolveSubject('https://other.example.test/realms/openscp', 'same-id'),
    ).resolves.toBeNull();
    await expect(directory.resolveSubject(issuer, '/invalid-id')).resolves.toBeNull();
    expect(calls).toHaveLength(0);
    await expect(directory.resolveSubject(issuer, 'same-id')).resolves.toMatchObject({
      item: { issuer, externalId: 'same-id', username: 'renamed' },
    });
    representation = user('other-id', 'renamed');
    await expect(directory.resolveSubject(issuer, 'same-id')).rejects.toBeInstanceOf(
      IdentityDirectoryUnavailable,
    );
  });

  it('shares in-flight service credentials and proactively expires their cache', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    let exchanges = 0;
    const { directory } = fixture((url, init) => {
      if (url.pathname === tokenPath) return serviceToken('token-' + ++exchanges, 10);
      expect(adminHeaders(init).get('authorization')).toBe('Bearer token-' + exchanges);
      return Response.json([]);
    });

    await Promise.all([directory.listUsers(pagination), directory.listGroups(pagination)]);
    expect(exchanges).toBe(1);
    clock.mockReturnValue(7000);
    await directory.listUsers(pagination);
    expect(exchanges).toBe(2);
  });

  it('replaces rejected credentials once and does not retry missing permissions', async () => {
    let exchanges = 0;
    const { directory, calls } = fixture((url, init) => {
      if (url.pathname === tokenPath) return serviceToken('token-' + ++exchanges);
      if (url.pathname === base + '/groups') return new Response(null, { status: 403 });
      return adminHeaders(init).get('authorization') === 'Bearer token-1'
        ? new Response(null, { status: 401 })
        : Response.json([]);
    });

    await expect(directory.listUsers(pagination)).resolves.toMatchObject({ items: [] });
    expect(exchanges).toBe(2);
    expect(calls.filter(({ init }) => init.method === 'GET')).toHaveLength(2);
    await expect(directory.listGroups(pagination)).rejects.toBeInstanceOf(
      IdentityDirectoryUnavailable,
    );
    expect(exchanges).toBe(2);
    expect(calls.filter(({ init }) => init.method === 'GET')).toHaveLength(3);
  });

  it('returns a sanitized error on malformed data or lost connectivity without stale records', async () => {
    let reply: Receive = () => Response.json([user('id', 'visible-before')]);
    const { directory } = fixture((url, init) =>
      url.pathname === tokenPath ? serviceToken() : reply(url, init),
    );
    await expect(directory.listUsers(pagination)).resolves.toMatchObject({
      items: [{ username: 'visible-before' }],
    });

    for (const response of [
      () => new Response('upstream-private-detail', { status: 502 }),
      () => new Response('', { status: 404 }),
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: 'https://untrusted.example.test' },
        }),
      () => Response.json([{ id: 'missing-fields' }]),
      () => {
        throw new Error('upstream-private-detail');
      },
    ]) {
      reply = response;
      await expect(directory.listUsers(pagination)).rejects.toThrow(
        'Identity directory is unavailable',
      );
    }
  });

  it('rejects invalid endpoints and opaque IDs before issuing a request', async () => {
    for (const invalid of [
      'http://identity.example.test/realms/openscp',
      'https://identity.example.test/realms/openscp?query',
      'https://identity.example.test/realms/%2Felsewhere',
      'https://user@identity.example.test/realms/openscp',
      'https://identity.example.test/not-a-realm',
      'https://identity.example.test//another.example.test/realms/openscp',
    ]) {
      expect(() => createKeycloakIdentityDirectory({ ...options, issuer: invalid })).toThrow(
        'Invalid Keycloak directory configuration',
      );
    }
    const { directory, calls } = fixture(() => {
      throw new Error('unexpected network request');
    });
    await expect(directory.user('nested/path')).rejects.toThrow();
    await expect(directory.group('..')).rejects.toThrow();
    await expect(directory.listUsers({ offset: -1, limit: 2 })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
