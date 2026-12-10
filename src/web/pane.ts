import { useEffect, useRef, useState } from 'react';
import { sessionSignal } from './browserSession';
import { i18n } from '@renderer/i18n';
import { formatSize } from '@renderer/i18n/format';
import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { enterpriseConnectInputSchema } from '@shared/enterprise-catalog';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import type { PaneSide } from '@renderer/components/workspace-layout';
import {
  childPath,
  disconnect,
  errorMessage,
  listRemote,
  remoteAction,
  saveInBrowser,
  type RemoteSession,
} from './api';
import {
  checkLocalAccess,
  chooseLocalRoot,
  createLocalDirectory,
  deleteLocalEntry,
  listLocalDirectory,
  renameLocalEntry,
} from './local';
import { profileKey, storedWebProfile, type WebProfile } from './profiles';
import { restore, save, type SavedFolder, type SavedPane, type SavedRemoteTab } from './storage';

export type RemoteConnection =
  { kind: 'personal'; profile: WebProfile } | { kind: 'enterprise'; connectionId: string };

export type Source =
  | { kind: 'local'; root: FileSystemDirectoryHandle }
  | {
      kind: 'remote';
      id: string;
      name: string;
      connection: RemoteConnection;
      protocol: RemoteSession['kind'];
      endpoint: string;
      rootPath: string;
      capabilities: RemoteSession['capabilities'];
    };

export interface Listing {
  source: Source;
  path: string;
  entries: readonly LocalDirectoryEntry[];
}

interface Tab {
  id: string;
  listing?: Listing | undefined;
  pending?: SavedFolder | undefined;
  paused?: SavedRemoteTab | undefined;
  busy: boolean;
  canWrite?: boolean | undefined;
  error: string;
  selection: string[];
}

export const sourceLabel = (source: Source | undefined) =>
  source?.kind === 'local' ? source.root.name : source?.name;

export const requireWrite = async (source: Source) => {
  if (source.kind === 'local' && !(await checkLocalAccess(source.root, 'readwrite', true)))
    throw new DOMException('', 'NotAllowedError');
  if (source.kind === 'remote' && !source.capabilities.write)
    throw new Error(i18n.t('web.readOnly'));
};

const deletionVolume = async (source: Source, entries: readonly LocalDirectoryEntry[]) => {
  let size = 0n;
  let count = 0;
  const pending = entries.map((entry) => ({ entry, depth: 0 }));
  while (pending.length) {
    const next = pending.pop();
    if (!next) break;
    const { entry, depth } = next;
    count++;
    if (entry.kind === 'file') size += entry.size;
    if (entry.kind === 'directory') {
      if (depth >= 128) throw new Error(i18n.t('web.depthLimit'));
      const children =
        source.kind === 'local'
          ? await listLocalDirectory(source.root, entry.path)
          : await listRemote(source.id, entry.path);
      for (const child of children) pending.push({ entry: child, depth: depth + 1 });
    }
  }
  return { count, size: formatSize(size, i18n.language) };
};

const newTab = (id: string = crypto.randomUUID()): Tab => ({
  id,
  busy: false,
  error: '',
  selection: [],
});

const serializePane = (tabs: readonly Tab[], active: string): SavedPane => ({
  active,
  tabs: tabs.map((tab) => {
    const source = tab.listing?.source;
    const remote = source?.kind === 'remote' ? source.connection : undefined;
    if (remote?.kind === 'enterprise') {
      return { id: tab.id, location: { kind: 'enterprise', connectionId: remote.connectionId } };
    }
    if (tab.paused?.kind === 'enterprise') return { id: tab.id, location: tab.paused };
    const profile = storedWebProfile(remote?.profile ?? tab.paused?.profile);
    const path = remote ? tab.listing?.path : tab.paused?.path;
    if (profile && path !== undefined)
      return { id: tab.id, location: { kind: 'remote', profile, path } };
    const folder =
      source?.kind === 'local' && tab.listing
        ? { root: source.root, path: tab.listing.path }
        : tab.pending;
    if (folder) return { id: tab.id, location: { kind: 'local', folder } };
    return { id: tab.id };
  }),
});

