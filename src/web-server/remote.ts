import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import type { CatalogCredentialSecret } from '@shared/admin-catalog';
import type { EnterpriseResolved } from '@shared/enterprise-catalog';
import type {
  FileAuditAction,
  FileAuditOutcome,
  SessionCloseReason,
} from '@shared/enterprise-operations';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import type { ProviderPath } from '@shared/models/provider-path';
import { ApplicationError, serializeApplicationError } from '../main/ipc/application-error';
import { EnterpriseAdminError } from './enterprise-admin';
import type {
  CorporateSessionContext,
  CorporateSessionLease,
  EnterpriseLifecycle,
} from './enterprise-lifecycle';
import type { CorporateFileAuditor, FileAuditSide } from './file-audit';
import {
  closeProvider,
  createCorporateProvider,
  createProvider,
  displayPath,
  readFingerprint,
  remoteEndpoint,
  remotePath,
  type RemoteProvider,
} from './providers';
import { TerminalClosed, terminalOptions, terminalSize, WebTerminal } from './terminal';
import { byteCount, copyFile, download, upload } from './transfers';

const actionSchema = z.strictObject({ path: absoluteRemotePathSchema });
const deleteSchema = actionSchema.extend({ recursive: z.boolean().default(false) });
const renameSchema = actionSchema.extend({ destination: absoluteRemotePathSchema });
const copySchema = renameSchema.extend({
  destinationSessionId: z.uuid(),
  operationId: z.uuid().optional(),
  expectedSize: byteCount,
  overwrite: z.boolean().default(false),
});

export interface RemoteOwner {
  readonly signal: AbortSignal;
  readonly publicGuest?: true;
}

interface Session {
  id: string;
  owner: RemoteOwner | undefined;
  provider: RemoteProvider;
  releaseGuestConnection?: () => void;
  corporateBucket?: string;
  lease?: CorporateSessionLease;
  fileAuditor?: CorporateFileAuditor;
  stopAuditing?: () => void;
  closeDeadline?: NodeJS.Timeout;
  active: Set<AbortController>;
  transfers: Set<AbortController>;
  progress: Map<string, bigint>;
  terminal?: WebTerminal;
  lastUsed: number;
}

const sessions = new Map<string, Session>();
const ownerSessions = new WeakMap<RemoteOwner, Set<Session>>();
const idleTimeout = 15 * 60 * 1000;
const maxGuestConnectionsPerOwner = 4;
const maxGuestConnections = 64;

// Резерв действует с начала подключения до завершения отключения провайдера.
const guestConnections = new Set<symbol>();
const guestConnectionsByOwner = new WeakMap<RemoteOwner, Set<symbol>>();

const reserveGuestConnection = (owner: RemoteOwner) => {
  const owned = guestConnectionsByOwner.get(owner) ?? new Set<symbol>();
  if (owned.size >= maxGuestConnectionsPerOwner || guestConnections.size >= maxGuestConnections)
    throw new ApplicationError(codes.providerRateLimited);
  const reservation = Symbol();
  owned.add(reservation);
  guestConnections.add(reservation);
  guestConnectionsByOwner.set(owner, owned);
  return () => {
    owned.delete(reservation);
    guestConnections.delete(reservation);
  };
};

// Штатная загрузка браузера не позволяет добавить заголовок с идентификатором сессии.
const downloads = new Map<string, { sessionId: string; path: ProviderPath; expires: number }>();
export const isBrowserDownload = (request: IncomingMessage, url: URL) =>
  request.method === 'GET' && ['/api/sftp/file', '/api/remote/file'].includes(url.pathname);

const closeSessionProvider = async (session: Session) => {
  clearTimeout(session.closeDeadline);
  try {
    await closeProvider(session.provider);
  } finally {
    session.releaseGuestConnection?.();
  }
};

