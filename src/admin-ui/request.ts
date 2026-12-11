import type { z } from 'zod';

const recognizedErrors = new Set([
  'directory_query_too_broad',
  'conflict',
  'folder_not_empty',
  'credential_in_use',
  'incompatible_credentials',
  'fingerprint_confirmation_required',
  'connection_disabled',
  'connection_unconfigured',
  'user_credentials_required',
  'secret_unavailable',
  'catalog_unavailable',
]);

interface RequestOptions {
  version?: string;
  signal?: AbortSignal;
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
}

export type AdminRequest = <Result>(
  path: string,
  schema: z.ZodType<Result>,
  options?: RequestOptions,
) => Promise<Result>;

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('Unexpected HTTP status: ' + status);
  }
}

export const adminUiPath = (path: string) =>
  (document.querySelector<HTMLMetaElement>('meta[name="openscp-path-base"]')?.content ?? '') + path;

export const call: AdminRequest = async (path, schema, options = {}) => {
  const { version, signal, method, body } = options;
  const response = await fetch(adminUiPath(path), {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      'X-OpenSCP': '1',
      ...(version === undefined ? {} : { 'X-OpenSCP-Session-Version': version }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    cache: 'no-store',
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
    ...(method === undefined ? {} : { method }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    if ([400, 409, 503].includes(response.status)) {
      const problem: unknown = await response.json().catch(() => undefined);
      if (
        typeof problem === 'object' &&
        problem !== null &&
        'error' in problem &&
        typeof problem.error === 'string' &&
        recognizedErrors.has(problem.error)
      ) {
        throw new RequestError(response.status, problem.error);
      }
    }
    throw new RequestError(response.status);
  }
  return schema.parse(response.status === 204 ? undefined : await response.json());
};
