// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminRole } from '../../src/admin-api/authorization';
import type { CatalogAccess } from '../../src/admin-api/catalog-access';
import { createCatalogVault } from '../../src/admin-api/catalog-vault';
import { createAdminHandler } from '../../src/admin-api/router';
import type { CatalogAssignmentInput, CatalogPermission } from '../../src/shared/admin-access';
import type {
  CatalogInteractiveCredentials,
  CatalogManager,
  CatalogTarget,
} from '../../src/shared/admin-catalog';

const issuer = 'https://identity.example.test/realms/openscp';
const folderId = '93b1e2d5-7e43-49e3-bb41-4f3f7732bfa4';
const connectionId = 'bef8f2f7-fef6-48af-95e3-ad642b87182d';
const credentialId = '78013742-67bf-48d0-aa44-e396e0eb1403';
const assignmentId = '1c2a9830-8800-4476-abb0-5d4fb8b4efc6';
const serviceToken = randomBytes(32).toString('base64url');
const credential = {
  kind: 'password',
  username: 'operator',
  password: 'synthetic-server-secret',
} as const;
const target = {
  protocol: 'sftp',
  host: 'archive.example.test',
  port: 22,
  fingerprint: 'SHA256:' + 'A'.repeat(43),
} as const;
const assignment = {
  subjectType: 'group',
  externalId: 'operators',
  folderId,
  connectionId: null,
  permissions: ['read'],
  validFrom: null,
  validUntil: null,
} satisfies CatalogAssignmentInput;
const catalogRoute = '/api/v1/admin/catalog';
const accessRoute = '/api/v1/admin/assignments';
const resolveRoute = '/internal/v1/connections/' + connectionId + '/resolve';
const accessCheckRoute = '/internal/v1/access/check';
const close: (() => Promise<void>)[] = [];
afterEach(async () => Promise.all(close.splice(0).map((dispose) => dispose())));

const fixture = async ({
  prompt,
  connectionTarget = target,
  name = 'Reports',
}: {
  prompt?: CatalogInteractiveCredentials;
  connectionTarget?: CatalogTarget;
  name?: string;
} = {}) => {
  const overview = {
    folders: [],
    connections: [
      {
        id: connectionId,
        name,
        protocol: connectionTarget.protocol,
        folderId: null,
        enabled: true,
        ...(prompt && {
          requiresUserCredentials: true as const,
          target: connectionTarget,
          userCredentials: prompt,
        }),
      },
    ],
  } satisfies Awaited<ReturnType<CatalogAccess['scopedCatalog']>>;
  const record = {
    ...overview.connections[0],
    id: connectionId,
    name,
    enabled: true,
    folderId,
    protocol: connectionTarget.protocol,
    target: connectionTarget,
    credentialId: prompt ? null : credentialId,
    ...(prompt && { userCredentials: prompt }),
    inheritPermissions: true,
    revision: 1,
  } as const;
  const vault = createCatalogVault(
    JSON.stringify({ one: randomBytes(32).toString('base64url') }),
    'one',
  );
  if (!vault) throw new Error('Vault fixture missing');
  const context = { id: credentialId, kind: 'password', version: 1 } as const;
  const snapshot = {
    connection: record,
    credential: prompt
      ? null
      : {
          ...context,
          name: 'Credential',
          revision: 1,
          envelope: vault.seal(context, credential),
        },
  };
  const effective = vi.fn<CatalogAccess['effective']>(async () => ({
    permissions: ['read', 'edit'],
    sources: [],
  }));
  const access: CatalogAccess = {
    effective,
    assignments: vi.fn(async () => ({ items: [] })),
    saveAssignment: vi.fn(async (issuer, input, id) => ({
      ...input,
      issuer,
      id: id ?? assignmentId,
    })),
    deleteAssignment: vi.fn(async () => true),
    scopedCatalog: vi.fn(async () => overview),
    userCatalog: vi.fn(async () => ({ revision: 4, ...overview })),
    resolveAccess: vi.fn(async (_issuer, subject) =>
      subject === 'allowed-user' ? { revision: 4, snapshot } : null,
    ),
    checkAccess: vi.fn(async (_issuer, subject) => ({
      revision: 4,
      allowed: subject === 'allowed-user',
    })),
  };
  const manager = {
    getConnection: vi.fn(async () => record),
    updateConnection: vi.fn(async () => record),
    deleteConnection: vi.fn(async () => undefined),
  };
  const webUsers = new Map([
    ['Bearer web', 'allowed-user'],
    ['Bearer outsider', 'other-user'],
  ]);
  const adminRoles = new Map<string, AdminRole[]>([
    ['Bearer catalog', ['catalog-admin']],
    ['Bearer checker', ['catalog-admin', 'catalog-checker']],
    ['Bearer access', ['access-admin']],
  ]);
  const server = createServer(
    createAdminHandler({
      authenticate: async (header) => {
        const roles = header && adminRoles.get(header);
        return roles ? { issuer, subject: 'administrator', roles } : undefined;
      },
      authenticateUser: async (header) => {
        const subject = header && webUsers.get(header);
        return subject ? { issuer, subject, roles: [] } : undefined;
      },
      repository: {
        ready: async () => true,
        catalog: async () => overview,
        assignments: async () => ({ items: [] }),
        configuration: async () => ({ revision: 4 }),
      },
      access,
      catalogManager: manager as unknown as CatalogManager,
      enterprise: {
        access,
        serviceToken,
        ...(!prompt && { vault }),
        configuration: async () => ({ revision: 4 }),
      },
    }),
  );
  server.listen(0, '127.0.0.1');
  close.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, method: string, token?: string, body?: unknown, secret?: string) =>
    fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(secret ? { 'X-OpenSCP-Service-Token': secret } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const allow = (permissions: CatalogPermission[]) =>
    effective.mockResolvedValue({ permissions, sources: [] });
  return { call, access, manager, allow };
};