const disconnect = (session: Session, reason: SessionCloseReason = 'closed') => {
  if (!sessions.delete(session.id)) return;
  session.lease?.stop(reason);
  session.stopAuditing?.();
  if (session.owner) ownerSessions.get(session.owner)?.delete(session);
  session.terminal?.close();
  for (const [ticket, download] of downloads) {
    if (download.sessionId === session.id) downloads.delete(ticket);
  }
  for (const operation of session.active) operation.abort();
  if (!session.active.size) {
    void closeSessionProvider(session).catch(() => undefined);
  } else if (session.lease) {
    // Перед принудительным обрывом даём отменённым передачам очистить временные файлы.
    session.closeDeadline = setTimeout(
      () => void session.provider.disconnect().catch(() => undefined),
      2000,
    ).unref();
  }
};

const register = (session: Session) => {
  sessions.set(session.id, session);
  const { owner } = session;
  if (!owner) return;
  let owned = ownerSessions.get(owner);
  if (!owned) {
    const group = new Set<Session>();
    ownerSessions.set(owner, group);
    owner.signal.addEventListener(
      'abort',
      () => {
        const reason = owner.signal.reason === 'logout' ? 'logout' : 'expired';
        for (const active of group) disconnect(active, reason);
        ownerSessions.delete(owner);
      },
      { once: true },
    );
    owned = group;
  }
  owned.add(session);
};

const expired = (session: Session) =>
  !session.active.size && Date.now() - session.lastUsed >= idleTimeout;

setInterval(() => {
  for (const [ticket, download] of downloads) {
    if (download.expires <= Date.now()) downloads.delete(ticket);
  }
  for (const session of sessions.values()) {
    if (expired(session)) disconnect(session, 'expired');
    else if (session.provider.connectionState !== 'connected') disconnect(session, 'lost');
  }
}, 30000).unref();

const requireSession = (id: unknown, owner: RemoteOwner | undefined) => {
  const session = typeof id === 'string' ? sessions.get(id) : undefined;
  if (!session || session.owner !== owner || owner?.signal.aborted)
    throw new ApplicationError(codes.providerNotConnected);
  if (session.lease && !session.lease.check())
    throw new ApplicationError(codes.providerNotConnected);
  if (session.provider.connectionState !== 'connected' || expired(session)) {
    disconnect(session, session.provider.connectionState === 'connected' ? 'expired' : 'lost');
    throw new ApplicationError(codes.providerNotConnected);
  }
  return session;
};

const useSession = async (
  session: Session,
  controller: AbortController,
  task: () => Promise<void>,
  transfer = false,
) => {
  if (session.lease && !session.lease.check())
    throw new ApplicationError(codes.providerNotConnected);
  // basic-ftp выполняет только одну команду на управляющем соединении.
  if (session.active.size && session.provider.kind === 'ftp')
    throw new ApplicationError(codes.providerRateLimited);
  session.active.add(controller);
  if (transfer) session.transfers.add(controller);
  try {
    await task();
  } finally {
    session.active.delete(controller);
    if (transfer) session.transfers.delete(controller);
    session.lastUsed = Date.now();
    if (!sessions.has(session.id) && !session.active.size) await closeSessionProvider(session);
  }
};

const readBody = async (request: IncomingMessage, limit: number) => {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw new ApplicationError(codes.invalidIpcPayload);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const readJson = async (request: IncomingMessage): Promise<unknown> =>
  JSON.parse((await readBody(request, 256 * 1024)).toString('utf8'));

const reply = (response: ServerResponse, data: unknown, status = 200) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
};

