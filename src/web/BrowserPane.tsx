import { useMemo, useState } from 'react';
import { ProfileGroups, type LibrarySnapshot } from '@renderer/components/ProfileLibraryDialog';
import { useTranslation } from 'react-i18next';
import {
  CommanderSurface,
  CommandButtons,
  type FileCommand,
} from '@renderer/components/CommanderSurface';
import { VirtualFileList } from '@renderer/components/VirtualFileList';
import { Icon } from '@renderer/components/Icon';
import type { Appearance } from '@shared/ipc/workspace';
import type { KeyboardShortcuts } from '@shared/models/keyboard-shortcuts';
import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { supportsLocalFolders } from './local';
import { sourceLabel, type Pane, type Source, type RemoteConnection } from './pane';
import { cleanPath, parentPath } from './copy';

const browserDragType = 'application/x-openscp-web';

export const BrowserPane = ({
  pane,
  appearance,
  shortcuts: keys,
  active,
  onActivate,
  onConnect,
  library,
  onOpenProfile,
  onCopy,
  isUsing,
  onClose,
  onReconnect,
  enterpriseConnecting,
  onTerminal,
  onDrag,
  onDragEnd,
  onDrop,
  ready,
}: {
  pane: Pane;
  appearance: Appearance;
  shortcuts: KeyboardShortcuts;
  active: boolean;
  onActivate: () => void;
  onConnect: () => void;
  library: LibrarySnapshot;
  onOpenProfile: (id: string) => void;
  onCopy: (entries: LocalDirectoryEntry[], move?: boolean) => void;
  isUsing: (source: Source) => boolean;
  onClose: (id: string, source: Source | undefined) => void;
  onReconnect: (id: string, connection: RemoteConnection) => void;
  enterpriseConnecting: boolean;
  onTerminal: (session: { id: string; name: string; directory: string }) => void;
  onDrag: (entries: LocalDirectoryEntry[]) => void;
  onDragEnd: () => void;
  onDrop: () => void;
  ready: boolean;
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const { listing, busy, side, pending, paused, selection, select } = pane;
  const source = listing?.source;
  const isRemote = source?.kind === 'remote';
  const right = side === 'right';
  const locked = busy;
  const editingLocked = busy || (!!source && isUsing(source));
  const canEdit = !isRemote || source.capabilities.write;
  const entries = useMemo(
    () =>
      (listing?.entries ?? []).filter(
        (entry) => appearance.showHidden || !entry.name.startsWith('.'),
      ),
    [listing, appearance.showHidden],
  );
  const selected = useMemo(() => {
    const paths = new Set(selection);
    return entries.filter((entry) => paths.has(entry.path));
  }, [entries, selection]);
  const parent = listing ? parentPath(listing.path) : '/';
  const atRoot =
    !listing || cleanPath(listing.path) === cleanPath(isRemote ? source.rootPath : '/');
  const refresh = () => {
    if (listing) void pane.navigate(listing.path);
  };
  const up = () => void pane.navigate(parent);
  const single = selected.length === 1 ? selected[0] : undefined;
  const downloadFile = (path: string) => {
    if (locked) return;
    const file = entries.find((entry) => entry.path === path && entry.kind === 'file');
    if (file) void pane.saveFile(file);
  };
  const commands: FileCommand[] = [
    {
      id: 'copy',
      label: t('commander.copy'),
      shortcut: keys.copy,
      disabled:
        locked ||
        !ready ||
        !selected.length ||
        selected.some((item) => item.kind !== 'file' && item.kind !== 'directory'),
      run: () => onCopy(selected),
    },
    {
      id: 'move',
      label: t('web.move'),
      disabled:
        editingLocked ||
        !ready ||
        !selected.length ||
        (isRemote && !source.capabilities.delete) ||
        selected.some(
          (entry) =>
            entry.s3Kind === 'bucket' || (entry.kind !== 'file' && entry.kind !== 'directory'),
        ),
      run: () => onCopy(selected, true),
    },
    {
      id: 'mkdir',
      label: t('operations.mkdir'),
      shortcut: keys.createDirectory,
      disabled:
        editingLocked || !source || !canEdit || (isRemote && !source.capabilities.createDirectory),
      run: () => void pane.modify('mkdir'),
    },
    {
      id: 'rename',
      label: t('operations.rename'),
      shortcut: keys.rename,
      disabled:
        editingLocked ||
        !single ||
        !canEdit ||
        single.s3Kind === 'bucket' ||
        (isRemote && !source.capabilities.rename),
      run: () => single && void pane.modify('rename', [single]),
    },
    {
      id: 'delete',
      label: t('operations.delete'),
      shortcut: keys.delete,
      disabled:
        editingLocked || !selected.length || !canEdit || (isRemote && !source.capabilities.delete),
      run: () => void pane.modify('delete', selected),
    },
    {
      id: 'up',
      label: t('path.up'),
      shortcut: keys.parentDirectory,
      disabled: locked || atRoot,
      run: up,
    },
    {
      id: 'refresh',
      label: t('toolbar.refresh'),
      shortcut: keys.refresh,
      disabled: locked || !listing,
      run: refresh,
    },
  ];

  const title = isRemote
    ? source.name
    : (source?.root.name ??
      pending?.root.name ??
      (paused?.kind === 'remote'
        ? paused.profile.name
        : paused
          ? t('web.enterpriseConnection')
          : undefined) ??
      t(right ? 'ui.connections' : 'ui.computer'));
  const closeLabel = t('web.closeFolder');
  const localButton = supportsLocalFolders() ? (
    <button
      className={right || pending ? '' : 'primary'}
      disabled={locked}
      onClick={() => void pane.choose()}
    >
      <Icon name="Folder" />
      {t(pending ? 'web.chooseOther' : 'web.choose')}
    </button>
  ) : (
    <p>{t('web.noPicker')}</p>
  );

  return (
    <section
      className="panel"
      data-testid={side + '-panel'}
      data-active={active}
      aria-label={t('ui.' + side)}
      onPointerDown={onActivate}
      onFocus={onActivate}
    >
      <CommanderSurface
        commands={commands}
        onDrop={
          listing && !busy && canEdit
            ? (event) => {
                if (!event.dataTransfer.types.includes(browserDragType)) return;
                event.preventDefault();
                onDrop();
              }
            : undefined
        }
      >
        <div className="web-tabs" aria-label={t('web.tabs')}>
          {pane.tabs.map((tab) => (
            <div className="web-tab" key={tab.id}>
              <button aria-pressed={tab.id === pane.id} onClick={() => pane.switchTab(tab.id)}>
                {sourceLabel(tab.listing?.source) ??
                  tab.pending?.root.name ??
                  (tab.paused?.kind === 'remote'
                    ? tab.paused.profile.name
                    : tab.paused
                      ? t('web.enterpriseConnection')
                      : undefined) ??
                  t('web.emptyTab')}
              </button>
              {(pane.tabs.length > 1 || tab.listing || tab.pending || tab.paused) && (
                <button
                  className="icon-button"
                  aria-label={t('web.closeTab')}
                  disabled={tab.busy}
                  onClick={() => onClose(tab.id, tab.listing?.source)}
                >
                  <Icon name="X" />
                </button>
              )}
            </div>
          ))}
          <button className="icon-button" aria-label={t('web.newTab')} onClick={pane.newTab}>
            <Icon name="Plus" />
          </button>
        </div>
        <div className="panel__header">
          <span className="web-line web-source">
            <span className="source-icon">
              <Icon name={isRemote ? 'ShieldCheck' : right && !listing ? 'Plug' : 'HardDrive'} />
            </span>
            <strong className="source-label" title={title}>
              {title}
            </strong>
          </span>
          {listing || pending ? (
            <div className="web-line">
              <span className="source-state">
                {isRemote ? source.protocol.toUpperCase() : t('ui.local')}
              </span>
              {!isRemote && (
                <button
                  className="icon-button"
                  title={t('web.chooseOther')}
                  aria-label={t('web.chooseOther')}
                  onClick={() => void pane.choose()}
                  disabled={editingLocked}
                >
                  <Icon name="Folder" />
                </button>
              )}
              {!isRemote && listing && !pane.canWrite && (
                <button disabled={busy} onClick={() => void pane.allowWrite()}>
                  {t('web.allowWrite')}
                </button>
              )}
              {isRemote && source.protocol === 'sftp' && (
                <button
                  className="icon-button"
                  title={t('web.openTerminal')}
                  aria-label={t('web.openTerminal')}
                  disabled={busy}
                  onClick={() =>
                    onTerminal({
                      id: source.id,
                      name: source.name,
                      directory: listing?.path ?? '/',
                    })
                  }
                >
                  <Icon name="SquareTerminal" />
                </button>
              )}
              {isRemote && (
                <button
                  className="icon-button"
                  disabled={
                    editingLocked ||
                    (source.connection.kind === 'enterprise' && enterpriseConnecting)
                  }
                  title={t('web.reconnect')}
                  aria-label={t('web.reconnect')}
                  onClick={() => onReconnect(pane.id, source.connection)}
                >
                  <Icon name="RefreshCw" />
                </button>
              )}

              {!isRemote && (
                <button
                  className="icon-button"
                  aria-label={closeLabel}
                  title={closeLabel}
                  disabled={busy}
                  onClick={() => onClose(pane.id, source)}
                >
                  <Icon name="X" />
                </button>
              )}
            </div>
          ) : null}
        </div>
        {listing && (
          <>
            <div className="pathbar">
              <button
                className="icon-button"
                aria-label={t('path.up')}
                title={t('path.up')}
                disabled={locked || atRoot}
                onClick={up}
              >
                <Icon name="ArrowUp" />
              </button>
              <button
                className="icon-button"
                aria-label={t('toolbar.refresh')}
                title={t('toolbar.refresh')}
                disabled={locked}
                onClick={refresh}
              >
                <Icon name="RefreshCw" />
              </button>
              <form
                className="address-form"
                key={listing.path}
                onSubmit={(event) => {
                  event.preventDefault();
                  const input = event.currentTarget.elements.namedItem('path') as HTMLInputElement;
                  void pane.navigate(input.value);
                }}
              >
                <input
                  aria-label={t('ui.editPath')}
                  name="path"
                  defaultValue={listing.path}
                  disabled={locked}
                  spellCheck={false}
                />
              </form>
            </div>
            <div className="panel-actions">
              <div className="web-line">
                <CommandButtons commands={commands} />
              </div>
              <span className="selection-summary">
                {t('ui.selection', { count: selected.length })}
              </span>
            </div>
          </>
        )}
        {pane.error && (
          <div role="alert" className="inline-error">
            {pane.error}
          </div>
        )}
        {busy ? (
          <div className="panel-state">
            <progress aria-label={t('ui.working')} />
          </div>
        ) : listing ? (
          <>
            <VirtualFileList
              entries={entries}
              rowHeight={appearance.density === 'compact' ? 28 : 36}
              ignoreRepeatedFileClicks={source?.kind === 'local'}
              {...(isRemote && source.capabilities.read && { onOpenFile: downloadFile })}
              onOpenDirectory={(path) => {
                if (!locked) void pane.navigate(path);
              }}
              selectedPaths={selection}
              onSelectionChange={select}
              onBrowserDragStart={(event, paths) => {
                if (busy) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.setData(browserDragType, side);
                event.dataTransfer.effectAllowed = 'copy';
                onDrag(entries.filter((entry) => paths.includes(entry.path)));
              }}
              onBrowserDragEnd={onDragEnd}
            />
            <div className="panel-footer">
              <span>{t('ui.items', { count: entries.length })}</span>
              <span>{selected.length && !ready ? t('ui.sourceNotReady') : null}</span>
            </div>
          </>
        ) : paused ? (
          <div className="panel-state web-empty">
            <Icon name="ShieldCheck" />
            <p>{t('web.restoreRemoteTab')}</p>
            {paused.kind === 'remote' && <code>{paused.path}</code>}
            <button
              type="button"
              className="primary"
              disabled={paused.kind === 'enterprise' && enterpriseConnecting}
              onClick={() =>
                onReconnect(
                  pane.id,
                  paused.kind === 'enterprise'
                    ? paused
                    : { kind: 'personal', profile: paused.profile },
                )
              }
            >
              <Icon name="Plug" />
              {t('web.reconnect')}
            </button>
          </div>
        ) : library.profiles.length ? (
          <section className="profile-library web-profile-picker">
            <div className="web-line">
              <label className="search-field">
                <Icon name="Search" />
                <input
                  aria-label={t('library.search')}
                  placeholder={t('ui.sourceSearch')}
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                />
              </label>
              <button disabled={locked} onClick={onConnect}>
                <Icon name="Plug" />
                {t('ui.connections')}
              </button>
              {localButton}
            </div>
            {pending && (
              <button disabled={locked} onClick={() => void pane.choose(pending)}>
                {t('web.restore', { name: pending.root.name })}
              </button>
            )}
            <ProfileGroups
              snapshot={library}
              search={query}
              busy={locked}
              onOpen={onOpenProfile}
              showConnect
            />
          </section>
        ) : (
          <div className="panel-state web-empty">
            <Icon name={right ? 'ShieldCheck' : 'Folder'} />
            <p>{t(right ? 'web.remoteHint' : 'web.localHint')}</p>
            {pending && (
              <button
                className="primary"
                disabled={locked}
                onClick={() => void pane.choose(pending)}
              >
                {t('web.restore', { name: pending.root.name })}
              </button>
            )}
            <button className={right ? 'primary' : undefined} disabled={locked} onClick={onConnect}>
              <Icon name="Plug" />
              {t('web.connected')}
            </button>
            {localButton}
          </div>
        )}
      </CommanderSurface>
    </section>
  );
};
