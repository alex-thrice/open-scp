import {
  catalogCheckResultSchema,
  type CatalogCheckResult,
  type CatalogConnection,
  type CatalogCredentialSecret,
} from '../shared/admin-catalog';

interface CatalogCheckRequest {
  connection: CatalogConnection;
  credential: CatalogCredentialSecret;
}

export type CatalogCheckGateway = (
  request: CatalogCheckRequest,
  userAuthorization: string,
) => Promise<CatalogCheckResult>;

const readResult = async (response: Response) => {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty gateway response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      length += item.value.byteLength;
      if (length > 4096) throw new Error('Oversize gateway response');
      chunks.push(item.value);
    }
    return catalogCheckResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally {
    await reader.cancel();
  }
};

export const createCatalogCheckGateway = (
  endpoint: string | undefined,
  serviceToken: string | undefined,
  transport: typeof fetch = globalThis.fetch,
): CatalogCheckGateway | undefined => {
  if (endpoint === undefined && serviceToken === undefined) return undefined;
  const url = URL.parse(endpoint ?? '');
  if (
    !url ||
    !endpoint ||
    endpoint.length > 2048 ||
    !/^https:\/\/[^/]/iu.test(endpoint) ||
    /[\s\\?#]/u.test(endpoint) ||
    url.username ||
    url.password ||
    url.pathname === '/' ||
    !serviceToken ||
    !/^[A-Za-z0-9_-]{43,256}$/u.test(serviceToken)
  ) {
    throw new Error('Invalid Admin connection check gateway configuration');
  }

  return async (request, userAuthorization) => {
    try {
      const response = await transport(url.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Authorization: userAuthorization,
          'X-OpenSCP-Service-Token': serviceToken,
        },
        body: JSON.stringify({ version: 1, maxDurationMs: 7000, ...request }),
      });
      if (
        response.status !== 200 ||
        !/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')
      ) {
        await response.body?.cancel();
        throw new Error();
      }
      return await readResult(response);
    } catch {
      throw new Error('Connection check gateway is unavailable');
    }
  };
};