const connect = async (
  create: () => { provider: RemoteProvider; path: string },
  response: ServerResponse,
  signal: AbortSignal,
  owner: RemoteOwner | undefined,
  corporate?: { id: string; tracking?: CorporateTracking },
) => {
  signal.throwIfAborted();
  const releaseGuestConnection = owner?.publicGuest ? reserveGuestConnection(owner) : undefined;
  let provider: RemoteProvider | undefined;
  let session: Session | undefined;
  let registered = false;
  const cancel = () => void provider?.disconnect().catch(() => undefined);
  try {
    const created = create();
    provider = created.provider;
    signal.addEventListener('abort', cancel, { once: true });
    await provider.connect({ signal });
    signal.throwIfAborted();
    const endpoint = corporate ? 'enterprise:' + corporate.id : remoteEndpoint(provider);
    const corporateBucket =
      corporate && provider.kind === 's3' ? provider.profile.bucket : undefined;
    const sessionId = randomUUID();
    session = {
      id: sessionId,
      owner,
      provider,
      ...(releaseGuestConnection && { releaseGuestConnection }),
      ...(corporateBucket && { corporateBucket }),
      active: new Set(),
      transfers: new Set(),
      progress: new Map(),
      lastUsed: Date.now(),
    };
    if (corporate?.tracking) {
      const current = session;
      current.lease = await corporate.tracking.lifecycle.start({
        connectionId: corporate.id,
        user: corporate.tracking.user,
        signal,
        initialAuthorization: corporate.tracking.authorization,
        authorize: corporate.tracking.authorize,
        telemetry: () => {
          const audit = current.fileAuditor?.stats();
          return {
            terminalOpen: current.terminal?.isOpen ?? false,
            transferCount: Math.min(current.transfers.size, 1000),
            ...(audit ? { fileAuditAvailable: audit.available, fileAuditLost: audit.lost } : {}),
            ...(audit?.revision ? { fileAuditRevision: audit.revision } : {}),
          };
        },
        revoke: (reason) => disconnect(current, reason),
      });
      signal.throwIfAborted();
      if (!current.lease.check()) throw new EnterpriseAdminError(503);
      if (corporate.tracking.fileAuditor) {
        current.fileAuditor = corporate.tracking.fileAuditor;
        current.stopAuditing = current.fileAuditor.trackSource(
          current.lease.context.id,
          current.lease.authorize,
        );
      }
    }
    register(session);
    registered = true;
    reply(response, {
      sessionId,
      path: created.path,
      endpoint,
      kind: provider.kind,
      capabilities: { ...provider.capabilities, overwrite: provider.kind !== 'ftp' },
    });
  } catch (error) {
    if (session && registered) disconnect(session, 'lost');
    else {
      session?.lease?.stop(signal.aborted ? 'closed' : 'lost');
      session?.stopAuditing?.();
      if (provider) await closeProvider(provider).catch(() => undefined);
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!registered) releaseGuestConnection?.();
  }
};

export interface CorporateTracking {
  lifecycle: EnterpriseLifecycle;
  fileAuditor?: CorporateFileAuditor;
  user: CorporateSessionContext['user'];
  authorization: string;
  authorize: () => Promise<string | undefined>;
}

// Заголовки входящего HTTP-запроса и секреты подключения в контекст сеанса не входят.
export const connectEnterprise = (
  connection: EnterpriseResolved['connection'],
  credential: CatalogCredentialSecret,
  response: ServerResponse,
  signal: AbortSignal,
  owner: RemoteOwner,
  tracking?: CorporateTracking,
) =>
  connect(() => createCorporateProvider(connection.target, credential), response, signal, owner, {
    id: connection.id,
    ...(tracking && { tracking }),
  });

const sessionPath = (session: Session, value: unknown): ProviderPath => {
  const path = remotePath(session.provider, value);
  if (
    session.corporateBucket &&
    (path.provider !== 's3' || path.bucket !== session.corporateBucket)
  )
    throw new ApplicationError(codes.providerAccessDenied);
  return path;
};

const check = (
  provider: RemoteProvider,
  capability: 'read' | 'write' | 'createDirectory' | 'rename' | 'delete',
) => {
  if (!provider.capabilities[capability]) throw new ApplicationError(codes.providerUnsupported);
};

const ensureLive = (session: Session, signal: AbortSignal) => {
  signal.throwIfAborted();
  if (session.lease && !session.lease.check())
    throw new ApplicationError(codes.providerNotConnected);
};

