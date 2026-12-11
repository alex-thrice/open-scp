import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import {
  CatalogError,
  catalogInteractiveCredentialsSchema,
  catalogTargetSchema,
  type CatalogInteractiveCredentials,
  type CatalogTarget,
} from '../shared/admin-catalog';
import {
  enterpriseAccessDecisionSchema,
  enterpriseAccessRequestSchema,
  enterpriseCatalogSchema,
  enterpriseConfigurationSchema,
  enterpriseConnectActionSchema,
  enterpriseConnectionsSchema,
  enterpriseFoldersSchema,
  enterpriseIdentitySchema,
  enterpriseResolveSchema,
} from '../shared/enterprise-catalog';
import type { AdminPrincipal } from './authorization';
import type { EnterpriseOperationsStore } from './enterprise-operations-store';
import type { CatalogAccess } from './catalog-access';
import { hasBody, parseBody } from './catalog-routing';
import type { CatalogVault } from './catalog-vault';

export interface EnterpriseAdmin {
  access: CatalogAccess;
  serviceToken?: string;
  vault?: CatalogVault;
  operations?: EnterpriseOperationsStore;
  configuration(): Promise<{ revision: number }>;
}

const serviceTokenPattern = /^[A-Za-z0-9_-]{43,256}$/u;
export const validEnterpriseServiceToken = (token: string) => serviceTokenPattern.test(token);

const users = {
  '/api/v1/me': 'identity',
  '/api/v1/me/catalog': 'catalog',
  '/api/v1/me/folders': 'folders',
  '/api/v1/me/connections': 'connections',
  '/api/v1/me/configuration': 'configuration',
} as const;

export const parseEnterpriseRoute = (path: string) => {
  if (Object.hasOwn(users, path)) {
    const action = users[path as keyof typeof users];
    return { action, method: 'GET', serviceOnly: action === 'configuration' } as const;
  }
  if (path === '/internal/v1/access/check')
    return { action: 'check', method: 'POST', serviceOnly: true } as const;
  const id = /^\/internal\/v1\/connections\/([^/]+)\/resolve$/u.exec(path)?.[1];
  if (id) return { action: 'resolve', method: 'POST', serviceOnly: true, id } as const;
  return undefined;
};

type EnterpriseRoute = NonNullable<ReturnType<typeof parseEnterpriseRoute>>;

export const verifyService = (
  secret: string | undefined,
  candidate: string | string[] | undefined,
) => {
  if (!secret) throw new CatalogError(503, 'service_unavailable');
  if (typeof candidate !== 'string' || !validEnterpriseServiceToken(candidate)) {
    throw new CatalogError(403, 'forbidden');
  }
  const supplied = Buffer.from(candidate);
  const expected = Buffer.from(secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new CatalogError(403, 'forbidden');
  }
};

type UserCatalogEntry = Awaited<ReturnType<CatalogAccess['userCatalog']>>['connections'][number];

const scopedPrompt = (
  serviceToken: string | undefined,
  id: string,
  target: CatalogTarget,
  credentials: CatalogInteractiveCredentials,
) => {
  if (!serviceToken) throw new CatalogError(503, 'service_unavailable');
  const prompt = catalogInteractiveCredentialsSchema.parse(credentials);
  if (target.protocol === 's3') throw new CatalogError(503, 'catalog_unavailable');
  // Код области не должен раскрывать фиксированный логин при известном адресе сервера.
  const scope = createHmac('sha256', serviceToken)
    .update(JSON.stringify(['openscp:user-credentials:v1', id, target, prompt]))
    .digest('base64url');
  return { ...prompt, scope };
};

const publicConnection = (
  { id, folderId, name, protocol, target, userCredentials }: UserCatalogEntry,
  serviceToken: string | undefined,
) => {
  const overview = { id, folderId, name, kind: protocol };
  if (!userCredentials) return overview;
  const parsed = catalogTargetSchema.safeParse(target);
  if (!parsed.success) throw new CatalogError(503, 'catalog_unavailable');
  const { mode, scope } = scopedPrompt(serviceToken, id, parsed.data, userCredentials);
  return { ...overview, userCredentials: { mode, scope } };
};

export const runEnterpriseRoute = async (
  request: IncomingMessage,
  route: EnterpriseRoute,
  principal: AdminPrincipal,
  { access, serviceToken, vault, operations, configuration }: EnterpriseAdmin,
) => {
  if (route.serviceOnly) verifyService(serviceToken, request.headers['x-openscp-service-token']);
  const { issuer, subject } = principal;
  if (route.method === 'GET' && hasBody(request)) throw new CatalogError(400, 'invalid_request');

  switch (route.action) {
    case 'identity':
      return enterpriseIdentitySchema.parse({ sub: subject });
    case 'configuration': {
      if (operations) return enterpriseConfigurationSchema.parse(await operations.readPolicy());
      const { revision } = await configuration();
      return enterpriseConfigurationSchema.parse({ revision, fileAudit: { enabled: false } });
    }
    case 'catalog': {
      const { folders, connections, revision } = await access.userCatalog(issuer, subject);
      return enterpriseCatalogSchema.parse({
        revision,
        folders,
        connections: connections.map((connection) => publicConnection(connection, serviceToken)),
      });
    }
    case 'folders': {
      const { folders, revision } = await access.userCatalog(issuer, subject);
      return enterpriseFoldersSchema.parse({ revision, items: folders });
    }
    case 'connections': {
      const { connections, revision } = await access.userCatalog(issuer, subject);
      return enterpriseConnectionsSchema.parse({
        revision,
        items: connections.map((connection) => publicConnection(connection, serviceToken)),
      });
    }
    case 'check': {
      const { connectionId } = await parseBody(request, enterpriseAccessRequestSchema);
      const decision = await access.checkAccess(issuer, subject, connectionId);
      return enterpriseAccessDecisionSchema.parse({
        ...decision,
        ...(decision.allowed ? {} : { reason: 'permission_denied' }),
      });
    }
    case 'resolve': {
      const id = z.uuid().safeParse(route.id);
      if (!id.success) throw new CatalogError(400, 'invalid_request');
      await parseBody(request, enterpriseConnectActionSchema);
      const read = await access.resolveAccess(issuer, subject, id.data);
      if (!read) throw new CatalogError(404, 'not_found');
      const {
        revision,
        snapshot: { connection, credential },
      } = read;
      const target = catalogTargetSchema.safeParse(connection.target);
      if (!target.success) throw new CatalogError(503, 'secret_unavailable');
      const resolved = {
        revision,
        connection: { id: connection.id, name: connection.name, target: target.data },
      };
      if (connection.userCredentials) {
        if (connection.credentialId !== null || credential || target.data.protocol === 's3')
          throw new CatalogError(503, 'secret_unavailable');
        return enterpriseResolveSchema.parse({
          ...resolved,
          userCredentials: scopedPrompt(
            serviceToken,
            connection.id,
            target.data,
            connection.userCredentials,
          ),
        });
      }
      if (
        !vault ||
        !credential ||
        credential.id !== connection.credentialId ||
        credential.kind !== (target.data.protocol === 's3' ? 's3' : 'password')
      ) {
        throw new CatalogError(503, 'secret_unavailable');
      }
      try {
        return enterpriseResolveSchema.parse({
          ...resolved,
          credential: vault.open(credential, credential.envelope),
        });
      } catch {
        throw new CatalogError(503, 'secret_unavailable');
      }
    }
  }
};
