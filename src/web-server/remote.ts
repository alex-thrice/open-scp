import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import type { ProviderPath } from '@shared/models/provider-path';
import { ApplicationError, serializeApplicationError } from '../main/ipc/application-error';
import {
  closeProvider,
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

interface Session {
  id: string;
  provider: RemoteProvider;
  active: Set<AbortController>;
  progress: Map<string, bigint>;
  terminal?: WebTerminal;
  lastUsed: number;
}

const sessions = new Map<string, Session>();
const idleTimeout = 15 * 60 * 1000;

// Штатная загрузка браузера не позволяет добавить заголовок с идентификатором сессии.
const downloads = new Map<string, { sessionId: string; path: ProviderPath; expires: number }>();
export const isBrowserDownload = (request: IncomingMessage, url: URL) =>
  request.method === 'GET' && ['/api/sftp/file', '/api/remote/file'].includes(url.pathname);

const disconnect = (session: Session) => {
  sessions.delete(session.id);
  session.terminal?.close();
  for (const [ticket, download] of downloads) {
    if (download.sessionId === session.id) downloads.delete(ticket);
  }
  for (const operation of session.active) operation.abort();
  if (!session.active.size) void closeProvider(session.provider);
};

const expired = (session: Session) =>
  !session.active.size && Date.now() - session.lastUsed >= idleTimeout;

setInterval(() => {
  for (const [ticket, download] of downloads) {
    if (download.expires <= Date.now()) downloads.delete(ticket);
  }
  for (const session of sessions.values()) {
    if (expired(session)) disconnect(session);
  }
}, 30000).unref();

const requireSession = (id: unknown) => {
  const session = typeof id === 'string' ? sessions.get(id) : undefined;
  if (!session) throw new ApplicationError(codes.providerNotConnected);
  if (session.provider.connectionState !== 'connected' || expired(session)) {
    disconnect(session);
    throw new ApplicationError(codes.providerNotConnected);
  }
  return session;
};

const useSession = async (
  session: Session,
  controller: AbortController,
  task: () => Promise<void>,
) => {
  // basic-ftp выполняет только одну команду на управляющем соединении.
  if (session.active.size && session.provider.kind === 'ftp')
    throw new ApplicationError(codes.providerRateLimited);
  session.active.add(controller);
  try {
    await task();
  } finally {
    session.active.delete(controller);
    session.lastUsed = Date.now();
    if (!sessions.has(session.id) && !session.active.size) await closeProvider(session.provider);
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

const connect = async (body: unknown, response: ServerResponse, signal: AbortSignal) => {
  const { provider, path } = createProvider(body);
  const cancel = () => void provider.disconnect();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await provider.connect({ signal });
    signal.throwIfAborted();
    const endpoint = remoteEndpoint(provider);
    const sessionId = randomUUID();
    sessions.set(sessionId, {
      id: sessionId,
      provider,
      active: new Set(),
      progress: new Map(),
      lastUsed: Date.now(),
    });
    reply(response, {
      sessionId,
      path,
      endpoint,
      kind: provider.kind,
      capabilities: { ...provider.capabilities, overwrite: provider.kind !== 'ftp' },
    });
  } catch (error) {
    await closeProvider(provider);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
};

const check = (
  provider: RemoteProvider,
  capability: 'read' | 'write' | 'createDirectory' | 'rename' | 'delete',
) => {
  if (!provider.capabilities[capability]) throw new ApplicationError(codes.providerUnsupported);
};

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
      signal.throwIfAborted();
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
  const queryPath = () => remotePath(provider, url.searchParams.get('path'));
  switch (action) {
    case 'GET list': {
      check(provider, 'read');
      const entries = await provider.list(queryPath(), { signal });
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
      const path = remotePath(provider, body.path);
      const entry = await provider.stat(path, { signal });
      if (entry.kind !== 'file') throw new ApplicationError(codes.providerInvalidPath);
      const ticket = randomUUID();
      downloads.set(ticket, { sessionId: session.id, path, expires: Date.now() + 30000 });
      reply(response, { ticket });
      return;
    }
    case 'GET download':
      check(provider, 'read');
      return download(provider, queryPath(), response, signal, false);
    case 'PUT upload':
      check(provider, 'write');
      await upload(provider, queryPath(), request, url, signal);
      break;
    case 'POST copy': {
      check(provider, 'read');
      const body = copySchema.parse(await readJson(request));
      const target = requireSession(body.destinationSessionId);
      check(target.provider, 'write');
      const { operationId } = body;
      if (operationId && session.progress.has(operationId))
        throw new ApplicationError(codes.providerConflict);
      if (operationId) session.progress.set(operationId, 0n);
      const copy = () =>
        copyFile(
          provider,
          remotePath(provider, body.path),
          target.provider,
          remotePath(target.provider, body.destination),
          body.expectedSize,
          body.overwrite,
          signal,
          operationId ? (bytes) => session.progress.set(operationId, bytes) : undefined,
        );
      try {
        if (target === session) {
          if (provider.kind === 'ftp') throw new ApplicationError(codes.providerUnsupported);
          await copy();
        } else await useSession(target, controller, copy);
      } finally {
        if (operationId) session.progress.delete(operationId);
      }
      break;
    }
    case 'POST mkdir': {
      check(provider, 'createDirectory');
      const { path } = actionSchema.parse(await readJson(request));
      await provider.createDirectory(remotePath(provider, path), { signal });
      break;
    }
    case 'POST rename': {
      check(provider, 'rename');
      const { path, destination } = renameSchema.parse(await readJson(request));
      await provider.rename(remotePath(provider, path), remotePath(provider, destination), {
        signal,
      });
      break;
    }
    case 'POST delete': {
      check(provider, 'delete');
      const { path, recursive } = deleteSchema.parse(await readJson(request));
      await provider.delete(remotePath(provider, path), { recursive, signal });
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
): Promise<void> => {
  response.setHeader('Cache-Control', 'no-store');
  const controller = new AbortController();
  response.once('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  try {
    const action = request.method + ' ' + url.pathname.replace(/^\/api\/(sftp|remote)\//u, '');
    if (action === 'POST fingerprint') {
      const fingerprint = await readFingerprint(await readJson(request), controller.signal);
      reply(response, { fingerprint });
      return;
    }
    if (action === 'POST connect') {
      await connect(await readJson(request), response, controller.signal);
      return;
    }
    if (isBrowserDownload(request, url)) {
      const key = url.searchParams.get('ticket') ?? '';
      const ticket = downloads.get(key);
      downloads.delete(key);
      if (!ticket || ticket.expires <= Date.now())
        throw new ApplicationError(codes.providerNotConnected);
      const session = requireSession(ticket.sessionId);
      await useSession(session, controller, () =>
        download(session.provider, ticket.path, response, controller.signal, true),
      );
      return;
    }
    const session = requireSession(request.headers['x-openscp-session']);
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
    await useSession(session, controller, () =>
      runOperation(session, request, response, url, action, controller),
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
    if (!request.complete) request.resume();
  }
};