const auditSide = (
  session: Session,
  side: FileAuditSide['side'],
  source?: ProviderPath,
  target?: ProviderPath,
  action?: FileAuditAction,
): FileAuditSide | undefined => {
  if (!session.lease || !session.fileAuditor) return undefined;
  const { id, connectionId, user } = session.lease.context;
  return {
    context: { sessionId: id, connectionId, user },
    side,
    ...(source ? { sourcePath: displayPath(source) } : {}),
    ...(target ? { targetPath: displayPath(target) } : {}),
    ...(action ? { action } : {}),
  };
};

const audited = async <Result>(
  session: Session,
  action: FileAuditAction,
  sides: readonly (FileAuditSide | undefined)[],
  signal: AbortSignal,
  task: (progress?: (bytes: bigint) => void) => Promise<Result>,
): Promise<Result> => {
  const corporateSides = sides.filter((side) => side !== undefined);
  if (!session.fileAuditor || !session.lease || corporateSides.length === 0) return task();
  const startedAt = new Date().toISOString();
  let outcome: FileAuditOutcome = 'success';
  let errorCode: string | null = null;
  let sizeBytes: number | null = null;
  try {
    return await task((bytes) => {
      sizeBytes = bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
    });
  } catch (error) {
    errorCode = serializeApplicationError(error).code;
    outcome = signal.aborted || errorCode === codes.providerCancelled ? 'cancelled' : 'error';
    throw error;
  } finally {
    session.fileAuditor.record(
      { action, startedAt, outcome, errorCode, sizeBytes, sides: corporateSides },
      session.lease.authorize,
    );
  }
};

const auditedDownload = (
  session: Session,
  path: ProviderPath,
  response: ServerResponse,
  signal: AbortSignal,
  attachment: boolean,
) =>
  audited(session, 'download', [auditSide(session, 'source', path)], signal, (progress) => {
    progress?.(0n);
    return download(session.provider, path, response, signal, attachment, progress);
  });

