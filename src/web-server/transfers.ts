import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import type { ProviderPath } from '@shared/models/provider-path';
import type { FileSystemProvider } from '@shared/providers/file-system-provider';
import { ProviderError, providerErrorCodes } from '@shared/providers/provider-error';
import { ApplicationError } from '../main/ipc/application-error';
import { displayPath, remoteEndpoint, remotePath, type RemoteProvider } from './providers';

export const byteCount = z
  .string()
  .regex(/^\d{1,20}$/u)
  .transform(BigInt);

const verified = (
  source: ReadableStream<Uint8Array>,
  size: bigint,
  request?: IncomingMessage,
  progress?: (bytes: bigint) => void,
) => {
  let received = 0n;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += BigInt(chunk.byteLength);
        if (received > size) throw new ApplicationError(codes.providerIoError);
        controller.enqueue(chunk);
        progress?.(received);
      },
      flush() {
        if (received !== size || (request && !request.complete))
          throw new ApplicationError(codes.providerIoError);
      },
    }),
    // При отказе записи HTTP-сокет нужен для ответа с причиной ошибки.
    { preventCancel: request !== undefined },
  );
};

const readFile = async (
  provider: FileSystemProvider,
  path: ProviderPath,
  signal: AbortSignal,
  expectedSize?: bigint,
  progress?: (bytes: bigint) => void,
) => {
  const file = await provider.stat(path, { signal });
  if (file.kind !== 'file') throw new ApplicationError(codes.providerUnsupported);
  if (expectedSize !== undefined && expectedSize !== file.size)
    throw new ApplicationError(codes.providerIoError);
  const stream = await provider.openRead(path, {
    signal,
    ...(file.versionTag && { versionTag: file.versionTag }),
  });
  return verified(stream, file.size, undefined, progress);
};

export const download = async (
  provider: RemoteProvider,
  path: ProviderPath,
  response: ServerResponse,
  signal: AbortSignal,
  attachment: boolean,
  progress?: (bytes: bigint) => void,
) => {
  const stream = await readFile(provider, path, signal);
  if (attachment) {
    const name = encodeURIComponent(posix.basename(displayPath(path))).replace(
      /['()*]/gu,
      (character) => '%' + character.charCodeAt(0).toString(16),
    );
    response.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + name);
  }
  response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  const sink = Writable.toWeb(response);
  if (!progress) {
    await stream.pipeTo(sink, { signal });
    return;
  }
  const writer = sink.getWriter();
  let bytes = 0n;
  try {
    await stream.pipeTo(
      new WritableStream<Uint8Array>({
        async write(chunk) {
          await writer.write(chunk);
          bytes += BigInt(chunk.byteLength);
          progress(bytes);
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      }),
      { signal },
    );
  } finally {
    writer.releaseLock();
  }
};

const removeStagedFile = async (provider: RemoteProvider, target: ProviderPath) => {
  // basic-ftp при отмене закрывает управляющее соединение.
  if (provider.kind === 'ftp' && provider.connectionState !== 'connected')
    await provider.connect().catch(() => undefined);
  // WebDAV может вернуть 404 на проверку до того, как сервер обработает обрыв PUT и сохранит часть.
  for (const wait of [0, 25, 100]) {
    if (wait) await delay(wait);
    try {
      await provider.delete(target, { recursive: false });
      return;
    } catch (error) {
      if (
        provider.kind !== 'webdav' ||
        !(error instanceof ProviderError) ||
        error.code !== providerErrorCodes.notFound
      )
        return;
    }
  }
};

const writeFile = async (
  provider: RemoteProvider,
  destination: ProviderPath,
  source: ReadableStream<Uint8Array>,
  expectedSize: bigint,
  overwrite: boolean,
  signal: AbortSignal,
) => {
  const path = displayPath(destination);
  if (path.endsWith('/')) throw new ApplicationError(codes.providerInvalidPath);
  if (overwrite && provider.kind === 'ftp') throw new ApplicationError(codes.providerUnsupported);
  // SCP публикует файл из своего временного каталога. S3 завершает загрузку условным запросом.
  const staged = provider.kind !== 'scp' && provider.kind !== 's3';
  const prefix = provider.kind === 'ftp' ? 'openscp' : '.openscp';
  const target = staged
    ? remotePath(provider, posix.join(posix.dirname(path), `${prefix}-${randomUUID()}.part`))
    : destination;
  signal.throwIfAborted();
  // При отмене во время открытия SFTP нужно дождаться дескриптора и закрыть его.
  const writer = await provider.openWrite(target, {
    expectedSize,
    overwrite: !staged && overwrite,
    ...(provider.kind !== 'sftp' && { signal }),
  });
  try {
    await source.pipeTo(writer, { signal });
    if (!staged) return;
    signal.throwIfAborted();
    const file = await provider.stat(target, { signal });
    if (file.kind !== 'file' || file.size !== expectedSize)
      throw new ApplicationError(codes.providerIoError);
    signal.throwIfAborted();
    await provider.rename(target, destination, { overwrite, signal });
  } catch (error) {
    if (staged) await removeStagedFile(provider, target);
    throw error;
  }
};

export const upload = async (
  provider: RemoteProvider,
  destination: ProviderPath,
  request: IncomingMessage,
  url: URL,
  signal: AbortSignal,
  progress?: (bytes: bigint) => void,
) => {
  const length = request.headers['content-length'];
  const size = byteCount.parse(url.searchParams.get('expectedSize') ?? length);
  if (length !== undefined && BigInt(length) !== size)
    throw new ApplicationError(codes.providerIoError);
  const overwrite =
    z.enum(['true', 'false']).parse(url.searchParams.get('overwrite') ?? 'false') === 'true';
  const stream = Readable.toWeb(request, {
    strategy: { highWaterMark: 65536, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>;
  const source = verified(stream, size, request, progress);
  try {
    await writeFile(provider, destination, source, size, overwrite, signal);
  } finally {
    await source.cancel().catch(() => undefined);
  }
};

export const copyFile = async (
  source: RemoteProvider,
  sourcePath: ProviderPath,
  target: RemoteProvider,
  destination: ProviderPath,
  expectedSize: bigint,
  overwrite: boolean,
  signal: AbortSignal,
  progress?: (bytes: bigint) => void,
) => {
  if (
    remoteEndpoint(source) === remoteEndpoint(target) &&
    displayPath(sourcePath) === displayPath(destination)
  )
    throw new ApplicationError(codes.providerInvalidPath);
  if (overwrite && target.kind === 'ftp') throw new ApplicationError(codes.providerUnsupported);
  const stream = await readFile(source, sourcePath, signal, expectedSize, progress);
  try {
    await writeFile(target, destination, stream, expectedSize, overwrite, signal);
  } finally {
    await stream.cancel().catch(() => undefined);
  }
};
