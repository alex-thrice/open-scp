import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  enterpriseCatalogSchema,
  enterpriseResolveSchema,
  type EnterpriseCatalog,
  type EnterpriseResolved,
} from '@shared/enterprise-catalog';
import {
  enterpriseLeaseSchema,
  fileAuditAcknowledgementSchema,
  fileAuditConfigurationSchema,
  type FileAuditConfiguration,
  type FileAuditEvent,
} from '@shared/enterprise-operations';
import { resolvePathUnderBase } from '@shared/path-base';
import type { EnterpriseSessionApi } from './enterprise-lifecycle';

const serviceTokenPattern = /^[A-Za-z0-9_-]{43,256}$/u;
export const isEnterpriseServiceToken = (value: string | undefined): value is string =>
  value !== undefined && serviceTokenPattern.test(value);

export const matchesEnterpriseServiceToken = (received: string | undefined, expected: string) =>
  isEnterpriseServiceToken(received) &&
  received.length === expected.length &&
  timingSafeEqual(Buffer.from(received), Buffer.from(expected));

export const isBearerAuthorization = (value: string | undefined): value is string =>
  value !== undefined && /^Bearer [A-Za-z0-9._~+/-]+=*$/iu.test(value) && value.length <= 16_384;

export class EnterpriseAdminError extends Error {
  constructor(readonly status: 401 | 403 | 404 | 503) {
    super('Enterprise Admin request failed');
  }
}

export interface EnterpriseAdmin {
  catalog(authorization: string, signal: AbortSignal): Promise<EnterpriseCatalog>;
  resolve(id: string, authorization: string, signal: AbortSignal): Promise<EnterpriseResolved>;
  verifyCatalogChecker(authorization: string, signal: AbortSignal): Promise<void>;
  fileAuditPolicy(authorization: string, signal: AbortSignal): Promise<FileAuditConfiguration>;
  fileAuditServicePolicy(signal: AbortSignal): Promise<FileAuditConfiguration>;
  deliverFileAudit(
    gatewayId: string,
    events: readonly FileAuditEvent[],
    signal: AbortSignal,
  ): Promise<{ accepted: string[] }>;
}

const adminRolesSchema = z.object({ roles: z.array(z.string()) });

export const isJson = (value: string | undefined | null) =>
  /^application\/json(?:\s*;|$)/iu.test(value ?? '');

const readJsonResponse = async (response: Response, maxSize: number) => {
  const reader = response.body?.getReader();
  if (!reader) throw new EnterpriseAdminError(503);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      size += item.value.byteLength;
      if (size > maxSize) throw new EnterpriseAdminError(503);
      chunks.push(item.value);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const data: unknown = JSON.parse(decoder.decode(Buffer.concat(chunks)));
    return data;
  } finally {
    await reader.cancel();
  }
};

export const createEnterpriseAdmin = (
  baseUrl: string,
  serviceToken: string,
  transport: typeof fetch = globalThis.fetch,
): EnterpriseAdmin & EnterpriseSessionApi => {
  const url = URL.parse(baseUrl);
  const authority = /^https:\/\/([^/?#]+)/iu.exec(baseUrl)?.[1];
  if (
    !url ||
    !authority ||
    authority.includes('@') ||
    /[\s\\?#]/u.test(baseUrl) ||
    !isEnterpriseServiceToken(serviceToken)
  ) {
    throw new Error('Invalid Enterprise Admin configuration');
  }

  const call = async (
    path: string,
    body: object | undefined,
    authorization: string | undefined,
    signal?: AbortSignal,
    service = body !== undefined,
  ) => {
    const endpoint = resolvePathUnderBase(url, path);
    if (authorization !== undefined && !isBearerAuthorization(authorization))
      throw new EnterpriseAdminError(401);
    const timeout = AbortSignal.timeout(5000);
    try {
      return await transport(endpoint, {
        method: body ? 'POST' : 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-store',
          ...(authorization !== undefined && { Authorization: authorization }),
          ...(body && { 'Content-Type': 'application/json' }),
          ...(service && { 'X-OpenSCP-Service-Token': serviceToken }),
        },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      throw new EnterpriseAdminError(503);
    }
  };

  const rejectResponse = async (response: Response): Promise<never> => {
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    throw new EnterpriseAdminError(
      status === 401 || status === 403 || status === 404 ? status : 503,
    );
  };

  const request = async <Output>(
    path: string,
    authorization: string | undefined,
    signal: AbortSignal,
    schema: z.ZodType<Output>,
    maxSize: number,
    body?: object,
    service = body !== undefined,
  ): Promise<Output> => {
    const response = await call(path, body, authorization, signal, service);
    if (response.status !== 200 || !isJson(response.headers.get('content-type')))
      await rejectResponse(response);
    try {
      return schema.parse(await readJsonResponse(response, maxSize));
    } catch {
      throw new EnterpriseAdminError(503);
    }
  };

  const send = async (path: string, input: object): Promise<void> => {
    const response = await call(path, input, undefined);
    if (response.status !== 204) await rejectResponse(response);
  };

  return {
    startSession: (input, authorization, signal) =>
      request(
        '/internal/v1/sessions/start',
        authorization,
        signal,
        enterpriseLeaseSchema,
        4096,
        input,
      ),
    renewSession: (input, authorization, signal) =>
      request(
        '/internal/v1/sessions/heartbeat',
        authorization,
        signal,
        enterpriseLeaseSchema,
        4096,
        input,
      ),
    finishSession: (input) => send('/internal/v1/sessions/finish', input),
    auditAccess: (input) => send('/internal/v1/audit/access', input),
    fileAuditPolicy: (authorization, signal) =>
      request(
        '/api/v1/me/configuration',
        authorization,
        signal,
        fileAuditConfigurationSchema,
        4096,
        undefined,
        true,
      ),
    fileAuditServicePolicy: (signal) =>
      request(
        '/internal/v1/audit/policy',
        undefined,
        signal,
        fileAuditConfigurationSchema,
        4096,
        undefined,
        true,
      ),
    deliverFileAudit: (gatewayId, events, signal) =>
      request(
        '/internal/v1/audit/file-operations/batch',
        undefined,
        signal,
        fileAuditAcknowledgementSchema,
        16_384,
        { gatewayId, events },
      ),
    catalog: (authorization, signal) =>
      request(
        '/api/v1/me/catalog',
        authorization,
        signal,
        enterpriseCatalogSchema,
        8 * 1024 * 1024,
      ),
    resolve: async (id, authorization, signal) => {
      const resolved = await request(
        '/internal/v1/connections/' + encodeURIComponent(id) + '/resolve',
        authorization,
        signal,
        enterpriseResolveSchema,
        256 * 1024,
        { action: 'connect' },
      );
      if (
        resolved.connection.id !== id ||
        (resolved.connection.target.protocol === 's3') !== (resolved.credential?.kind === 's3')
      ) {
        throw new EnterpriseAdminError(503);
      }
      return resolved;
    },
    verifyCatalogChecker: async (authorization, signal) => {
      const { roles } = await request(
        '/api/v1/admin/me',
        authorization,
        signal,
        adminRolesSchema,
        16_384,
      );
      if (!roles.includes('catalog-admin') || !roles.includes('catalog-checker'))
        throw new EnterpriseAdminError(403);
    },
  };
};
