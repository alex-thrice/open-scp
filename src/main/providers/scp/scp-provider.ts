import { posix } from 'node:path';
import type { FileSystemEntry } from '@shared/models/file-system-entry';
import type { ProviderPath } from '@shared/models/provider-path';
import type {
  DeleteOptions,
  FileSystemProvider,
  ProviderOperationOptions,
  RenameOptions,
  WriteOptions,
} from '@shared/providers/file-system-provider';
import { providerErrorCodes, type ProviderOperation } from '@shared/providers/provider-error';
import { scpExit, scpFailure } from './scp-channel';
import { ScpConnection, shellWord } from './scp-connection';

const ack = Buffer.from([0]);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const metadataFormat = "'%f %s %Y'";
const exists = (variable: string) => `[ -e "$${variable}" ] || [ -L "$${variable}" ]`;
const requireEntry = `{ ${exists('target')}; } || exit ${scpExit.notFound}`;
const requireDirectory = `[ -d "$target" ] || exit ${scpExit.notFound}`;

const move = (from: string, overwrite: boolean): string =>
  overwrite
    ? `mv -fT -- ${from} "$target"`
    : `mv -nT -- ${from} "$target" || exit $?; ` +
      `if [ -e ${from} ] || [ -L ${from} ]; then exit ${scpExit.conflict}; fi`;

const pathFor = (path: ProviderPath, operation: ProviderOperation): string => {
  if (path.provider !== 'scp' || !path.path.startsWith('/') || path.path.includes('\0'))
    throw scpFailure(providerErrorCodes.invalidPath, operation);
  return posix.resolve(path.path);
};

const decode = (output: Buffer, operation: ProviderOperation): string => {
  try {
    return decoder.decode(output);
  } catch {
    throw scpFailure(providerErrorCodes.invalidPath, operation);
  }
};

const entry = (path: string, metadata: string, operation: ProviderOperation): FileSystemEntry => {
  const [, mode, size, seconds] = /^([0-9a-f]{1,8}) (\d+) (-?\d+)$/u.exec(metadata) ?? [];
  if (!mode || !size || !seconds) throw scpFailure(providerErrorCodes.ioError, operation);
  const permissions = Number.parseInt(mode, 16);
  const type = permissions & 0o170000;
  const modifiedAt = new Date(Number(seconds) * 1000);
  if (Number.isNaN(modifiedAt.getTime())) throw scpFailure(providerErrorCodes.ioError, operation);
  return {
    path: { provider: 'scp', path },
    name: posix.basename(path) || '/',
    kind:
      type === 0o040000
        ? 'directory'
        : type === 0o120000
          ? 'symbolic-link'
          : type === 0o100000
            ? 'file'
            : 'special',
    size: BigInt(size),
    modifiedAt: modifiedAt.toISOString(),
    permissions,
  };
};

export class ScpProvider implements FileSystemProvider {
  public readonly kind = 'scp' as const;
  public readonly capabilities = Object.freeze({
    atomicRename: false,
    checksum: false,
    createDirectory: true,
    delete: true,
    modificationTime: true,
    multipartUpload: false,
    permissions: true,
    read: true,
    rename: true,
    resumeRead: false,
    resumeWrite: false,
    serverSideCopy: false,
    symbolicLinks: true,
    trueDirectories: true,
    write: true,
  });

  public constructor(public readonly connection: ScpConnection) {}

  public get connectionState() {
    return this.connection.state;
  }

  public async connect(options?: ProviderOperationOptions): Promise<void> {
    if (options?.signal?.aborted) throw scpFailure(providerErrorCodes.cancelled, 'connect');
    await this.connection.connect();
  }

  public async disconnect(): Promise<void> {
    this.connection.disconnect();
  }

  private async run(
    command: string,
    operation: ProviderOperation,
    options?: ProviderOperationOptions,
  ): Promise<string> {
    const channel = await this.connection.exec(command, operation, options?.signal);
    try {
      return decode(await channel.output(), operation);
    } finally {
      channel.cancel();
    }
  }

  public async stat(
    path: ProviderPath,
    options?: ProviderOperationOptions,
  ): Promise<FileSystemEntry> {
    const target = pathFor(path, 'stat');
    const metadata = await this.run(
      `target=${shellWord(target)}; ${requireEntry}; stat -c ${metadataFormat} -- "$target"`,
      'stat',
      options,
    );
    return entry(target, metadata.trimEnd(), 'stat');
  }

  public async list(
    path: ProviderPath,
    options?: ProviderOperationOptions,
  ): Promise<readonly FileSystemEntry[]> {
    const target = pathFor(path, 'list');
    const output = await this.run(
      `target=${shellWord(target)}; ${requireDirectory}; ` +
        `cd "$target" && [ -r . ] && [ -x . ] || exit ${scpExit.accessDenied}; ` +
        'for item in ./* ./.[!.]* ./..?*; do ' +
        `{ ${exists('item')}; } || continue; ` +
        `metadata=$(stat -c ${metadataFormat} -- "$item") || exit $?; ` +
        'printf "%s\\000%s\\000" "${item#./}" "$metadata"; done',
      'list',
      options,
    );
    const records = output.split('\0');
    if (records.pop() !== '' || records.length % 2 !== 0)
      throw scpFailure(providerErrorCodes.ioError, 'list');
    const entries: FileSystemEntry[] = [];
    for (let index = 0; index < records.length; index += 2) {
      const name = records[index];
      const metadata = records[index + 1];
      if (!name || name === '.' || name === '..' || name.includes('/'))
        throw scpFailure(providerErrorCodes.invalidPath, 'list');
      if (!metadata) throw scpFailure(providerErrorCodes.ioError, 'list');
      entries.push(entry(posix.join(target, name), metadata, 'list'));
    }
    return entries;
  }