const restoreLayout = (
  layout: SavedPane | undefined,
  side: PaneSide,
  fallback: SavedFolder | undefined,
  enterprise: boolean,
) => {
  const tabs: Tab[] = [];
  if (Array.isArray(layout?.tabs)) {
    const seen = new Set<string>();
    for (const saved of layout.tabs as SavedPane['tabs']) {
      if (!saved || typeof saved.id !== 'string' || !saved.id || seen.has(saved.id)) continue;
      seen.add(saved.id);
      const tab = newTab(saved.id);
      if (saved.location?.kind === 'remote') {
        const profile = storedWebProfile(saved.location.profile);
        if (profile && absoluteRemotePathSchema.safeParse(saved.location.path).success)
          tab.paused = { kind: 'remote', profile, path: saved.location.path };
      } else if (enterprise && saved.location?.kind === 'enterprise') {
        const parsed = enterpriseConnectInputSchema.safeParse({
          connectionId: saved.location.connectionId,
        });
        if (parsed.success) tab.paused = { kind: 'enterprise', ...parsed.data };
      } else if (
        saved.location?.kind === 'local' &&
        saved.location.folder?.root?.kind === 'directory'
      ) {
        tab.pending = saved.location.folder;
      }
      tabs.push(tab);
    }
  }
  if (!tabs.length) tabs.push({ ...newTab(side), pending: fallback });
  return tabs;
};

