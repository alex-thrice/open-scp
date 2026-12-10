import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { createBackendLogger } from '../server-common/backend-logging';
import { CatalogError } from '../shared/admin-catalog';
import {
  accessAuditInputSchema,
  accessAuditListSchema,
  auditFilterSchema,
  enterpriseLeaseSchema,
  enterpriseSessionListSchema,
  fileAuditAcknowledgementSchema,
  fileAuditBatchSchema,
  fileAuditConfigurationSchema,
  fileAuditListSchema,
  fileAuditSingleSchema,
  finishEnterpriseSessionSchema,
  renewEnterpriseSessionSchema,
  startEnterpriseSessionSchema,
  updateFileAuditPolicySchema,
  type AccessAuditInput,
} from '../shared/enterprise-operations';
import type { AdminPrincipal, AdminRole } from './authorization';
import type { CatalogAccess } from './catalog-access';
import { hasBody, parseBody } from './catalog-routing';
import type { EnterpriseOperationsStore } from './enterprise-operations-store';

const logger = createBackendLogger('admin-api');

const adminRoutes = {
  '/api/v1/admin/sessions': { action: 'sessions', methods: ['GET'], role: 'access-admin' },
  '/api/v1/admin/audit': { action: 'accessHistory', methods: ['GET'], role: 'audit-reader' },
  '/api/v1/admin/audit/file-operations': {
    action: 'fileHistory',
    methods: ['GET'],
    role: 'audit-reader',
  },
  '/api/v1/admin/audit/policy': { action: 'policy', methods: ['GET', 'PUT'], role: 'access-admin' },
} as const satisfies Record<
  string,
  { action: string; methods: readonly string[]; role: AdminRole }
>;

const internalRoutes = {
  '/internal/v1/sessions/start': { action: 'start', needsUser: true },
  '/internal/v1/sessions/heartbeat': { action: 'heartbeat', needsUser: true },
  '/internal/v1/sessions/finish': { action: 'finish', needsUser: false },
  '/internal/v1/audit/access': { action: 'appendAccess', needsUser: false },
  '/internal/v1/audit/policy': { action: 'policyForService', needsUser: false },
  '/internal/v1/audit/file-operations': { action: 'appendFile', needsUser: false },
  '/internal/v1/audit/file-operations/batch': { action: 'appendBatch', needsUser: false },
} as const;

export const parseOperationsAdminRoute = (path: string) => {
  if (Object.hasOwn(adminRoutes, path)) return adminRoutes[path as keyof typeof adminRoutes];
  const id = /^\/api\/v1\/admin\/sessions\/([^/]+)\/terminate$/u.exec(path)?.[1];
  if (id) return { action: 'terminate', methods: ['POST'], role: 'access-admin', id } as const;
  return undefined;
};

export const parseOperationsInternalRoute = (path: string) =>
  Object.hasOwn(internalRoutes, path)
    ? internalRoutes[path as keyof typeof internalRoutes]
    : undefined;

type AdminRoute = NonNullable<ReturnType<typeof parseOperationsAdminRoute>>;
type InternalRoute = NonNullable<ReturnType<typeof parseOperationsInternalRoute>>;

export const recordAccess = async (
  store: EnterpriseOperationsStore,
  input: Omit<AccessAuditInput, 'requestId'> & { requestId?: string },
) => {
  try {
    await store.appendAccess({ ...input, requestId: input.requestId ?? randomUUID() });
  } catch {
    logger.write('warn', 'audit.access_unavailable');
  }
};

const invalid = () => new CatalogError(400, 'invalid_request');
const notFound = () => new CatalogError(404, 'not_found');
const bodyless = (request: IncomingMessage, url: URL) => {
  if (hasBody(request) || url.search) throw invalid();
};
const uuid = (value: string) => {
  const result = z.uuid().safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
};