const runOperation = async (
  session: Session,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  action: string,
  controller: AbortController,
) => {
  const { provider } = session;
  const { signal } = controller;
  if (url.pathname.startsWith('/api/remote/terminal/')) {
    if (provider.kind !== 'sftp') throw new ApplicationError(codes.providerUnsupported);
    if (action === 'POST terminal/open') {
      const options = terminalOptions.parse(await readJson(request));
      ensureLive(session, signal);
      if (session.terminal && !session.terminal.closed)
        throw new ApplicationError(codes.providerConflict);
      const terminal = new WebTerminal();
      session.terminal = terminal;
      await terminal.open(provider.connection, options, signal);
      reply(response, { terminalId: terminal.id });
      return;
    }
    const { terminal } = session;
    if (!terminal || terminal.closed || request.headers['x-openscp-terminal'] !== terminal.id)
      throw new TerminalClosed();
    switch (action) {
      case 'GET terminal/stream':
        return terminal.stream(response, signal);
      case 'POST terminal/input':
        await terminal.input(() => readBody(request, 64 * 1024), signal);
        break;
      case 'POST terminal/resize':
        terminal.resize(terminalSize.parse(await readJson(request)));
        break;
      case 'POST terminal/close':
        terminal.close();
        break;
      default:
        throw new ApplicationError(codes.invalidIpcPayload);
    }
    reply(response, {});
    return;
  }
  const queryPath = () => sessionPath(session, url.searchParams.get('path'));
  switch (action) {
    case 'GET list': {
      check(provider, 'read');
      const path = queryPath();
      const entries = await audited(
        session,
        'list',
        [auditSide(session, 'source', path)],
        signal,
        () => provider.list(path, { signal }),
      );
      reply(response, {
        entries: entries.map(({ name, kind, path, size, modifiedAt, s3Kind }) => ({
          name,
          kind,
          path: displayPath(path),
          size: size.toString(),
          modifiedAt: modifiedAt ?? null,
          s3Kind,
        })),
      });
      return;
    }
    case 'POST save': {
      check(provider, 'read');
      const body = actionSchema.parse(await readJson(request));
      const path = sessionPath(session, body.path);
      ensureLive(session, signal);
      const entry = await provider.stat(path, { signal });
      if (entry.kind !== 'file') throw new ApplicationError(codes.providerInvalidPath);
      signal.throwIfAborted();
      const ticket = randomUUID();
      downloads.set(ticket, { sessionId: session.id, path, expires: Date.now() + 30000 });
      reply(response, { ticket });
      return;
    }
    case 'GET download':
      check(provider, 'read');
      return auditedDownload(session, queryPath(), response, signal, false);
    case 'PUT upload': {
      check(provider, 'write');
      const path = queryPath();
      const auditAction = url.searchParams.get('overwrite') === 'true' ? 'overwrite' : 'upload';
      await audited(
        session,
        auditAction,
        [auditSide(session, 'destination', undefined, path)],
        signal,
        (progress) => {
          progress?.(0n);
          return upload(provider, path, request, url, signal, progress);
        },
      );
      break;
    }
    case 'POST copy': {
      check(provider, 'read');
      const body = copySchema.parse(await readJson(request));
      ensureLive(session, signal);
      const target = requireSession(body.destinationSessionId, session.owner);
      check(target.provider, 'write');
      const { operationId } = body;
      if (operationId && session.progress.has(operationId))
        throw new ApplicationError(codes.providerConflict);
      const from = sessionPath(session, body.path);
      const to = sessionPath(target, body.destination);
      const sameCorporate =
        session.lease && session.lease.context.connectionId === target.lease?.context.connectionId;
      const writtenAction = body.overwrite ? 'overwrite' : 'copy';
      const audit = sameCorporate
        ? [auditSide(session, 'both', from, to, writtenAction)]
        : [
            auditSide(session, 'source', from),
            auditSide(target, 'destination', undefined, to, writtenAction),
          ];
      const auditSession = session.lease ? session : target;
      const copy = () => {
        ensureLive(session, signal);
        ensureLive(target, signal);
        return audited(auditSession, 'copy', audit, signal, (progress) => {
          progress?.(0n);
          return copyFile(
            provider,
            from,
            target.provider,
            to,
            body.expectedSize,
            body.overwrite,
            signal,
            (bytes) => {
              if (operationId) session.progress.set(operationId, bytes);
              progress?.(bytes);
            },
          );
        });
      };
      try {
        if (operationId) session.progress.set(operationId, 0n);
        if (target === session) {
          if (provider.kind === 'ftp') throw new ApplicationError(codes.providerUnsupported);
          await copy();
        } else await useSession(target, controller, copy, true);
      } finally {
        if (operationId) session.progress.delete(operationId);
      }
      break;
    }
    case 'POST mkdir': {
      check(provider, 'createDirectory');
      const { path } = actionSchema.parse(await readJson(request));
      ensureLive(session, signal);
      const target = sessionPath(session, path);
      await audited(
        session,
        'mkdir',
        [auditSide(session, 'destination', undefined, target)],
        signal,
        () => provider.createDirectory(target, { signal }),
      );
      break;
    }
    case 'POST rename': {
      check(provider, 'rename');
      const { path, destination } = renameSchema.parse(await readJson(request));
      ensureLive(session, signal);
      const from = sessionPath(session, path);
      const to = sessionPath(session, destination);
      const fileAction =
        posix.dirname(displayPath(from)) === posix.dirname(displayPath(to)) ? 'rename' : 'move';
      await audited(session, fileAction, [auditSide(session, 'both', from, to)], signal, () =>
        provider.rename(from, to, { signal }),
      );
      break;
    }
    case 'POST delete': {
      check(provider, 'delete');
      const { path, recursive } = deleteSchema.parse(await readJson(request));
      ensureLive(session, signal);
      const source = sessionPath(session, path);
      await audited(session, 'delete', [auditSide(session, 'source', source)], signal, () =>
        provider.delete(source, { recursive, signal }),
      );
      break;
    }
    default:
      throw new ApplicationError(codes.invalidIpcPayload);
  }
  reply(response, {});
};

