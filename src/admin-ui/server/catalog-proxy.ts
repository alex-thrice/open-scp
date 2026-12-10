import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  catalogAssignmentInputSchema,
  catalogAssignmentSchema,
  catalogAssignmentsSchema,
  catalogEffectiveRequestSchema,
  catalogEffectiveSchema,
} from '../../shared/admin-access';
import {
  catalogCheckResultSchema,
  catalogConnectionCopySchema,
  catalogConnectionCreateSchema,
  catalogConnectionPatchSchema,
  catalogConnectionSchema,
  catalogCredentialInputSchema,
  catalogCredentialListSchema,
  catalogCredentialPatchSchema,
  catalogCredentialSchema,
  catalogFolderInputSchema,
  catalogFolderSchema,
} from '../../shared/admin-catalog';

import {
  accessAuditListSchema,
  auditFilterSchema,
  enterpriseSessionListSchema,
  fileAuditConfigurationSchema,
  fileAuditListSchema,
  updateFileAuditPolicySchema,
} from '../../shared/enterprise-operations';
import { adminPaths, catalogSchema } from '../api-contract';

const prefix = '/api/v1/admin/catalog';
const resourceId = z.uuid();
const maxBody = 64 * 1024;

interface Operation {
  status: number;
  response?: z.ZodType;
  body?: z.ZodType;
  timeout?: number;
  optionalBody?: boolean;
  auditQuery?: boolean;
}

const createFolder = { status: 201, body: catalogFolderInputSchema, response: catalogFolderSchema };
const changeFolder = { status: 200, body: catalogFolderInputSchema, response: catalogFolderSchema };
const createConnection = {
  status: 201,
  body: catalogConnectionCreateSchema,
  response: catalogConnectionSchema,
};
const changeConnection = {
  status: 200,
  body: catalogConnectionPatchSchema,
  response: catalogConnectionSchema,
};
const copyConnection = {
  status: 201,
  body: catalogConnectionCopySchema,
  response: catalogConnectionSchema,
};
const createCredential = {
  status: 201,
  body: catalogCredentialInputSchema,
  response: catalogCredentialSchema,
};
const changeCredential = {
  status: 200,
  body: catalogCredentialPatchSchema,
  response: catalogCredentialSchema,
};
const listCredentials = { status: 200, response: catalogCredentialListSchema };
const deleteOperation = { status: 204 };

const collections: Record<string, Readonly<Record<string, Operation>>> = {
  folders: { POST: createFolder },
  connections: { POST: createConnection },
  credentials: { GET: listCredentials, POST: createCredential },
};

const items: Record<string, Readonly<Record<string, Operation>>> = {
  folders: { PATCH: changeFolder, DELETE: deleteOperation },
  connections: {
    GET: { status: 200, response: catalogConnectionSchema },
    PATCH: changeConnection,
    DELETE: deleteOperation,
  },
  credentials: { PATCH: changeCredential, DELETE: deleteOperation },
};

const connectionActions: Record<string, Readonly<Record<string, Operation>>> = {
  copy: { POST: copyConnection },
  check: { POST: { status: 200, response: catalogCheckResultSchema, timeout: 15_000 } },
};

const assignment = { body: catalogAssignmentInputSchema, response: catalogAssignmentSchema };
const assignments = {
  GET: { status: 200, response: catalogAssignmentsSchema },
  POST: { status: 201, ...assignment },
};
const assignmentItem = { PUT: { status: 200, ...assignment }, DELETE: deleteOperation };
const accessTargets = { GET: { status: 200, response: catalogSchema } };
const accessEffective = {
  POST: {
    status: 200,
    body: catalogEffectiveRequestSchema,
    response: catalogEffectiveSchema,
    timeout: 15_000,
  },
};

const terminateSession = {
  POST: {
    status: 202,
    response: z.object({ requested: z.literal(true) }),
    body: z.strictObject({}),
    optionalBody: true,
  },
};
const operationRoutes: Readonly<Record<string, Readonly<Record<string, Operation>>>> = {
  [adminPaths.sessions]: { GET: { status: 200, response: enterpriseSessionListSchema } },
  [adminPaths.accessAudit]: {
    GET: { status: 200, response: accessAuditListSchema, auditQuery: true },
  },
  [adminPaths.fileAudit]: { GET: { status: 200, response: fileAuditListSchema, auditQuery: true } },
  [adminPaths.auditPolicy]: {
    GET: { status: 200, response: fileAuditConfigurationSchema },
    PUT: { status: 200, body: updateFileAuditPolicySchema, response: fileAuditConfigurationSchema },
  },
};

