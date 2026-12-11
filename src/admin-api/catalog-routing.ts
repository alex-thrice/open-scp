import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import {
  CatalogError,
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
  type CatalogManager,
} from '../shared/admin-catalog';

const resourceSchema = z.enum(['folders', 'connections', 'credentials']);
const resourceIdSchema = z.uuid();
const routePattern =
  /^\/api\/v1\/admin\/catalog\/(folders|connections|credentials)(?:\/([^/]+)(?:\/(copy|check))?)?$/u;
const defaultMaxPayloadSize = 65536;

interface CatalogRoute {
  resource: z.infer<typeof resourceSchema>;
  resourceId?: string;
  action?: 'copy' | 'check';
  methods: readonly string[];
}

interface CatalogResult {
  status: 200 | 201 | 204;
  body?: unknown;
}

export const parseCatalogRoute = (pathname: string): CatalogRoute | undefined => {
  const match = routePattern.exec(pathname);
  if (!match) return undefined;
  const resourceResult = resourceSchema.safeParse(match[1]);
  if (!resourceResult.success) return undefined;
  const resource = resourceResult.data;
  const resourceId = match[2];
  const action = match[3];
  if (action === 'copy' || action === 'check') {
    if (resource !== 'connections' || resourceId === undefined) return undefined;
    return { resource, resourceId, action, methods: ['POST'] };
  }
  if (resourceId === undefined) {
    return { resource, methods: resource === 'credentials' ? ['GET', 'POST'] : ['POST'] };
  }
  return {
    resource,
    resourceId,
    methods: resource === 'connections' ? ['GET', 'PATCH', 'DELETE'] : ['PATCH', 'DELETE'],
  };
};

export class CatalogPayloadTooLarge extends Error {
  constructor() {
    super('Catalog request payload is too large');
  }
}

const invalidRequest = () => new CatalogError(400, 'invalid_request');

export const hasBody = (request: IncomingMessage) =>
  request.headers['transfer-encoding'] !== undefined ||
  Number(request.headers['content-length'] ?? 0) > 0;

export const parseBody = async <T>(
  request: IncomingMessage,
  schema: z.ZodType<T>,
  allowEmpty = false,
  maxPayloadSize = defaultMaxPayloadSize,
): Promise<T> => {
  const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (Number(request.headers['content-length'] ?? 0) > maxPayloadSize)
    throw new CatalogPayloadTooLarge();
  if ((!allowEmpty || hasBody(request)) && contentType !== 'application/json')
    throw invalidRequest();

  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxPayloadSize) throw new CatalogPayloadTooLarge();
    chunks.push(chunk);
  }

  let parsed: unknown;
  try {
    parsed =
      allowEmpty && size === 0
        ? {}
        : (JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
          ) as unknown);
  } catch {
    throw invalidRequest();
  }
  const validated = schema.safeParse(parsed);
  if (!validated.success) throw invalidRequest();
  return validated.data;
};

const emptyBody = z.strictObject({});

export const runCatalogRoute = async (
  request: IncomingMessage,
  route: CatalogRoute,
  catalog: CatalogManager,
): Promise<CatalogResult> => {
  const method = request.method;
  if ((method === 'GET' || method === 'DELETE') && hasBody(request)) throw invalidRequest();
  if (route.resourceId === undefined) {
    switch (route.resource) {
      case 'folders': {
        const input = await parseBody(request, catalogFolderInputSchema);
        return { status: 201, body: catalogFolderSchema.parse(await catalog.createFolder(input)) };
      }
      case 'connections': {
        const input = await parseBody(request, catalogConnectionCreateSchema);
        return {
          status: 201,
          body: catalogConnectionSchema.parse(await catalog.createConnection(input)),
        };
      }
      case 'credentials': {
        if (method === 'GET') {
          return {
            status: 200,
            body: catalogCredentialListSchema.parse({ items: await catalog.listCredentials() }),
          };
        }
        const input = await parseBody(request, catalogCredentialInputSchema);
        return {
          status: 201,
          body: catalogCredentialSchema.parse(await catalog.createCredential(input)),
        };
      }
    }
  }

  const parsedId = resourceIdSchema.safeParse(route.resourceId);
  if (!parsedId.success) throw invalidRequest();
  const id = parsedId.data;
  if (route.action === 'copy') {
    const input = await parseBody(request, catalogConnectionCopySchema);
    return {
      status: 201,
      body: catalogConnectionSchema.parse(await catalog.copyConnection(id, input)),
    };
  }
  if (route.action === 'check') {
    await parseBody(request, emptyBody, true);
    const authorization = request.headers.authorization;
    if (!authorization || !/^Bearer +[\w.-]+$/iu.test(authorization))
      throw new CatalogError(401, 'unauthenticated');
    return {
      status: 200,
      body: catalogCheckResultSchema.parse(await catalog.checkConnection(id, authorization)),
    };
  }

  switch (route.resource) {
    case 'folders': {
      if (method === 'DELETE') {
        await catalog.deleteFolder(id);
        return { status: 204 };
      }
      const input = await parseBody(request, catalogFolderInputSchema);
      return {
        status: 200,
        body: catalogFolderSchema.parse(await catalog.updateFolder(id, input)),
      };
    }
    case 'connections': {
      if (method === 'DELETE') {
        await catalog.deleteConnection(id);
        return { status: 204 };
      }
      if (method === 'GET') {
        return {
          status: 200,
          body: catalogConnectionSchema.parse(await catalog.getConnection(id)),
        };
      }
      const input = await parseBody(request, catalogConnectionPatchSchema);
      return {
        status: 200,
        body: catalogConnectionSchema.parse(await catalog.updateConnection(id, input)),
      };
    }
    case 'credentials': {
      if (method === 'DELETE') {
        await catalog.deleteCredential(id);
        return { status: 204 };
      }
      const input = await parseBody(request, catalogCredentialPatchSchema);
      return {
        status: 200,
        body: catalogCredentialSchema.parse(await catalog.updateCredential(id, input)),
      };
    }
  }
};
