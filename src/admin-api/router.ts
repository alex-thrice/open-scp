import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { parseAccessRoute, runAccessRoute } from './access-routing';
import { CatalogError, type CatalogManager } from '../shared/admin-catalog';
import {
  adminDirectorySchemas,
  parseAdminDirectoryRequest,
  type AdminDirectoryRoute,
} from '../shared/admin-directory-routing';
import { stripPathBase } from '../shared/path-base';
import {
  AdminAuthenticationUnavailable,
  type AdminAuthenticator,
  type AdminRole,
} from './authorization';
import type { CatalogAccess } from './catalog-access';
import { CatalogPayloadTooLarge, parseCatalogRoute, runCatalogRoute } from './catalog-routing';
import { scopeCatalogManager } from './catalog-scope';
import {
  parseOperationsAdminRoute,
  parseOperationsInternalRoute,
  recordAccess,
  runOperationsAdminRoute,
  runOperationsInternalRoute,
} from './enterprise-operations-routing';
import type { EnterpriseOperationsStore } from './enterprise-operations-store';
import {
  parseEnterpriseRoute,
  runEnterpriseRoute,
  type EnterpriseAdmin,
  verifyService,
} from './enterprise-routing';
import { IdentityDirectoryQueryTooBroad, type IdentityDirectory } from './identity-directory';
import openapi from './openapi.json';

const id = z.uuid();
const folder = z.object({ id, parentId: id.nullable(), name: z.string().min(1) });
const connection = z.object({
  id,
  folderId: id.nullable(),
  name: z.string().min(1),
  protocol: z.enum(['sftp', 'scp', 'webdav', 's3', 'ftp']),
  enabled: z.boolean(),
  inheritPermissions: z.boolean().optional(),
  address: z.string().optional(),
  credentialName: z.string().optional(),
});
const permission = z.enum(['view', 'read', 'write', 'full', 'terminal']);
const assignment = z.object({
  id,
  subjectType: z.enum(['user', 'group']),
  issuer: z.string().min(1),
  externalId: z.string().min(1),
  folderId: id.nullable(),
  connectionId: id.nullable(),
  permissions: z.array(permission),
  validFrom: z.iso.datetime().nullable(),
  validUntil: z.iso.datetime().nullable(),
});
const catalog = z.object({
  folders: z.array(folder),
  connections: z.array(connection.extend({ requiresUserCredentials: z.literal(true).optional() })),
});
const assignments = z.object({ items: z.array(assignment) });
const configuration = z.object({ revision: z.number().int().positive() });
const returnedId = z.object({ id });
const objectId = (body: unknown) => {
  const value = returnedId.safeParse(body);
  return value.success ? value.data.id : undefined;
};

export interface AdminRepository {
  ready(): Promise<boolean>;
  catalog(): Promise<z.infer<typeof catalog>>;
  assignments(): Promise<z.infer<typeof assignments>>;
  configuration(): Promise<z.infer<typeof configuration>>;
}

interface AdminHandlerOptions {
  authenticate: AdminAuthenticator;
  repository: AdminRepository;
  pathBase?: string;
  directory?: IdentityDirectory;
  catalogManager?: CatalogManager;
  access?: CatalogAccess;
  enterprise?: EnterpriseAdmin;
  authenticateUser?: AdminAuthenticator;
  operations?: EnterpriseOperationsStore;
  expectedIssuer?: string;
  drainSignal?: AbortSignal;
}

const adminRoutes = {
  '/api/v1/admin/me': [],
  '/api/v1/admin/catalog': ['catalog-admin'],
  '/api/v1/admin/assignments': ['access-admin'],
  '/api/v1/admin/configuration': ['catalog-admin'],
  '/api/v1/admin/audit': ['audit-reader'],
} as const satisfies Record<string, readonly AdminRole[]>;
type AdminPath = keyof typeof adminRoutes;
const isAdminPath = (path: string): path is AdminPath => Object.hasOwn(adminRoutes, path);

