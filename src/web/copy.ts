import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import type { TransferConflictPolicy } from '@shared/models/transfer-operation';
import { i18n } from '@renderer/i18n';
import { childPath, copyRemote, download, listRemote, remoteAction, upload } from './api';
import {
  createLocalDirectory,
  deleteLocalEntry,
  getLocalFile,
  listLocalDirectory,
  localDirectoryAt,
  writeLocalFile,
} from './local';
import { requireWrite, type Listing } from './pane';

type Source = Listing['source'];
type Decision = Extract<TransferConflictPolicy, 'rename' | 'overwrite' | 'skip'>;

interface TransferEntry {
  readonly entry: LocalDirectoryEntry;
  readonly parent?: TransferEntry;
  destination?: string;
  skipped?: boolean;
}

export interface CopyProgress {
  path: string;
  currentBytes: bigint;
  currentSize: bigint;
  bytes: bigint;
  size: bigint;
}

interface CopyControl {
  signal: AbortSignal;
  progress: (progress: CopyProgress) => void;
  conflict: (path: string, sourcePath: string, canOverwrite: boolean) => Promise<Decision>;
}

const list = (source: Source, path: string, signal: AbortSignal) =>
  source.kind === 'local'
    ? listLocalDirectory(source.root, path)
    : listRemote(source.id, path, signal);

const safeName = (name: string) =>
  !!name &&
  name !== '.' &&
  name !== '..' &&
  !name.includes('\0') &&
  !name.includes('/') &&
  !name.includes('\\');

export const cleanPath = (path: string) => path.replace(/\/+$/u, '') || '/';
export const parentPath = (path: string) =>
  cleanPath(path).split('/').slice(0, -1).join('/') || '/';

const isWithin = (root: string, path: string) =>
  root === path || path.startsWith(root === '/' ? root : root + '/');

const ensureDistinct = async (
  from: Listing,
  to: Listing,
  entries: readonly LocalDirectoryEntry[],
) => {
  const { source: source } = from;
  const { source: destination } = to;
  if (source.kind === 'local' && destination.kind === 'local') {
    const target = await localDirectoryAt(destination.root, to.path);
    const origin = await localDirectoryAt(source.root, from.path);
    if (await origin.isSameEntry(target)) throw new Error(i18n.t('web.same'));
    for (const entry of entries) {
      if (entry.kind === 'directory') {
        const directory = await localDirectoryAt(source.root, entry.path);
        if ((await directory.resolve(target)) !== null) throw new Error(i18n.t('web.same'));
      }
    }
  } else if (
    source.kind !== 'local' &&
    destination.kind !== 'local' &&
    source.endpoint === destination.endpoint
  ) {
    if (
      cleanPath(from.path) === cleanPath(to.path) ||
      entries.some(
        (entry) =>
          entry.kind === 'directory' && isWithin(cleanPath(entry.path), cleanPath(to.path)),
      )
    )
      throw new Error(i18n.t('web.same'));
  }
};

const gather = async (
  source: Source,
  directory: string,
  entries: readonly LocalDirectoryEntry[],
  signal: AbortSignal,
  parent?: TransferEntry,
  depth = 0,
): Promise<TransferEntry[]> => {
  if (depth > 128) throw new Error(i18n.t('web.depthLimit'));
  const all: TransferEntry[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!safeName(entry.name) || parentPath(entry.path) !== cleanPath(directory))
      throw new Error(i18n.t('web.unsafeEntry'));
    if (entry.kind !== 'file' && entry.kind !== 'directory')
      throw new Error(i18n.t('web.unsafeEntry'));
    const node: TransferEntry = { entry, ...(parent && { parent }) };
    all.push(node);
    if (entry.kind === 'directory') {
      const children = await list(source, entry.path, signal);
      for (const child of await gather(source, entry.path, children, signal, node, depth + 1)) {
        all.push(child);
      }
    }
  }
  return all;
};

const nextName = (name: string, existing: readonly LocalDirectoryEntry[]) => {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const names = new Set(existing.map((entry) => entry.name.toLowerCase()));
  let index = 1;
  let candidate: string;
  do candidate = stem + ' (' + index++ + ')' + extension;
  while (names.has(candidate.toLowerCase()));
  return candidate;
};

const nameKey = (source: Source, name: string) =>
  source.kind === 'local' && /Win|Mac/u.test(navigator.platform) ? name.toLowerCase() : name;

const makeDirectory = async (destination: Source, path: string, signal: AbortSignal) => {
  if (destination.kind === 'local') await createLocalDirectory(destination.root, path);
  else await remoteAction(destination.id, 'mkdir', path, undefined, undefined, signal);
};

const copyFile = async (
  source: Source,
  destination: Source,
  entry: LocalDirectoryEntry,
  path: string,
  overwrite: boolean,
  signal: AbortSignal,
  progress: (bytes: bigint) => void,
) => {
  if (destination.kind !== 'local') {
    if (source.kind === 'remote') {
      await copyRemote(
        source.id,
        entry.path,
        destination.id,
        path,
        overwrite,
        entry.size,
        signal,
        progress,
      );
      return;
    }
    const file = await getLocalFile(source.root, entry.path);
    if (BigInt(file.size) !== entry.size) throw new Error(i18n.t('web.sourceChanged'));
    await upload(destination.id, path, file, overwrite, signal, (bytes) => progress(BigInt(bytes)));
    return;
  }
  const input =
    source.kind === 'local'
      ? (await getLocalFile(source.root, entry.path)).stream()
      : await download(source.id, entry.path, signal);
  let received = 0n;
  const stream = input.pipeThrough(
    new TransformStream<Uint8Array>({
      transform(chunk, controller) {
        received += BigInt(chunk.byteLength);
        if (received > entry.size) throw new Error(i18n.t('web.sourceChanged'));
        progress(received);
        controller.enqueue(chunk);
      },
      flush() {
        if (received !== entry.size) throw new Error(i18n.t('web.sourceChanged'));
      },
    }),
    { signal },
  );
  await writeLocalFile(destination.root, path, stream, { overwrite, signal });
};