const auditFilter = (url: URL) => {
  const entries = [...url.searchParams];
  if (new Set(entries.map(([name]) => name)).size !== entries.length) throw invalid();
  const values = Object.fromEntries(
    entries.map(([key, value]) => [key, key === 'limit' ? Number(value) : value]),
  );
  const result = auditFilterSchema.safeParse(values);
  if (!result.success) throw invalid();
  return result.data;
};

export const runOperationsAdminRoute = async (
  request: IncomingMessage,
  url: URL,
  route: AdminRoute,
  principal: AdminPrincipal,
  store: EnterpriseOperationsStore,
) => {
  const { issuer, subject } = principal;
  switch (route.action) {
    case 'sessions':
      bodyless(request, url);
      return {
        status: 200,
        body: enterpriseSessionListSchema.parse(await store.listSessions(issuer)),
      };
    case 'terminate': {
      if (url.search) throw invalid();
      await parseBody(request, z.strictObject({}), true);
      const id = uuid(route.id);
      if (!(await store.requestClose(id, issuer))) throw notFound();
      await recordAccess(store, {
        issuer,
        subject,
        action: 'terminate_session',
        outcome: 'success',
        targetId: id,
        reason: null,
      });
      return { status: 202, body: { requested: true } };
    }
    case 'accessHistory':
    case 'fileHistory': {
      if (hasBody(request)) throw invalid();
      const filter = auditFilter(url);
      const body =
        route.action === 'accessHistory'
          ? accessAuditListSchema.parse(await store.listAccess(issuer, filter))
          : fileAuditListSchema.parse(await store.listFileEvents(issuer, filter));
      await recordAccess(store, {
        issuer,
        subject,
        action: 'audit_read',
        outcome: 'success',
        targetId: null,
        reason: route.action === 'fileHistory' ? 'file_history' : 'access_history',
      });
      return { status: 200, body };
    }
    case 'policy': {
      if (request.method === 'GET') {
        bodyless(request, url);
        return { status: 200, body: fileAuditConfigurationSchema.parse(await store.readPolicy()) };
      }
      if (url.search) throw invalid();
      const { revision, fileAudit } = await parseBody(request, updateFileAuditPolicySchema);
      const updated = await store.updatePolicy(revision, fileAudit);
      if (!updated) throw new CatalogError(409, 'conflict');
      await recordAccess(store, {
        issuer,
        subject,
        action: 'policy_change',
        outcome: 'success',
        targetId: null,
        reason: fileAudit.enabled ? 'enabled' : 'disabled',
      });
      return { status: 200, body: fileAuditConfigurationSchema.parse(updated) };
    }
  }
};

const activeLease = (leaseUntil: string) => {
  const remaining = Math.min(60_000, Date.parse(leaseUntil) - Date.now());
  return enterpriseLeaseSchema.parse(
    remaining > 0 ? { active: true, validForMs: remaining } : { active: false, reason: 'expired' },
  );
};

interface InternalOptions {
  store: EnterpriseOperationsStore;
  access: CatalogAccess;
  expectedIssuer: string;
}