const publicRoutes = new Set(['/openapi.json']);

const send = (response: ServerResponse, status: number, body: unknown) =>
  response
    .writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    .end(JSON.stringify(body));

const noDatabase = (response: ServerResponse) =>
  send(response, 503, { error: 'service_unavailable' });

const readDirectory = (
  directory: IdentityDirectory,
  route: AdminDirectoryRoute,
  principal: { issuer: string; subject: string },
) => {
  switch (route.operation) {
    case 'users':
      return directory.listUsers(route.query);
    case 'groups':
      return directory.listGroups(route.query);
    case 'user':
      return directory.user(route.externalId);
    case 'group':
      return directory.group(route.externalId);
    case 'userGroups':
      return directory.userGroups(route.externalId, route.query);
    case 'groupMembers':
      return directory.groupMembers(route.externalId, route.query);
    case 'groupChildren':
      return directory.groupChildren(route.externalId, route.query);
    case 'subject':
      return directory.resolveSubject(principal.issuer, principal.subject);
  }
};

const successCacheMs = 500;
const readinessTimeoutMs = 1750;

const createReadinessProbe = (probe: () => Promise<boolean>, drainSignal?: AbortSignal) => {
  let healthyUntil = 0;
  let checking: Promise<boolean> | undefined;
  return (): Promise<boolean> => {
    if (drainSignal?.aborted) return Promise.resolve(false);
    const now = performance.now();
    if (now < healthyUntil) return Promise.resolve(true);
    if (checking) return checking;

    const deadline = now + readinessTimeoutMs;
    checking = new Promise((resolve) => {
      const unavailable = () => resolve(false);
      const timeout = setTimeout(unavailable, readinessTimeoutMs).unref();
      drainSignal?.addEventListener('abort', unavailable, { once: true });
      const complete = (healthy: boolean) => {
        clearTimeout(timeout);
        drainSignal?.removeEventListener('abort', unavailable);
        checking = undefined;
        const checkedAt = performance.now();
        const ready = healthy === true && !drainSignal?.aborted && checkedAt < deadline;
        if (ready) healthyUntil = checkedAt + successCacheMs;
        resolve(ready);
      };
      // Тайм-аут ответа не порождает ещё одну проверку, пока PostgreSQL выполняет текущую.
      void Promise.resolve()
        .then(probe)
        .then(complete, () => complete(false));
    });
    return checking;
  };
};

