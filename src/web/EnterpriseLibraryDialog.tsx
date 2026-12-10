import { useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { EnterpriseCatalog } from '@shared/enterprise-catalog';
import { Dialog } from '@renderer/components/Dialog';
import { Icon } from '@renderer/components/Icon';
import {
  ProfileGroups,
  type LibraryRunner,
  type LibrarySnapshot,
} from '@renderer/components/ProfileLibraryDialog';
import { protocolIcon, protocolName } from '@renderer/components/workspace-layout';
import type { CatalogStatus } from './enterprise';

export interface EnterpriseLibraryControls {
  status: CatalogStatus;
  connecting: boolean;
  problem: string;
  onConnect: (id: string, name: string) => void;
  onRefresh: () => void;
}

type CorporateProfile = EnterpriseCatalog['connections'][number];

function CorporateProfiles({
  catalog,
  search,
  connecting,
  onConnect,
}: {
  catalog: EnterpriseCatalog;
  search: string;
  connecting: boolean;
  onConnect: EnterpriseLibraryControls['onConnect'];
}) {
  const { t } = useTranslation();
  const groups = new Map(
    catalog.folders.map((folder) => [folder.id, { folder, items: [] as CorporateProfile[] }]),
  );
  const root: CorporateProfile[] = [];
  for (const profile of catalog.connections) {
    const group = profile.folderId ? groups.get(profile.folderId) : undefined;
    if (
      search &&
      ![profile.name, group?.folder.name].some((text) => text?.toLocaleLowerCase().includes(search))
    )
      continue;
    (group?.items ?? root).push(profile);
  }
  const visible = [...groups.values()].filter(
    ({ folder, items }) =>
      !search || items.length || folder.name.toLocaleLowerCase().includes(search),
  );
  const rows = (items: readonly CorporateProfile[]) =>
    items.map((item) => (
      <div className="profile-row" key={item.id}>
        <span className="source-icon" data-kind={item.kind}>
          <Icon name={protocolIcon(item.kind)} />
        </span>
        <span className="profile-name">
          <strong>{item.name}</strong>
        </span>
        <span className="protocol-label">{protocolName(item.kind)}</span>
        <button
          className="profile-connect"
          disabled={connecting}
          onClick={() => onConnect(item.id, item.name)}
          aria-label={t('web.enterpriseConnect', { name: item.name })}
        >
          <Icon name="Plug" />
          {t('connections.submitPassword')}
        </button>
      </div>
    ));
  return (
    <div className="web-enterprise-profiles">
      {visible.map(({ folder, items }) => (
        <details className="profile-group" open key={folder.id}>
          <summary>
            <Icon name="Folder" />
            <span>{folder.name}</span>
            <small>{items.length}</small>
          </summary>
          {items.length ? rows(items) : <p className="muted">{t('ui.emptyFolder')}</p>}
        </details>
      ))}
      {rows(root)}
      {!visible.length && !root.length && (
        <p role="status">{t(search ? 'ui.noResults' : 'web.enterpriseEmpty')}</p>
      )}
    </div>
  );
}

interface EnterpriseLibraryProps {
  corporate: EnterpriseLibraryControls;
  snapshot: LibrarySnapshot;
  folderNames: readonly string[];
  sessionControls: ReactNode;
  desktopControls: ReactNode;
  run: LibraryRunner;
  errorKey: string | null;
  canExport: boolean;
  fileImport: {
    label: string;
    pasteLabel: string;
    disabled: boolean;
    read: (file: File) => Promise<string>;
  };
  renderEditor: (id: string, close: () => void) => ReactNode;
  onClose: () => void;
  onOpen: (id: string) => void;
}

export function EnterpriseLibraryDialog({
  corporate,
  snapshot,
  folderNames,
  sessionControls,
  desktopControls,
  run,
  errorKey,
  canExport,
  fileImport,
  renderEditor,
  onClose,
  onOpen,
}: EnterpriseLibraryProps) {
  const { t } = useTranslation();
  const corporateTitle = useId();
  const localTitle = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [query, search] = useState('');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<string>();
  const [removing, setRemoving] = useState<LibrarySnapshot['profiles'][number]>();
  const [mode, setMode] = useState<'folder' | 'import'>();
  const [folderError, setFolderError] = useState(false);
  const [content, setContent] = useState('');
  const [summary, setSummary] = useState('');

  const localAction: LibraryRunner = async (payload) => {
    if (busy) return;
    setBusy(true);
    try {
      return await run(payload);
    } finally {
      setBusy(false);
    }
  };

  const profileActions = {
    onEdit: setEditor,
    onDuplicate: (id: string, name: string) => {
      void localAction({
        action: 'clone-profile',
        profileId: id,
        name: (name + ' — ' + t('library.copied')).slice(0, 200),
      }).then((result) => {
        if (result?.savedProfileId) setEditor(result.savedProfileId);
      });
    },
    onRemove: (id: string) => setRemoving(snapshot.profiles.find((item) => item.id === id)),
  };

  const close = () => {
    if (!busy && !corporate.connecting) onClose();
  };

  if (
    editor !== undefined &&
    (editor === 'new' || snapshot.profiles.some(({ id }) => id === editor))
  ) {
    return renderEditor(editor, () => setEditor(undefined));
  }

  const rootProfiles = snapshot.profiles.filter(({ id }) => !snapshot.profileGroups?.[id]);
  const folderProfiles = snapshot.profiles.filter(({ id }) => snapshot.profileGroups?.[id]);
  const normalized = query.trim().toLocaleLowerCase();
  const matchingRoot = rootProfiles.filter(({ name, detail }) =>
    [name, detail].some((value) => value.toLocaleLowerCase().includes(normalized)),
  );
  const matchingFolders = folderProfiles.filter(({ id, name, detail }) =>
    [name, detail, snapshot.profileGroups?.[id]].some((value) =>
      value?.toLocaleLowerCase().includes(normalized),
    ),
  );
  return (
    <Dialog title={t('ui.connections')} onClose={close} initialFocus=".dialog-header button">
      <section className="profile-library web-enterprise-library">
        {sessionControls}
        <label className="search-field">
          <Icon name="Search" />
          <input
            aria-label={t('library.search')}
            placeholder={t('ui.sourceSearch')}
            value={query}
            onChange={(event) => search(event.currentTarget.value)}
          />
        </label>
        <section className="web-enterprise-root" aria-labelledby={corporateTitle}>
          <div className="web-enterprise-heading">
            <h3 id={corporateTitle}>{t('web.enterpriseRoot')}</h3>
            <button
              type="button"
              disabled={corporate.status.kind === 'loading' || corporate.connecting}
              onClick={corporate.onRefresh}
            >
              <Icon name="RefreshCw" />
              {t('web.enterpriseRefresh')}
            </button>
          </div>
          {corporate.status.kind === 'loading' && <p role="status">{t('web.enterpriseLoading')}</p>}
          {corporate.status.kind === 'unavailable' && (
            <p className="inline-error" role="alert">
              {t('web.enterpriseUnavailable')}
            </p>
          )}
          {corporate.problem && (
            <p className="inline-error" role="alert">
              {t(corporate.problem)}
            </p>
          )}
          {corporate.connecting && <p role="status">{t('web.enterpriseConnecting')}</p>}
          {corporate.status.kind === 'ready' && (
            <CorporateProfiles
              catalog={corporate.status.catalog}
              search={normalized}
              connecting={corporate.connecting}
              onConnect={corporate.onConnect}
            />
          )}
        </section>
        <section className="web-enterprise-root" aria-labelledby={localTitle}>
          <h3 id={localTitle}>{t('web.localRoot')}</h3>
          <div className="web-library-sources">{desktopControls}</div>
          <div className="library-toolbar">
            <div className="button-group" role="group" aria-label={t('ui.exportImport')}>
              <button
                disabled={busy || fileImport.disabled}
                onClick={() => fileInput.current?.click()}
              >
                <Icon name="FileInput" />
                {fileImport.label}
              </button>
              <input
                hidden
                ref={fileInput}
                type="file"
                accept=".json,application/json"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (!file) return;
                  setMode(undefined);
                  setSummary('');
                  setBusy(true);
                  void fileImport
                    .read(file)
                    .then(setSummary)
                    .finally(() => setBusy(false));
                }}
              />
              <button
                disabled={busy}
                onClick={() => {
                  setMode('import');
                  setContent('');
                  setSummary('');
                }}
              >
                {fileImport.pasteLabel}
              </button>
              <button
                disabled={busy || !canExport}
                onClick={() => void localAction({ action: 'save-export', kind: 'profiles' })}
              >
                <Icon name="FileOutput" />
                {t('library.export')}
              </button>
            </div>
            <div className="button-group" role="group" aria-label={t('ui.createGroup')}>
              <button className="primary" disabled={busy} onClick={() => setEditor('new')}>
                <Icon name="Plus" />
                {t('ui.newConnection')}
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  setMode('folder');
                  setFolderError(false);
                }}
              >
                <Icon name="FolderPlus" />
                {t('ui.folder')}
              </button>
            </div>
          </div>
          <p className="muted small">{t('web.archiveHint')}</p>
          {mode === 'folder' && (
            <form
              className="inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
                if (
                  !name ||
                  /[\\/]/u.test(name) ||
                  [...name].some((character) => character.charCodeAt(0) < 32) ||
                  folderNames.some(
                    (folder) => folder.toLocaleLowerCase() === name.toLocaleLowerCase(),
                  )
                ) {
                  setFolderError(true);
                  return;
                }
                void localAction({ action: 'create-profile-folder', name }).then((result) => {
                  if (result) setMode(undefined);
                });
              }}
            >
              <label>
                {t('ui.folderName')}
                <input autoFocus name="name" maxLength={100} required disabled={busy} />
              </label>
              {folderError && (
                <p role="alert" className="inline-error">
                  {t('ui.folderError')}
                </p>
              )}
              <div className="dialog-actions">
                <button type="button" disabled={busy} onClick={() => setMode(undefined)}>
                  {t('ui.cancel')}
                </button>
                <button className="primary" disabled={busy}>
                  {t('ui.create')}
                </button>
              </div>
            </form>
          )}
          {mode === 'import' && (
            <form
              className="inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (!content.trim()) return;
                void localAction({ action: 'import-profiles', content }).then((result) => {
                  if (!result?.importSummary) return;
                  setSummary(t('library.summary', result.importSummary));
                  setContent('');
                  setMode(undefined);
                });
              }}
            >
              <label>
                {t('library.content')}
                <textarea
                  rows={5}
                  maxLength={1_048_576}
                  value={content}
                  disabled={busy}
                  onChange={(event) => setContent(event.currentTarget.value)}
                />
              </label>
              <div className="dialog-actions">
                <button type="button" disabled={busy} onClick={() => setMode(undefined)}>
                  {t('ui.cancel')}
                </button>
                <button className="primary" disabled={busy || !content.trim()}>
                  {t('library.importConfirm')}
                </button>
              </div>
            </form>
          )}
          {matchingFolders.length > 0 || (!normalized && snapshot.profileFolders?.length) ? (
            <ProfileGroups
              snapshot={{
                ...snapshot,
                profiles: matchingFolders,
                profileGroups: Object.fromEntries(
                  matchingFolders.map(({ id }) => [id, snapshot.profileGroups?.[id] ?? '']),
                ),
                profileFolders: normalized ? [] : snapshot.profileFolders,
              }}
              search=""
              busy={busy}
              onOpen={onOpen}
              showConnect
              actions={profileActions}
            />
          ) : null}
          {matchingRoot.length > 0 && (
            <div className="web-enterprise-ungrouped">
              <ProfileGroups
                snapshot={{ profiles: matchingRoot }}
                search=""
                busy={busy}
                onOpen={onOpen}
                showConnect
                actions={profileActions}
              />
            </div>
          )}
          {!matchingFolders.length &&
            !matchingRoot.length &&
            (normalized ? (
              <p role="status">{t('ui.noResults')}</p>
            ) : (
              !snapshot.profileFolders?.length && <p>{t('ui.emptyProfiles')}</p>
            ))}
          {summary && <p role="status">{summary}</p>}
          {errorKey && (
            <p role="alert" className="inline-error">
              {t(errorKey)}
            </p>
          )}
        </section>
      </section>
      {removing && (
        <Dialog
          title={t('library.remove')}
          className="confirmation-dialog"
          initialFocus='[data-dialog-result="ok"]'
          onClose={(result) => {
            if (busy) return;
            if (result === 'cancel') setRemoving(undefined);
            else
              void localAction({ action: 'delete-profile', profileId: removing.id }).then(
                (response) => {
                  if (response) setRemoving(undefined);
                },
              );
          }}
        >
          <p>
            {t('library.removeWarning')} {removing.name}
          </p>
          <div className="dialog-actions">
            <button type="button" data-dialog-result="cancel" disabled={busy}>
              {t('ui.cancel')}
            </button>
            <button className="destructive" type="button" data-dialog-result="ok" disabled={busy}>
              {t('operations.confirm')}
            </button>
          </div>
        </Dialog>
      )}
      <div className="dialog-actions dialog-footer">
        <button disabled={busy || corporate.connecting} onClick={close}>
          {t('library.close')}
        </button>
      </div>
    </Dialog>
  );
}