export const runOperationsInternalRoute = async (
  request: IncomingMessage,
  route: InternalRoute,
  principal: AdminPrincipal | undefined,
  { store, access, expectedIssuer }: InternalOptions,
) => {
  switch (route.action) {
    case 'start': {
      if (!principal) throw new CatalogError(401, 'unauthenticated');
      const { issuer, subject } = principal;
      const { id, gatewayId, connectionId } = await parseBody(
        request,
        startEnterpriseSessionSchema,
      );
      const decision = await access.checkAccess(issuer, subject, connectionId);
      if (!decision.allowed) {
        await recordAccess(store, {
          issuer,
          subject,
          action: 'access_denied',
          outcome: 'denied',
          targetId: connectionId,
          reason: 'connection_read',
        });
        return {
          status: 200,
          body: enterpriseLeaseSchema.parse({ active: false, reason: 'revoked' }),
        };
      }
      const session = await store.register({
        id,
        gatewayId,
        issuer,
        subject,
        connectionId,
        ...(decision.membershipHash ? { membershipHash: decision.membershipHash } : {}),
      });
      if (!session) throw new CatalogError(409, 'conflict');
      await recordAccess(store, {
        issuer,
        subject,
        action: 'connect',
        outcome: 'success',
        targetId: connectionId,
        reason: null,
      });
      return { status: 200, body: activeLease(session.leaseUntil) };
    }
    case 'heartbeat': {
      if (!principal) throw new CatalogError(401, 'unauthenticated');
      const { issuer, subject } = principal;
      const { id, gatewayId, ...telemetry } = await parseBody(
        request,
        renewEnterpriseSessionSchema,
      );
      const key = { id, gatewayId };
      const session = await store.find(key);
      if (!session || session.issuer !== issuer || session.subject !== subject) throw notFound();
      if (
        session.closedAt ||
        session.closeRequestedAt ||
        Date.parse(session.leaseUntil) <= Date.now()
      ) {
        const reason = session.closeReason ?? (session.closeRequestedAt ? 'manual' : 'expired');
        return { status: 200, body: enterpriseLeaseSchema.parse({ active: false, reason }) };
      }
      const decision = await access.checkAccess(issuer, subject, session.connectionId);
      if (
        session.membershipHash &&
        decision.membershipHash &&
        session.membershipHash !== decision.membershipHash
      ) {
        await recordAccess(store, {
          issuer,
          subject,
          action: 'directory_change',
          outcome: 'success',
          targetId: session.connectionId,
          reason: 'membership_observed',
        });
      }
      if (!decision.allowed) {
        await recordAccess(store, {
          issuer,
          subject,
          action: 'access_denied',
          outcome: 'denied',
          targetId: session.connectionId,
          reason: 'connection_read',
        });
        return {
          status: 200,
          body: enterpriseLeaseSchema.parse({ active: false, reason: 'revoked' }),
        };
      }
      const renewed = await store.renew(key, telemetry, decision.membershipHash);
      if (renewed) return { status: 200, body: activeLease(renewed.leaseUntil) };
      const latest = await store.find(key);
      const reason = latest?.closeReason ?? (latest?.closeRequestedAt ? 'manual' : 'expired');
      return { status: 200, body: enterpriseLeaseSchema.parse({ active: false, reason }) };
    }
    case 'finish': {
      const { id, gatewayId, reason } = await parseBody(request, finishEnterpriseSessionSchema);
      const session = await store.finish({ id, gatewayId }, reason);
      if (session) {
        await recordAccess(store, {
          issuer: session.issuer,
          subject: session.subject,
          action: 'disconnect',
          outcome: 'success',
          targetId: session.connectionId,
          reason: session.closeReason ?? reason,
        });
      }
      return { status: 204 };
    }
    case 'policyForService':
      if (hasBody(request)) throw invalid();
      return { status: 200, body: fileAuditConfigurationSchema.parse(await store.readPolicy()) };
    case 'appendAccess': {
      const input = await parseBody(request, accessAuditInputSchema);
      if (
        input.issuer !== expectedIssuer ||
        !['login', 'logout', 'connect', 'access_denied'].includes(input.action) ||
        (input.action === 'connect' && input.outcome === 'success')
      )
        throw new CatalogError(403, 'forbidden');
      await store.appendAccess(input);
      return { status: 204 };
    }
    case 'appendFile': {
      const { gatewayId, event } = await parseBody(request, fileAuditSingleSchema);
      return {
        status: 200,
        body: fileAuditAcknowledgementSchema.parse(
          await store.appendFileEvents(gatewayId, [event]),
        ),
      };
    }
    case 'appendBatch': {
      const { gatewayId, events } = await parseBody(
        request,
        fileAuditBatchSchema,
        false,
        512 * 1024,
      );
      return {
        status: 200,
        body: fileAuditAcknowledgementSchema.parse(await store.appendFileEvents(gatewayId, events)),
      };
    }
  }
};