  public async createDirectory(
    path: ProviderPath,
    options?: ProviderOperationOptions,
  ): Promise<void> {
    const target = pathFor(path, 'create-directory');
    await this.run(
      `target=${shellWord(target)}; mkdir -- "$target" || { ` +
        `if ${exists('target')}; then exit ${scpExit.conflict}; fi; exit 1; }`,
      'create-directory',
      options,
    );
  }

  public async delete(path: ProviderPath, options: DeleteOptions): Promise<void> {
    const target = pathFor(path, 'delete');
    if (target === '/') throw scpFailure(providerErrorCodes.invalidPath, 'delete');
    await this.run(
      `target=${shellWord(target)}; ${requireEntry}; ` +
        (options.recursive
          ? 'rm -r -- "$target"'
          : 'if [ -d "$target" ] && [ ! -L "$target" ]; then ' +
            `rmdir -- "$target" || exit ${scpExit.conflict}; else rm -- "$target"; fi`),
      'delete',
      options,
    );
  }

  public async rename(
    source: ProviderPath,
    destination: ProviderPath,
    options?: RenameOptions,
  ): Promise<void> {
    const from = pathFor(source, 'rename');
    const to = pathFor(destination, 'rename');
    if (from === '/' || to === '/' || to === from || to.startsWith(`${from}/`))
      throw scpFailure(providerErrorCodes.invalidPath, 'rename');
    await this.run(
      `target=${shellWord(from)}; ${requireEntry}; target=${shellWord(to)}; ` +
        move(shellWord(from), options?.overwrite === true),
      'rename',
      options,
    );
  }

  public async openRead(
    path: ProviderPath,
    options?: ProviderOperationOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const target = pathFor(path, 'read');
    const name = posix.basename(target);
    if ((options?.offset ?? 0) !== 0 || !name || name.includes('\n'))
      throw scpFailure(providerErrorCodes.unsupported, 'read');
    const channel = await this.connection.exec(
      `target=${shellWord(target)}; ${requireEntry}; ` +
        `[ -f "$target" ] && [ ! -L "$target" ] || exit ${scpExit.unsupported}; ` +
        `[ -r "$target" ] || exit ${scpExit.accessDenied}; exec scp -f "$target"`,
      'read',
      options?.signal,
    );
    try {
      await channel.write(ack);
      const [, size, receivedName] =
        /^C[0-7]{4} (\d{1,20}) (.+)$/su.exec(await channel.header()) ?? [];
      if (!size || receivedName !== name) throw scpFailure(providerErrorCodes.ioError, 'read');
      let remaining = BigInt(size);
      await channel.write(ack);
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (remaining > 0n) {
              const chunk = await channel.data(Number(remaining > 65536n ? 65536n : remaining));
              remaining -= BigInt(chunk.length);
              controller.enqueue(chunk);
              return;
            }
            await channel.acknowledge();
            await channel.write(ack);
            await channel.finish();
            controller.close();
          } catch (error) {
            channel.cancel();
            throw error;
          }
        },
        cancel: channel.cancel,
      });
    } catch (error) {
      channel.cancel();
      throw error;
    }
  }

  public async openWrite(
    path: ProviderPath,
    options: WriteOptions,
  ): Promise<WritableStream<Uint8Array>> {
    const target = pathFor(path, 'write');
    if (target === '/' || (options.expectedSize !== undefined && options.expectedSize < 0n))
      throw scpFailure(providerErrorCodes.invalidPath, 'write');
    if ((options.offset ?? 0) !== 0 || options.expectedSize === undefined)
      throw scpFailure(providerErrorCodes.unsupported, 'write');
    const channel = await this.connection.exec(
      `target=${shellWord(target)}; ` +
        (options.overwrite ? '' : `if ${exists('target')}; then exit ${scpExit.conflict}; fi; `) +
        `[ ! -d "$target" ] || [ -L "$target" ] || exit ${scpExit.conflict}; ` +
        `parent=${shellWord(posix.dirname(target))}; ` +
        `[ -d "$parent" ] || exit ${scpExit.notFound}; ` +
        `staging=$(mktemp -d -- "$parent/.openscp-scp-XXXXXX") || exit ${scpExit.accessDenied}; ` +
        // SCP пишет в приватный каталог, откуда перемещается только завершённый файл.
        `trap 'rm -rf -- "$staging"' 0; scp -t "$staging/payload" && ` +
        `[ -f "$staging/payload" ] && ${move('"$staging/payload"', options.overwrite)}`,
      'write',
      options.signal,
    );
    try {
      let remaining = options.expectedSize;
      await channel.acknowledge();
      await channel.write(`C0666 ${remaining} payload\n`);
      await channel.acknowledge();
      return new WritableStream<Uint8Array>({
        async write(chunk) {
          try {
            if (BigInt(chunk.byteLength) > remaining)
              throw scpFailure(providerErrorCodes.ioError, 'write');
            await channel.write(chunk);
            remaining -= BigInt(chunk.byteLength);
          } catch (error) {
            channel.cancel();
            throw error;
          }
        },
        async close() {
          try {
            if (options.signal?.aborted) throw scpFailure(providerErrorCodes.cancelled, 'write');
            if (remaining !== 0n) throw scpFailure(providerErrorCodes.ioError, 'write');
            await channel.write(ack);
            await channel.acknowledge();
            await channel.finish();
          } catch (error) {
            channel.cancel();
            throw error;
          }
        },
        abort: channel.cancel,
      });
    } catch (error) {
      channel.cancel();
      throw error;
    }
  }
}