const failures: Record<string, [number, string]> = {
  [codes.invalidIpcPayload]: [400, 'invalid_request'],
  [codes.providerInvalidPath]: [400, 'invalid_request'],
  [codes.hostKeyChanged]: [409, 'host_key_changed'],
  [codes.authenticationFailed]: [401, 'authentication_failed'],
  [codes.providerNotConnected]: [401, 'session_expired'],
  [codes.providerAccessDenied]: [403, 'permission_denied'],
  [codes.providerNotFound]: [404, 'not_found'],
  [codes.providerConflict]: [409, 'conflict'],
  [codes.providerUnsupported]: [422, 'unsupported'],
  [codes.providerRateLimited]: [429, 'busy'],
  [codes.scpServerUnsupported]: [422, 'unsupported'],
  [codes.webdavEndpointNotFound]: [404, 'not_found'],
  [codes.connectionFailed]: [502, 'connection_failed'],
};

export const handleRemote = async (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  owner?: RemoteOwner,
): Promise<void> => {
  response.setHeader('Cache-Control', 'no-store');
  const controller = new AbortController();
  const signal = owner ? AbortSignal.any([controller.signal, owner.signal]) : controller.signal;
  const closeBody = () => {
    if (!request.complete) request.destroy();
  };
  if (owner) signal.addEventListener('abort', closeBody, { once: true });
  response.once('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  try {
    if (owner?.signal.aborted) throw new ApplicationError(codes.providerNotConnected);
    const action = request.method + ' ' + url.pathname.replace(/^\/api\/(sftp|remote)\//u, '');
    if (action === 'POST fingerprint') {
      const input = await readJson(request);
      signal.throwIfAborted();
      const fingerprint = await readFingerprint(input, signal, owner !== undefined);
      signal.throwIfAborted();
      reply(response, { fingerprint });
      return;
    }
    if (action === 'POST connect') {
      const body = await readJson(request);
      await connect(() => createProvider(body, owner !== undefined), response, signal, owner);
      return;
    }
    if (isBrowserDownload(request, url)) {
      const key = url.searchParams.get('ticket') ?? '';
      const ticket = downloads.get(key);
      if (!ticket || ticket.expires <= Date.now())
        throw new ApplicationError(codes.providerNotConnected);
      const session = requireSession(ticket.sessionId, owner);
      downloads.delete(key);
      await useSession(
        session,
        controller,
        () => auditedDownload(session, ticket.path, response, controller.signal, true),
        true,
      );
      return;
    }
    const session = requireSession(request.headers['x-openscp-session'], owner);
    if (action === 'GET progress') {
      const id = z.uuid().parse(url.searchParams.get('id'));
      reply(response, { bytes: String(session.progress.get(id) ?? 0n) });
      return;
    }
    if (action === 'POST disconnect') {
      disconnect(session);
      reply(response, {});
      return;
    }
    await useSession(
      session,
      controller,
      () => runOperation(session, request, response, url, action, controller),
      ['GET download', 'PUT upload', 'POST copy'].includes(action),
    );
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    if (error instanceof TerminalClosed) {
      const { messageKey } = new ApplicationError(codes.providerNotConnected);
      reply(response, { error: 'terminal_closed', messageKey }, 410);
      return;
    }
    const failure = serializeApplicationError(
      error instanceof z.ZodError || error instanceof SyntaxError
        ? new ApplicationError(codes.invalidIpcPayload)
        : error,
    );
    const [status, code] = failures[failure.code] ?? [502, 'io_error'];
    reply(response, { error: code, messageKey: failure.messageKey }, status);
  } finally {
    signal.removeEventListener('abort', closeBody);
    if (!request.complete) request.resume();
  }
};