export const createAdminHandler = ({
  authenticate,
  repository,
  directory,
  catalogManager,
  access,
  enterprise,
  authenticateUser,
  operations,
  expectedIssuer,
  drainSignal,
  pathBase = '',
}: AdminHandlerOptions) => {
  const checkReady = createReadinessProbe(() => repository.ready(), drainSignal);
  const spec = { ...openapi, servers: [{ url: pathBase || '/' }] };
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = URL.parse(request.url ?? '/', 'http://admin.invalid');
    if (!url || url.origin !== 'http://admin.invalid') {
      send(response, 404, { error: 'not_found' });
      return;
    }
    const path = stripPathBase(url.pathname, pathBase);
    if (path === undefined) {
      send(response, 404, { error: 'not_found' });
      return;
    }
    url.pathname = path;
    if (path === '/health/live' || path === '/health/ready') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD');
        send(response, 405, { error: 'method_not_allowed' });
        return;
      }
      const head = request.method === 'HEAD';
      if (request.url?.includes('?')) {
        send(response, 400, head ? undefined : { error: 'invalid_request' });
        return;
      }
      if (path === '/health/live' || ((await checkReady()) && !drainSignal?.aborted)) {
        send(response, 200, head ? undefined : { status: 'ok' });
      } else {
        send(response, 503, head ? undefined : { error: 'service_unavailable' });
      }
      return;
    }
    if (drainSignal?.aborted) {
      noDatabase(response);
      return;
    }
    const protectedRoute = isAdminPath(path);
    const directoryRequest = parseAdminDirectoryRequest(url);
    const catalogRequest = parseCatalogRoute(path);
    const accessRequest = access ? parseAccessRoute(path) : undefined;
    const enterpriseRequest = enterprise ? parseEnterpriseRoute(path) : undefined;
    const adminOperation = operations ? parseOperationsAdminRoute(path) : undefined;
    const internalOperation =
      enterprise && operations && expectedIssuer ? parseOperationsInternalRoute(path) : undefined;
    if (
      !protectedRoute &&
      !directoryRequest &&
      !catalogRequest &&
      !accessRequest &&
      !enterpriseRequest &&
      !adminOperation &&
      !internalOperation &&
      !publicRoutes.has(path)
    ) {
      send(response, 404, { error: 'not_found' });
      return;
    }
    const methods: readonly string[] = internalOperation
      ? [internalOperation.action === 'policyForService' ? 'GET' : 'POST']
      : adminOperation
        ? adminOperation.methods
        : enterpriseRequest
          ? [enterpriseRequest.method]
          : (accessRequest?.methods ?? catalogRequest?.methods ?? ['GET']);
    if (!request.method || !methods.includes(request.method)) {
      response.setHeader('Allow', methods.join(', '));
      send(response, 405, { error: 'method_not_allowed' });
      return;
    }

    try {
      if (path === '/openapi.json') {
        send(response, 200, spec);
        return;
      }
      if (internalOperation && enterprise && operations && expectedIssuer) {
        if (url.search) throw new CatalogError(400, 'invalid_request');
        verifyService(enterprise.serviceToken, request.headers['x-openscp-service-token']);
        const principal = internalOperation.needsUser
          ? await authenticateUser?.(request.headers.authorization)
          : undefined;
        const result = await runOperationsInternalRoute(request, internalOperation, principal, {
          store: operations,
          access: enterprise.access,
          expectedIssuer,
        });
        send(response, result.status, result.body);
        return;
      }
      if (enterpriseRequest && (!enterprise || !authenticateUser)) {
        noDatabase(response);
        return;
      }
      const authenticator = enterpriseRequest ? authenticateUser : authenticate;
      const principal = await authenticator?.(request.headers.authorization);
      if (!principal) {
        response.setHeader('WWW-Authenticate', 'Bearer realm="openscp-admin"');
        send(response, 401, { error: 'unauthenticated' });
        return;
      }
      const actor = { issuer: principal.issuer, subject: principal.subject };
      if (enterpriseRequest && enterprise) {
        if (url.search) throw new CatalogError(400, 'invalid_request');
        try {
          const data = await runEnterpriseRoute(request, enterpriseRequest, principal, enterprise);
          send(response, 200, data);
        } catch (error) {
          if (
            operations &&
            enterpriseRequest.action === 'resolve' &&
            error instanceof CatalogError &&
            error.status === 404
          ) {
            await recordAccess(operations, {
              ...actor,
              action: 'access_denied',
              outcome: 'denied',
              targetId: id.parse(enterpriseRequest.id),
              reason: 'connection_read',
            });
          }
          throw error;
        }
        return;
      }
      const required: readonly AdminRole[] = adminOperation
        ? [adminOperation.role]
        : accessRequest
          ? ['access-admin']
          : protectedRoute
            ? adminRoutes[path]
            : catalogRequest?.action === 'check'
              ? ['catalog-admin', 'catalog-checker']
              : catalogRequest
                ? ['catalog-admin']
                : ['access-admin'];
      if (!principal.roles.length || required.some((role) => !principal.roles.includes(role))) {
        send(response, 403, { error: 'forbidden' });
        return;
      }
      if (adminOperation && operations) {
        const result = await runOperationsAdminRoute(
          request,
          url,
          adminOperation,
          principal,
          operations,
        );
        send(response, result.status, result.body);
        return;
      }
      if (accessRequest && access) {
        if (url.search) throw new CatalogError(400, 'invalid_request');
        const result = await runAccessRoute(request, accessRequest, access, principal, async () =>
          catalog.parse(await repository.catalog()),
        );
        if (
          operations &&
          (request.method === 'POST' || request.method === 'PUT' || request.method === 'DELETE') &&
          (accessRequest.action === 'assignment' || accessRequest.action === 'assignments')
        ) {
          const targetId =
            objectId(result.body) ??
            (accessRequest.action === 'assignment' ? id.parse(accessRequest.id) : null);
          await recordAccess(operations, {
            ...actor,
            action: 'assignment_change',
            outcome: 'success',
            targetId,
            reason: null,
          });
        }
        send(response, result.status, result.body);
        return;
      }
      if (catalogRequest) {
        if (url.search) {
          send(response, 400, { error: 'invalid_request' });
          return;
        }
        if (!catalogManager) {
          send(response, 503, { error: 'catalog_unavailable' });
          return;
        }
        try {
          const manager = access
            ? scopeCatalogManager(catalogManager, access, principal)
            : catalogManager;
          const result = await runCatalogRoute(request, catalogRequest, manager);
          if (operations && request.method !== 'GET' && catalogRequest.action !== 'check') {
            const targetId =
              objectId(result.body) ??
              (catalogRequest.resourceId ? id.parse(catalogRequest.resourceId) : null);
            await recordAccess(operations, {
              ...actor,
              action: 'catalog_change',
              outcome: 'success',
              targetId,
              reason: null,
            });
          }
          send(response, result.status, result.body);
        } catch (error) {
          if (error instanceof CatalogPayloadTooLarge) {
            response.setHeader('Connection', 'close');
            send(response, 413, { error: 'payload_too_large' });
          } else if (error instanceof CatalogError) {
            if (error.status === 401)
              response.setHeader('WWW-Authenticate', 'Bearer realm="openscp-admin"');
            send(response, error.status, { error: error.code });
          } else {
            // Ошибки хранилища и шлюза могут содержать секретные значения.
            send(response, 503, { error: 'catalog_unavailable' });
          }
        }
        return;
      }
      if (directoryRequest) {
        if (directoryRequest.kind === 'invalid') {
          send(response, 400, { error: 'invalid_request' });
          return;
        }
        if (!directory) {
          send(response, 503, { error: 'directory_not_configured' });
          return;
        }
        const { route } = directoryRequest;
        try {
          const result = await readDirectory(directory, route, principal);
          if (result === null) send(response, 404, { error: 'not_found' });
          else send(response, 200, adminDirectorySchemas[route.operation].parse(result));
        } catch (error) {
          if (error instanceof IdentityDirectoryQueryTooBroad)
            send(response, 400, { error: 'directory_query_too_broad' });
          else send(response, 503, { error: 'directory_unavailable' });
        }
        return;
      }
      switch (path) {
        case '/api/v1/admin/me':
          send(response, 200, principal);
          return;
        case '/api/v1/admin/catalog':
          send(
            response,
            200,
            catalog.parse(
              access
                ? await access.scopedCatalog(principal.issuer, principal.subject)
                : await repository.catalog(),
            ),
          );
          return;
        case '/api/v1/admin/assignments':
          send(response, 200, assignments.parse(await repository.assignments()));
          return;
        case '/api/v1/admin/configuration':
          send(response, 200, configuration.parse(await repository.configuration()));
          return;
        case '/api/v1/admin/audit':
          send(response, 501, { error: 'not_implemented' });
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof CatalogPayloadTooLarge) {
        response.setHeader('Connection', 'close');
        send(response, 413, { error: 'payload_too_large' });
        return;
      }
      if (error instanceof CatalogError) {
        if (error.status === 401)
          response.setHeader('WWW-Authenticate', 'Bearer realm="openscp-admin"');
        send(response, error.status, { error: error.code });
        return;
      }
      if (error instanceof AdminAuthenticationUnavailable) {
        send(response, 503, { error: 'identity_unavailable' });
        return;
      }
      noDatabase(response);
    }
  };
};