describe('Enterprise catalog contracts', () => {
  it('restricts assignments to access administrators and derives the issuer from the token', async () => {
    const { call, access } = await fixture();
    expect((await call(accessRoute, 'POST', 'catalog', assignment)).status).toBe(403);
    expect(
      (await call(accessRoute, 'POST', 'access', { ...assignment, issuer: 'other' })).status,
    ).toBe(400);
    expect(
      (await call(accessRoute, 'POST', 'access', { ...assignment, permissions: ['write'] })).status,
    ).toBe(400);
    expect(
      (await call(accessRoute, 'POST', 'access', { ...assignment, connectionId })).status,
    ).toBe(400);
    expect((await call(accessRoute, 'POST', 'access', assignment)).status).toBe(201);
    expect(access.saveAssignment).toHaveBeenCalledWith(issuer, assignment);
    expect((await call(accessRoute + '/' + assignmentId, 'PUT', 'access', assignment)).status).toBe(
      200,
    );
    expect((await call(accessRoute + '/' + assignmentId, 'DELETE', 'access')).status).toBe(204);
  });

  it('requires catalog read plus the specific mutation permission and guards changes of target', async () => {
    const { call, manager, allow } = await fixture();
    const path = catalogRoute + '/connections/' + connectionId;
    expect((await call(path, 'PATCH', 'catalog', { name: 'New name' })).status).toBe(200);
    expect(
      (
        await call(path, 'PATCH', 'catalog', {
          target: { ...target, initialDirectory: '/reports' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(path, 'PATCH', 'catalog', {
          target: { ...target, host: 'changed.example.test' },
        })
      ).status,
    ).toBe(403);
    expect((await call(path, 'DELETE', 'catalog')).status).toBe(403);
    allow(['delete']);
    expect((await call(path, 'DELETE', 'catalog')).status).toBe(403);
    allow(['read', 'delete']);
    expect((await call(path, 'DELETE', 'catalog')).status).toBe(204);
    expect(manager.deleteConnection).toHaveBeenCalledTimes(1);
  });

  it('returns a user catalog without roles or connection internals and rejects the client token for Admin', async () => {
    const { call } = await fixture();
    const result = await call('/api/v1/me/catalog', 'GET', 'web');
    expect(result.status).toBe(200);
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    expect(await result.json()).toEqual({
      revision: 4,
      folders: [],
      connections: [{ id: connectionId, name: 'Reports', folderId: null, kind: 'sftp' }],
    });
    expect((await call('/api/v1/me/permissions', 'GET', 'web')).status).toBe(404);
    expect((await call(catalogRoute, 'GET', 'web')).status).toBe(401);
    expect((await call('/api/v1/me/catalog', 'GET', 'catalog')).status).toBe(401);
  });

  it.each([
    { mode: 'password', username: 'admin-fixed-login' },
    { mode: 'username-password' },
  ] satisfies CatalogInteractiveCredentials[])(
    'returns only a scoped $mode prompt in the user catalog and resolves it without a stored credential',
    async (prompt) => {
      const { call } = await fixture({ prompt });
      const publicResult = await call('/api/v1/me/catalog', 'GET', 'web');
      expect(publicResult.status).toBe(200);
      const overview = (await publicResult.json()) as {
        connections: { userCredentials: { scope: string } }[];
      };
      const scope = overview.connections[0]?.userCredentials.scope;
      expect(scope).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
      const expected = {
        id: connectionId,
        name: 'Reports',
        folderId: null,
        kind: 'sftp',
        userCredentials: { mode: prompt.mode, scope },
      };
      expect(overview.connections).toEqual([expected]);
      const list = await call('/api/v1/me/connections', 'GET', 'web');
      expect(await list.json()).toEqual({ revision: 4, items: [expected] });
      const admin = await call(catalogRoute, 'GET', 'catalog');
      expect(await admin.json()).toEqual({
        folders: [],
        connections: [
          {
            id: connectionId,
            name: 'Reports',
            folderId: null,
            protocol: 'sftp',
            enabled: true,
            requiresUserCredentials: true,
          },
        ],
      });

      const action = { action: 'connect' };
      expect((await call(resolveRoute, 'POST', 'web', action)).status).toBe(403);
      expect((await call(resolveRoute, 'POST', 'outsider', action, serviceToken)).status).toBe(404);
      const result = await call(resolveRoute, 'POST', 'web', action, serviceToken);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({
        revision: 4,
        connection: { id: connectionId, name: 'Reports', target },
        userCredentials: { ...prompt, scope },
      });
    },
  );

  it('changes the scope only for security-relevant prompt and target changes and protects edits', async () => {
    const prompt = { mode: 'password', username: 'admin-fixed-login' } as const;
    const getScope = async (options: Parameters<typeof fixture>[0]) => {
      const { call } = await fixture(options);
      const response = await call('/api/v1/me/catalog', 'GET', 'web');
      const { connections } = (await response.json()) as {
        connections: { userCredentials: { scope: string } }[];
      };
      return connections[0]?.userCredentials.scope;
    };
    const scope = await getScope({ prompt });
    expect(await getScope({ prompt, name: 'New display title' })).toBe(scope);
    expect(await getScope({ prompt: { ...prompt, username: 'replacement-user' } })).not.toBe(scope);
    expect(await getScope({ prompt, connectionTarget: { ...target, port: 2222 } })).not.toBe(scope);

    const { call, manager } = await fixture({ prompt });
    const path = catalogRoute + '/connections/' + connectionId;
    const change = { userCredentials: { ...prompt, username: 'replacement-user' } };
    expect((await call(path, 'PATCH', 'catalog', change)).status).toBe(403);
    expect(manager.updateConnection).not.toHaveBeenCalled();
    expect((await call(path, 'PATCH', 'checker', change)).status).toBe(200);
    expect((await call(path, 'PATCH', 'catalog', { userCredentials: prompt })).status).toBe(200);
  });

  it('opens the envelope only for an available connection and independent service and user authorization', async () => {
    const { call, access } = await fixture();
    const action = { action: 'connect' };
    expect((await call(resolveRoute, 'POST', undefined, action, serviceToken)).status).toBe(401);
    expect((await call(resolveRoute, 'POST', 'web', action)).status).toBe(403);
    expect(
      (await call(resolveRoute, 'POST', 'web', action, randomBytes(32).toString('base64url')))
        .status,
    ).toBe(403);
    expect(
      (await call(resolveRoute, 'POST', 'web', { ...action, userId: 'another' }, serviceToken))
        .status,
    ).toBe(400);
    expect(access.resolveAccess).not.toHaveBeenCalled();
    expect((await call(resolveRoute, 'POST', 'outsider', action, serviceToken)).status).toBe(404);
    const resolved = await call(resolveRoute, 'POST', 'web', action, serviceToken);
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({
      revision: 4,
      connection: { id: connectionId, name: 'Reports', target },
      credential,
    });

    const checked = await call(
      accessCheckRoute,
      'POST',
      'outsider',
      { connectionId, ...action },
      serviceToken,
    );
    expect(await checked.json()).toEqual({
      revision: 4,
      allowed: false,
      reason: 'permission_denied',
    });
    expect(access.resolveAccess).toHaveBeenCalledTimes(2);
  });
});
