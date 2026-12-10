import { useCallback, useEffect, useRef, useState } from 'react';
import {
  enterpriseCatalogSchema,
  enterpriseConnectInputSchema,
  enterpriseCredentialsRequiredSchema,
  type EnterpriseCatalog,
  type EnterpriseConnectCredentials,
  type EnterpriseCredentialPrompt,
} from '@shared/enterprise-catalog';
import { sessionFetch } from './browserSession';
import { sessionHeaders, type RemoteSession } from './api';

const base = '/api/web/enterprise/';
const request = (path: 'catalog' | 'connect', signal: AbortSignal, body?: unknown) =>
  sessionFetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...sessionHeaders(),
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    cache: 'no-store',
    redirect: 'error',
    signal,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export class EnterpriseConnectionError extends Error {
  constructor(
    readonly status: number,
    readonly challenge?: EnterpriseCredentialPrompt,
    readonly code?: 'credentials_not_expected' | 'authentication_failed',
  ) {
    super('Enterprise connection failed');
  }
}

export const connectEnterprise = async (
  connectionId: string,
  signal: AbortSignal,
  credentials?: EnterpriseConnectCredentials,
): Promise<RemoteSession> => {
  const body = enterpriseConnectInputSchema.parse({
    connectionId,
    ...(credentials && { credentials }),
  });
  const response = await request('connect', signal, body);
  if (!response.ok) {
    const status = response.status;
    if (status === 409 || status === 422) {
      const payload: unknown = await response.json().catch(() => undefined);
      if (status === 409) {
        const required = enterpriseCredentialsRequiredSchema.safeParse(payload);
        if (required.success)
          throw new EnterpriseConnectionError(status, required.data.userCredentials);
      }
      if (payload && typeof payload === 'object' && 'error' in payload) {
        if (status === 409 && payload.error === 'credentials_not_expected')
          throw new EnterpriseConnectionError(status, undefined, 'credentials_not_expected');
        if (status === 422 && payload.error === 'authentication_failed')
          throw new EnterpriseConnectionError(status, undefined, 'authentication_failed');
      }
    }
    throw new EnterpriseConnectionError(status);
  }
  return response.json();
};

export type CatalogStatus =
  { kind: 'loading' } | { kind: 'ready'; catalog: EnterpriseCatalog } | { kind: 'unavailable' };

export const useEnterpriseCatalog = (enabled: boolean) => {
  const [status, setStatus] = useState<CatalogStatus>({ kind: 'loading' });
  const highestRevision = useRef(0);
  const pending = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setStatus({ kind: 'loading' });
    try {
      const response = await request(
        'catalog',
        AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      );
      if (!response.ok) throw new Error('Enterprise catalog unavailable');
      const catalog = enterpriseCatalogSchema.parse(await response.json());
      if (controller.signal.aborted) return;
      if (catalog.revision < highestRevision.current) throw new Error('Catalog revision decreased');
      highestRevision.current = catalog.revision;
      setStatus({ kind: 'ready', catalog });
    } catch {
      if (!controller.signal.aborted) setStatus({ kind: 'unavailable' });
    }
  }, [enabled]);

  useEffect(() => {
    void refresh();
    return () => pending.current?.abort();
  }, [refresh]);

  return { status, refresh };
};
