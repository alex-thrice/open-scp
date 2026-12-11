import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { i18n } from '@renderer/i18n';
import type { ProviderCapabilities } from '@shared/providers/provider-capabilities';
import type { TransferSettings } from '@shared/models/transfer-settings';
import type { WebCredentials, WebProfile } from './profiles';
import {
  browserSessionHeaders,
  checkAuthenticationResponse,
  sessionFetch,
  sessionSignal,
} from './browserSession';
import { webPath } from './webPath';

export interface RemoteSession {
  sessionId: string;
  endpoint: string;
  kind: WebProfile['kind'];
  path: string;
  capabilities: ProviderCapabilities & { overwrite: boolean };
}

interface Failure {
  error?: string;
  messageKey?: string;
}

export const errorMessage = (error: unknown) => {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return i18n.t('web.accessDenied');
    if (error.name === 'NotFoundError') return i18n.t('web.missing');
    if (error.name === 'NotSupportedError') return i18n.t('web.unsupported');
    if (error.name === 'InvalidModificationError') return i18n.t('web.conflict');
  }
  return error instanceof Error && !(error instanceof TypeError)
    ? error.message
    : i18n.t('web.failed');
};

export const serverError = (failure: Failure | null) => {
  if (failure?.error === 'session_expired') return new Error(i18n.t('web.expired'));
  if (failure?.error === 'host_key_changed')
    return Object.assign(new Error(i18n.t('errors.security.hostKeyChanged')), {
      code: failure.error,
    });
  return new Error(
    failure?.messageKey && i18n.exists(failure.messageKey)
      ? i18n.t(failure.messageKey)
      : i18n.t('web.failed'),
  );
};

export const sessionHeaders = (sessionId?: string): Record<string, string> => ({
  'X-OpenSCP': '1',
  ...browserSessionHeaders(),
  ...(sessionId && { 'X-OpenSCP-Session': sessionId }),
});

const request = async (
  action: string,
  sessionId?: string,
  body?: unknown,
  signal?: AbortSignal,
) => {
  const response = await sessionFetch('/api/remote/' + action, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...sessionHeaders(sessionId),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(signal && { signal }),
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw serverError(await response.json().catch(() => null));
  return response;
};

export const fingerprint = async (
  host: string,
  port: number,
  signal: AbortSignal,
  kind: 'sftp' | 'scp' = 'sftp',
): Promise<string> => {
  const response = await request('fingerprint', undefined, { host, port, kind }, signal);
  return (await response.json()).fingerprint;
};

export const connect = async (
  profile: WebProfile,
  credentials: WebCredentials,
  fingerprint: string | undefined,
  signal: AbortSignal,
  transferSettings?: TransferSettings,
): Promise<RemoteSession> => {
  const target = Object.fromEntries(
    Object.entries(profile).filter(([key]) => !['id', 'group', 'name'].includes(key)),
  );
  const response = await request(
    'connect',
    undefined,
    {
      ...target,
      ...credentials,
      fingerprint,
      ...(profile.kind === 'sftp' && { transferSettings }),
    },
    signal,
  );
  return response.json();
};

export const disconnect = (id: string) => request('disconnect', id, {});
export const saveInBrowser = async (id: string, entry: LocalDirectoryEntry) => {
  const response = await request('save', id, { path: entry.path });
  const { ticket } = await response.json();
  const link = document.createElement('a');
  link.href = webPath('/api/remote/file?' + new URLSearchParams({ ticket }));
  link.download = entry.name;
  link.click();
};

export const remoteAction = (
  id: string,
  action: 'mkdir' | 'rename' | 'delete',
  path: string,
  destination?: string,
  recursive?: boolean,
  signal?: AbortSignal,
) => request(action, id, { path, destination, recursive }, signal);

export const copyRemote = async (
  id: string,
  path: string,
  destinationSessionId: string,
  destination: string,
  overwrite: boolean,
  expectedSize: bigint,
  signal: AbortSignal,
  onProgress: (bytes: bigint) => void,
) => {
  const operationId = crypto.randomUUID();
  const controller = new AbortController();
  const polling = AbortSignal.any([signal, controller.signal]);
  let pending = false;
  let previousBytes = 0n;
  const timer = setInterval(() => {
    if (pending || polling.aborted) return;
    pending = true;
    void request('progress?' + new URLSearchParams({ id: operationId }), id, undefined, polling)
      .then(async (response) => {
        const { bytes }: { bytes: string } = await response.json();
        const current = BigInt(bytes);
        if (!polling.aborted && current > previousBytes && current <= expectedSize) {
          previousBytes = current;
          onProgress(current);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pending = false;
      });
  }, 400);
  try {
    await request(
      'copy',
      id,
      {
        path,
        destinationSessionId,
        destination,
        overwrite,
        expectedSize: String(expectedSize),
        operationId,
      },
      signal,
    );
  } finally {
    controller.abort();
    clearInterval(timer);
  }
};

export const childPath = (directory: string, name: string) =>
  directory.replace(/\/+$/u, '') + '/' + name;

export const listRemote = async (
  id: string,
  path: string,
  signal?: AbortSignal,
): Promise<LocalDirectoryEntry[]> => {
  const response = await request('list?' + new URLSearchParams({ path }), id, undefined, signal);
  const { entries }: { entries: (Omit<LocalDirectoryEntry, 'size'> & { size: string })[] } =
    await response.json();
  return entries.map((entry) => ({
    ...entry,
    size: BigInt(entry.size),
  }));
};

export const download = async (id: string, path: string, signal: AbortSignal) => {
  const response = await request(
    'download?' + new URLSearchParams({ path }),
    id,
    undefined,
    signal,
  );
  if (!response.body) throw serverError(null);
  return response.body;
};

export const upload = (
  id: string,
  path: string,
  file: File,
  overwrite: boolean,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) =>
  new Promise<void>((resolve, reject) => {
    const transferSignal = sessionSignal(signal) ?? signal;
    transferSignal.throwIfAborted();
    const transfer = new XMLHttpRequest();
    transfer.open(
      'PUT',
      webPath(
        '/api/remote/upload?' +
          new URLSearchParams({
            path,
            overwrite: String(overwrite),
            expectedSize: String(file.size),
          }),
      ),
    );
    for (const [key, value] of Object.entries(sessionHeaders(id)))
      transfer.setRequestHeader(key, value);
    transfer.responseType = 'json';
    transfer.upload.onprogress = (event) => progress(event.loaded);
    transfer.onload = () => {
      checkAuthenticationResponse(
        transfer.status,
        transfer.getResponseHeader('X-OpenSCP-Auth-Required'),
      );
      if (transfer.status === 200) resolve();
      else reject(serverError(transfer.response));
    };
    transfer.onerror = () => reject(serverError(null));
    transfer.onabort = () => reject(transferSignal.reason);
    const abort = () => transfer.abort();
    transferSignal.addEventListener('abort', abort, { once: true });
    transfer.onloadend = () => transferSignal.removeEventListener('abort', abort);
    transfer.send(file);
  });