export class CopyBatch {
  private nodes: TransferEntry[] | undefined;
  private current = 0;
  private bytes = 0n;
  private size = 0n;
  private copied = 0;
  private removalPlan: TransferEntry[] | undefined;
  private removed = 0;

  public constructor(
    public readonly from: Listing,
    public readonly to: Listing,
    public readonly entries: readonly LocalDirectoryEntry[],
    public readonly move = false,
  ) {}

  public async run({ signal, progress, conflict }: CopyControl) {
    const source = this.from.source;
    const destination = this.to.source;
    if (this.move && source.kind === 'remote' && !source.capabilities.delete)
      throw new Error(i18n.t('web.readOnly'));
    if (!this.nodes) {
      await ensureDistinct(this.from, this.to, this.entries);
      this.nodes = await gather(source, this.from.path, this.entries, signal);
      this.size = this.nodes.reduce(
        (total, { entry }) => total + (entry.kind === 'file' ? entry.size : 0n),
        0n,
      );
    }

    const contents = new Map<string, Map<string, LocalDirectoryEntry>>();
    for (; this.current < this.nodes.length; this.current++) {
      signal.throwIfAborted();
      const node = this.nodes[this.current];
      if (!node) break;
      const { entry, parent } = node;
      if (parent?.skipped) {
        node.skipped = true;
        continue;
      }

      const directory = parent?.destination ?? this.to.path;
      let entries = contents.get(directory);
      if (!entries) {
        const children = await list(destination, directory, signal);
        entries = new Map(children.map((child) => [nameKey(destination, child.name), child]));
        contents.set(directory, entries);
      }
      signal.throwIfAborted();
      const existing = entries.get(nameKey(destination, entry.name));
      let decision: Decision | undefined;
      if (existing) {
        const canOverwrite =
          existing.kind === entry.kind &&
          (entry.kind === 'directory' ||
            destination.kind === 'local' ||
            destination.capabilities.overwrite);
        decision = await conflict(existing.path, entry.path, canOverwrite);
        if (decision === 'skip') {
          node.skipped = true;
          continue;
        }
        if (decision === 'overwrite' && !canOverwrite) throw new Error(i18n.t('web.conflict'));
      }

      const name =
        decision === 'rename'
          ? nextName(entry.name, [...entries.values()])
          : (existing?.name ?? entry.name);
      const target = childPath(cleanPath(directory), name);
      if (entry.kind === 'directory') {
        node.destination = existing && decision === 'overwrite' ? existing.path : target;
        if (!existing || decision === 'rename') await makeDirectory(destination, target, signal);
      } else {
        const update = (bytes: bigint) =>
          progress({
            path: entry.path,
            currentBytes: bytes,
            currentSize: entry.size,
            bytes: this.bytes + bytes,
            size: this.size,
          });
        update(0n);
        await copyFile(
          source,
          destination,
          entry,
          target,
          decision === 'overwrite',
          signal,
          update,
        );
        update(entry.size);
        this.bytes += entry.size;
        node.destination = target;
        this.copied++;
      }
      entries.set(nameKey(destination, name), {
        ...entry,
        path: node.destination ?? target,
        name,
      });
    }
    if (this.move) await this.removeSource(signal);
    return this.copied;
  }

  private async removeSource(signal: AbortSignal) {
    const source = this.from.source;
    if (!this.removalPlan) {
      // Preserve source trees that have any skipped entries.
      const nodes = this.nodes ?? [];
      const rootOf = (node: TransferEntry): TransferEntry =>
        node.parent ? rootOf(node.parent) : node;
      const skipped = new Set(nodes.filter((node) => node.skipped).map(rootOf));
      this.removalPlan = nodes.filter((node) => !skipped.has(rootOf(node))).reverse();
    }
    const parents = new Map<string, readonly LocalDirectoryEntry[]>();
    for (; this.removed < this.removalPlan.length; this.removed++) {
      signal.throwIfAborted();
      const node = this.removalPlan[this.removed];
      if (!node) break;
      const { entry } = node;
      if (entry.s3Kind === 'bucket') throw new Error(i18n.t('web.unsupported'));
      const directory = parentPath(entry.path);
      const siblings = parents.get(directory) ?? (await list(source, directory, signal));
      parents.set(directory, siblings);
      const liveEntry = siblings.find((item) => item.path === entry.path);
      if (
        !liveEntry ||
        liveEntry.kind !== entry.kind ||
        (entry.kind === 'file' &&
          (liveEntry.modifiedAt !== entry.modifiedAt || liveEntry.size !== entry.size))
      )
        throw new Error(i18n.t('web.sourceChanged'));
      if (source.kind === 'local') await deleteLocalEntry(source.root, entry.path);
      else await remoteAction(source.id, 'delete', entry.path, undefined, false, signal);
    }
  }

  public async requestWrite() {
    const permissions = [requireWrite(this.to.source)];
    if (this.move && this.from.source.kind === 'local')
      permissions.push(requireWrite(this.from.source));
    await Promise.all(permissions);
  }
}