export const buildAuditTarget = (url: URL) => {
  const values: Record<string, string | number> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(values, key)) return undefined;
    if (key === 'limit') {
      if (!/^[0-9]{1,3}$/u.test(value)) return undefined;
      values[key] = Number(value);
    } else {
      values[key] = value;
    }
  }
  const parsed = auditFilterSchema.safeParse(values);
  if (!parsed.success) return undefined;
  const query = new URLSearchParams(
    Object.entries(parsed.data).map(([key, value]) => [key, String(value)]),
  ).toString();
  return url.pathname + (query ? '?' + query : '');
};

export const catalogRoute = (pathname: string): Readonly<Record<string, Operation>> | undefined => {
  if (Object.hasOwn(operationRoutes, pathname)) return operationRoutes[pathname];
  if (pathname.startsWith(adminPaths.sessions + '/') && pathname.endsWith('/terminate')) {
    const id = pathname.slice(adminPaths.sessions.length + 1, -'/terminate'.length);
    if (resourceId.safeParse(id).success) return terminateSession;
  }
  if (pathname === adminPaths.assignments) return assignments;
  if (pathname === adminPaths.accessTargets) return accessTargets;
  if (pathname === adminPaths.effectiveAccess) return accessEffective;
  if (pathname.startsWith(adminPaths.assignments + '/')) {
    const id = pathname.slice(adminPaths.assignments.length + 1);
    return resourceId.safeParse(id).success ? assignmentItem : undefined;
  }
  if (!pathname.startsWith(prefix + '/')) return undefined;
  const [resource, id, action, ...extra] = pathname.slice(prefix.length + 1).split('/');
  if (!resource || !Object.hasOwn(collections, resource) || extra.length) return undefined;
  if (id === undefined) return collections[resource];
  if (!resourceId.safeParse(id).success) return undefined;
  if (action === undefined) return items[resource];
  if (resource !== 'connections' || !Object.hasOwn(connectionActions, action)) return undefined;
  return connectionActions[action];
};

type RequestBody = { kind: 'valid'; body?: string } | { kind: 'invalid' | 'too_large' };

export const readCatalogBody = async (
  request: IncomingMessage,
  schema: z.ZodType | undefined,
  optional = false,
): Promise<RequestBody> => {
  const sizeHeader = request.headers['content-length'];
  const hasBody =
    request.headers['transfer-encoding'] !== undefined ||
    (sizeHeader !== undefined && sizeHeader !== '0');
  if (!schema) return hasBody ? { kind: 'invalid' } : { kind: 'valid' };
  if (optional && !hasBody) return { kind: 'valid' };

  if (sizeHeader !== undefined && Number(sizeHeader) > maxBody) return { kind: 'too_large' };
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? ''))
    return { kind: 'invalid' };

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let input = '';
  try {
    for await (const part of request.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      size += part.byteLength;
      if (size > maxBody) return { kind: 'too_large' };
      input += decoder.decode(part, { stream: true });
    }
    input += decoder.decode();
    const payload = schema.safeParse(JSON.parse(input));
    return payload.success
      ? { kind: 'valid', body: JSON.stringify(payload.data) }
      : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
};

const conflicts = new Set([
  'connection_unconfigured',
  'user_credentials_required',
  'fingerprint_confirmation_required',
  'connection_disabled',
  'folder_not_empty',
  'credential_in_use',
  'incompatible_credentials',
  'conflict',
]);

const unavailable = new Set(['secret_unavailable', 'catalog_unavailable', 'service_unavailable']);

export const catalogError = (status: number, body: unknown): readonly [number, string] => {
  const code =
    typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
      ? body.error
      : '';
  if (status === 400) return [400, code === 'incompatible_credentials' ? code : 'invalid_request'];
  if (status === 401) return [401, 'unauthenticated'];
  if (status === 403) return [403, 'forbidden'];
  if (status === 404) return [404, 'not_found'];
  if (status === 409) return [409, conflicts.has(code) ? code : 'conflict'];
  if (status === 413) return [413, 'payload_too_large'];
  return [503, unavailable.has(code) ? code : 'catalog_unavailable'];
};

export const emptyCatalogResponse = (response: ServerResponse) => response.writeHead(204).end();