export const usePane = (
  side: PaneSide,
  storageError: () => void,
  rememberPaths: boolean,
  enterprise = false,
) => {
  const remember = useRef(rememberPaths);
  remember.current = rememberPaths;
  const [tabs, setTabs] = useState<Tab[]>(() => [{ ...newTab(side), busy: true }]);
  const [active, setActive] = useState<string>(side);
  const [restored, setRestored] = useState(false);
  const workspaceKey = side === 'left' ? 'leftPane' : 'rightPane';
  const tabsRef = useRef(tabs);
  const generation = useRef(new Map<string, symbol>());
  const tab = tabs.find(({ id }) => id === active) ?? tabs[0] ?? newTab(side);

  const replaceTabs = (next: Tab[]) => {
    tabsRef.current = next;
    setTabs(next);
  };
  const change = (id: string, patch: Partial<Tab>) => {
    replaceTabs(tabsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };
  const add = () => {
    const next = newTab();
    replaceTabs([...tabsRef.current, next]);
    setActive(next.id);
    return next.id;
  };

  const load = async (id: string, source: Source, input: string, fallback = false) => {
    if (sessionSignal()?.aborted) return;
    const version = Symbol();
    generation.current.set(id, version);
    change(id, { busy: true, error: '' });
    try {
      const prefix = input.replace(/\/+$/u, '') || '/';
      const path =
        source.kind === 'remote' &&
        source.protocol === 's3' &&
        input.endsWith('/') &&
        prefix !== '/'
          ? prefix + '/'
          : prefix;
      if (!absoluteRemotePathSchema.safeParse(prefix).success)
        throw new Error(i18n.t('web.missing'));
      if (source.kind === 'local' && !(await checkLocalAccess(source.root, 'read'))) {
        if (generation.current.get(id) === version)
          change(id, {
            pending: { root: source.root, path },
            listing: undefined,
            canWrite: false,
            error: i18n.t('web.accessDenied'),
          });
        return;
      }
      const entries =
        source.kind === 'local'
          ? await listLocalDirectory(source.root, path)
          : await listRemote(source.id, path);
      const canWrite =
        source.kind === 'local'
          ? await checkLocalAccess(source.root, 'readwrite')
          : source.capabilities.write;
      if (generation.current.get(id) !== version) return;
      const previous = tabsRef.current.find((item) => item.id === id);
      const samePath = previous?.listing?.path === path && previous.listing.source === source;
      change(id, {
        listing: { source, path, entries },
        pending: undefined,
        paused: undefined,
        selection: samePath ? previous.selection : [],
        canWrite,
      });
      if (source.kind === 'local')
        void save(side, { root: source.root, path: remember.current ? path : '/' }).catch(
          storageError,
        );
    } catch (failure) {
      if (generation.current.get(id) !== version) return;
      const rootPath = source.kind === 'remote' ? source.rootPath : '/';
      if (fallback && input !== rootPath) {
        await load(id, source, rootPath);
        const restored = tabsRef.current.find((item) => item.id === id);
        if (
          restored?.listing?.source === source &&
          restored.listing.path === rootPath &&
          !restored.error
        )
          change(id, { error: i18n.t('path.restoredFallback') });
        return;
      }
      change(id, { error: errorMessage(failure) });
    } finally {
      if (generation.current.get(id) === version) change(id, { busy: false });
    }
  };

  useEffect(() => {
    let mounted = true;
    const restoreTabs = async () => {
      const layout = remember.current ? await restore(workspaceKey) : undefined;
      const fallback = layout ? undefined : await restore(side);
      if (!mounted) return;
      const initial = restoreLayout(layout, side, fallback, enterprise);
      replaceTabs(initial);
      setActive(initial.find((item) => item.id === layout?.active)?.id ?? initial[0]?.id ?? side);
      await Promise.all(
        initial.map(async (item) => {
          if (item.pending && mounted)
            await load(
              item.id,
              { kind: 'local', root: item.pending.root },
              remember.current ? item.pending.path : '/',
              true,
            );
        }),
      );
    };
    void restoreTabs()
      .catch(storageError)
      .finally(() => {
        if (mounted) {
          change(side, { busy: false });
          setRestored(true);
        }
      });
    return () => {
      mounted = false;
      generation.current.clear();
    };
  }, [side, enterprise]);

  useEffect(() => {
    if (!restored) return;
    void save(workspaceKey, rememberPaths ? serializePane(tabs, active) : null).catch(storageError);
  }, [tabs, active, restored, rememberPaths, workspaceKey]);

  const close = (id = tab.id) => {
    const closing = tabsRef.current.find((item) => item.id === id);
    if (!closing) return;
    generation.current.delete(id);
    const source = closing.listing?.source;
    if (source?.kind === 'remote') void disconnect(source.id).catch(() => undefined);
    const index = tabsRef.current.indexOf(closing);
    const remaining = tabsRef.current.filter((item) => item.id !== id);
    if (!remaining.length) remaining.push(newTab());
    replaceTabs(remaining);
    if (tab.id === id) setActive(remaining[Math.max(0, index - 1)]?.id ?? side);
    if (closing.pending || source?.kind === 'local') {
      const previous = remaining
        .map(
          (item) =>
            item.pending ??
            (item.listing?.source.kind === 'local'
              ? { root: item.listing.source.root, path: item.listing.path }
              : null),
        )
        .find(Boolean);
      void save(
        side,
        previous && !remember.current ? { ...previous, path: '/' } : (previous ?? null),
      ).catch(storageError);
    }
  };

  const choose = async (previous?: SavedFolder) => {
    const id = tab.listing?.source.kind === 'remote' || tab.paused ? add() : tab.id;
    change(id, { busy: true });
    try {
      const root = previous?.root ?? (await chooseLocalRoot());
      if (previous && !(await checkLocalAccess(root, 'read', true)))
        throw new DOMException('', 'NotAllowedError');
      await load(
        id,
        { kind: 'local', root },
        (remember.current ? previous?.path : undefined) ?? '/',
        true,
      );
    } catch (failure) {
      if (!(failure instanceof DOMException && failure.name === 'AbortError'))
        change(id, { error: errorMessage(failure) });
    } finally {
      change(id, { busy: false });
    }
  };

  const navigate = async (path: string) => {
    if (tab.listing) await load(tab.id, tab.listing.source, path);
  };

  const attach = (
    session: RemoteSession,
    connection: RemoteConnection,
    name: string,
    reconnectId?: string,
  ) => {
    const current = tabsRef.current.find(({ id }) => id === (reconnectId ?? tab.id));
    if (reconnectId && !current) {
      void disconnect(session.sessionId).catch(() => undefined);
      return;
    }
    const previous = current?.listing?.source;
    if (
      reconnectId &&
      current &&
      previous?.kind === 'remote' &&
      connection.kind === 'personal' &&
      previous.connection.kind === 'personal' &&
      previous.endpoint === session.endpoint
    ) {
      void disconnect(previous.id).catch(() => undefined);
      previous.id = session.sessionId;
      previous.capabilities = session.capabilities;
      void load(current.id, previous, current.listing?.path ?? session.path, true);
      return;
    }
    const paused = reconnectId ? current?.paused : undefined;
    const corporateReconnect = connection.kind === 'enterprise' && reconnectId !== undefined;
    if (corporateReconnect && current) {
      const match =
        previous?.kind === 'remote'
          ? previous.connection.kind === 'enterprise' &&
            previous.connection.connectionId === connection.connectionId
          : paused?.kind === 'enterprise' && paused.connectionId === connection.connectionId;
      if (!match) {
        void disconnect(session.sessionId).catch(() => undefined);
        return;
      }
      generation.current.delete(current.id);
      if (previous?.kind === 'remote') void disconnect(previous.id).catch(() => undefined);
    }
    const id =
      current && (paused || corporateReconnect)
        ? current.id
        : !current || current.listing || current.pending || current.paused || current.busy
          ? add()
          : current.id;
    const profile = connection.kind === 'personal' ? connection.profile : undefined;
    const path =
      paused?.kind === 'remote' && profile && profileKey(paused.profile) === profileKey(profile)
        ? paused.path
        : session.path;
    const bucket =
      profile?.kind === 's3'
        ? profile.bucket
        : connection.kind === 'enterprise' && session.kind === 's3'
          ? session.path.split('/')[1]
          : undefined;
    const source: Source = {
      kind: 'remote',
      id: session.sessionId,
      name,
      connection,
      protocol: session.kind,
      endpoint: session.endpoint,
      rootPath: bucket ? '/' + bucket + '/' : '/',
      capabilities: session.capabilities,
    };
    change(id, {
      listing: { source, path, entries: [] },
      pending: undefined,
      paused: undefined,
      selection: [],
    });
    setActive(id);
    void load(id, source, path, true);
  };

  const forgetPausedEnterprise = (id: string, connectionId: string) => {
    const paused = tabsRef.current.find((item) => item.id === id)?.paused;
    if (paused?.kind === 'enterprise' && paused.connectionId === connectionId) {
      change(id, { paused: undefined });
    }
  };

  const refreshSource = (source: Source) => {
    for (const item of tabsRef.current) {
      if (!item.busy && item.listing?.source === source)
        void load(item.id, source, item.listing.path);
    }
  };

  const allowWrite = async () => {
    if (!tab.listing) return;
    try {
      await requireWrite(tab.listing.source);
      change(tab.id, { canWrite: true, error: '' });
    } catch (failure) {
      change(tab.id, { error: errorMessage(failure), canWrite: false });
    }
  };

  const saveFile = async (entry: LocalDirectoryEntry) => {
    if (tab.listing?.source.kind !== 'remote') return;
    change(tab.id, { error: '' });
    try {
      await saveInBrowser(tab.listing.source.id, entry);
    } catch (failure) {
      change(tab.id, { error: errorMessage(failure) });
    }
  };

  const modify = async (
    action: 'mkdir' | 'rename' | 'delete',
    items: readonly LocalDirectoryEntry[] = [],
  ) => {
    if (!tab.listing || tab.busy) return;
    const { source, path } = tab.listing;
    const entry = items[0];
    const name =
      action === 'delete' ? undefined : window.prompt(i18n.t('operations.' + action), entry?.name);
    if (action !== 'delete' && !name) return;
    if (
      name &&
      (name.includes('\0') ||
        name.includes('/') ||
        name.includes('\\') ||
        name === '.' ||
        name === '..')
    ) {
      change(tab.id, { error: i18n.t('ui.folderError') });
      return;
    }
    if (action === 'delete' && !items.length) return;
    const target = childPath(path, name ?? '');
    const signal = sessionSignal();
    change(tab.id, { busy: true, error: '' });
    try {
      signal?.throwIfAborted();
      await requireWrite(source);
      signal?.throwIfAborted();
      if (action === 'delete') {
        const volume = await deletionVolume(source, items);
        signal?.throwIfAborted();
        if (
          !window.confirm(
            i18n.t('web.deleteVolume', volume) + '\n' + items.map((item) => item.name).join('\n'),
          )
        )
          return;
        for (const item of items) {
          signal?.throwIfAborted();
          if (source.kind === 'remote')
            await remoteAction(source.id, action, item.path, undefined, item.kind === 'directory');
          else await deleteLocalEntry(source.root, item.path, item.kind === 'directory');
        }
      } else if (source.kind === 'remote') {
        await remoteAction(
          source.id,
          action,
          entry?.path ?? target,
          action === 'rename' ? target : undefined,
        );
      } else if (action === 'mkdir') await createLocalDirectory(source.root, target);
      else if (action === 'rename' && entry && name)
        await renameLocalEntry(source.root, entry.path, name);
      await load(tab.id, source, path);
    } catch (failure) {
      change(tab.id, { error: errorMessage(failure) });
    } finally {
      change(tab.id, { busy: false });
    }
  };

  return {
    ...tab,
    tabs,
    side,
    select: (selection: string[]) => change(tab.id, { selection }),
    resetSavedPath: () => {
      void restore(side)
        .then((saved) =>
          saved && saved.path !== '/' ? save(side, { ...saved, path: '/' }) : undefined,
        )
        .catch(storageError);
    },
    switchTab: setActive,
    newTab: add,
    choose,
    navigate,
    attach: (session: RemoteSession, profile: WebProfile, reconnectId?: string) =>
      attach(session, { kind: 'personal', profile }, profile.name, reconnectId),
    attachEnterprise: (
      session: RemoteSession,
      connectionId: string,
      name: string,
      reconnectId?: string,
    ) => attach(session, { kind: 'enterprise', connectionId }, name, reconnectId),
    forgetPausedEnterprise,
    refreshSource,
    allowWrite,
    saveFile,
    close,
    modify,
  };
};

export type Pane = ReturnType<typeof usePane>;
