import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkspaceRequest, WorkspaceResult } from '@shared/ipc/workspace';
import type { ConnectionProfile } from '@shared/models/connection-profile';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { protocolIcon, protocolName } from './workspace-layout';

type LibraryAction = Extract<
  WorkspaceRequest,
  {
    action:
      | 'clone-profile'
      | 'import-profiles'
      | 'save-export'
      | 'create-profile-folder'
      | 'delete-profile';
  }
>;
export type LibraryRunner = (
  request: LibraryAction,
) => Promise<Pick<WorkspaceResult, 'savedProfileId' | 'importSummary'> | undefined>;

export interface LibrarySnapshot {
  readonly profiles: readonly (Pick<ConnectionProfile, 'id' | 'name' | 'kind'> & {
    detail: string;
    readOnly?: boolean;
  })[];
  readonly profileGroups?: Readonly<Record<string, string>> | undefined;
  readonly profileFolders?: readonly string[] | undefined;
  readonly hasUnsupportedProfiles?: boolean | undefined;
}

interface LibraryActions {
  onEdit: (id: string) => void;
  onDuplicate: (id: string, name: string) => void;
  onRemove: (id: string) => void;
}

const getFolders = (snapshot: LibrarySnapshot) =>
  [
    ...new Set(
      [...(snapshot.profileFolders ?? []), ...Object.values(snapshot.profileGroups ?? {})].filter(
        Boolean,
      ),
    ),
  ].sort((left, right) => left.localeCompare(right));

export const ProfileGroups = ({
  snapshot,
  search,
  busy,
  onOpen,
  actions,
  showConnect,
}: {
  snapshot: LibrarySnapshot;
  search: string;
  busy: boolean;
  onOpen: (id: string) => void;
  actions?: LibraryActions;
  showConnect?: boolean;
}) => {
  const { t } = useTranslation();
  const folders = getFolders(snapshot);
  const matches = (profile: LibrarySnapshot['profiles'][number]) =>
    [profile.name, profile.detail, snapshot.profileGroups?.[profile.id] ?? ''].some((value) =>
      value.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
    );
  return (
    <div className="profile-groups">
      {[...folders, ''].map((folder) => {
        const items = snapshot.profiles.filter(
          (item) => (snapshot.profileGroups?.[item.id] ?? '') === folder && matches(item),
        );
        if (!items.length && (search || !folder)) return null;
        return (
          <details className="profile-group" open key={folder}>
            <summary>
              <Icon name="Folder" />
              <span>{folder || t('ui.ungrouped')}</span>
              <small>{items.length}</small>
            </summary>
            {items.length ? (
              items.map((item) => (
                <div className="profile-row" key={item.id}>
                  <span className="source-icon" data-kind={item.kind}>
                    <Icon name={protocolIcon(item.kind)} />
                  </span>
                  <button
                    className="profile-name"
                    aria-label={item.name}
                    disabled={busy}
                    onDoubleClick={() => onOpen(item.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        onOpen(item.id);
                      }
                    }}
                    title={showConnect ? t('connections.submitPassword') : t('ui.profilesHint')}
                  >
                    <strong>{item.name}</strong>
                    <small>{item.detail}</small>
                  </button>
                  <span className="protocol-label">
                    {item.kind === 'icloud'
                      ? t('icloud.name')
                      : item.kind === 'mailru'
                        ? t('mailru.name')
                        : item.kind === 'yandex' || item.kind === 'google'
                          ? t(item.kind === 'google' ? 'google.name' : 'yandex.name')
                          : protocolName(item.kind)}
                  </span>
                  {showConnect && (
                    <button
                      className="profile-connect"
                      disabled={busy}
                      onClick={() => onOpen(item.id)}
                      aria-label={t('connections.submitPassword') + ': ' + item.name}
                    >
                      <Icon name="Plug" />
                      {t('connections.submitPassword')}
                    </button>
                  )}
                  {actions && !item.readOnly && (
                    <button
                      className="icon-button"
                      disabled={busy}
                      title={t('connections.edit')}
                      aria-label={`${t('connections.edit')}: ${item.name}`}
                      onClick={() => actions.onEdit(item.id)}
                    >
                      <Icon name="Pencil" />
                    </button>
                  )}
                  {actions && (
                    <button
                      className="icon-button accent"
                      disabled={busy}
                      title={t('ui.copyProfile')}
                      aria-label={`${t('ui.copyProfile')}: ${item.name}`}
                      onClick={() => actions.onDuplicate(item.id, item.name)}
                    >
                      <Icon name="Copy" />
                    </button>
                  )}
                  {actions && !item.readOnly && (
                    <button
                      className="icon-button danger"
                      disabled={busy}
                      title={t('library.remove')}
                      aria-label={`${t('library.remove')}: ${item.name}`}
                      onClick={() => actions.onRemove(item.id)}
                    >
                      <Icon name="Trash2" />
                    </button>
                  )}
                </div>
              ))
            ) : (
              <p className="muted">{t('ui.emptyFolder')}</p>
            )}
          </details>
        );
      })}
      {!snapshot.profiles.length && !folders.length && !snapshot.hasUnsupportedProfiles ? (
        <div className="empty-profiles">
          <Icon name="Plug" />
          <h3>{t('ui.emptyProfiles')}</h3>
          <p>{t('ui.addProfileHint')}</p>
        </div>
      ) : null}
      {search && !snapshot.profiles.some(matches) ? <p role="status">{t('ui.noResults')}</p> : null}
    </div>
  );
};

export const ProfileLibraryDialog = ({
  snapshot,
  run,
  errorKey,
  onClose,
  onOpen,
  renderEditor,
  showConnect = false,
  canExport = true,
  hint,
  archiveHint,
  sourceControls,
  fileImport,
}: {
  readonly snapshot: LibrarySnapshot;
  readonly run: LibraryRunner;
  readonly errorKey: string | null;
  readonly onClose: () => void;
  readonly onOpen: (profileId: string) => void;
  readonly renderEditor: (id: string, close: () => void) => ReactNode;
  readonly showConnect?: boolean;
  readonly canExport?: boolean;
  readonly hint?: string;
  readonly archiveHint?: string;
  readonly sourceControls?: ReactNode;
  readonly fileImport?: {
    label: string;
    pasteLabel: string;
    disabled: boolean;
    read: (file: File) => Promise<string>;
  };
}) => {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [editor, setEditor] = useState<string | null>(null);
  const [mode, setMode] = useState<'folder' | 'import' | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folders = getFolders(snapshot);
  const profile = snapshot.profiles.find((item) => item.id === editor);
  const close = () => {
    if (!busy) onClose();
  };
  const duplicate = async (id: string, name: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await run({
        action: 'clone-profile',
        profileId: id,
        name: `${name} — ${t('library.copied')}`.slice(0, 200),
      });
      if (result?.savedProfileId) setEditor(result.savedProfileId);
    } finally {
      setBusy(false);
    }
  };
  if (editor !== null && (editor === 'new' || profile))
    return renderEditor(editor, () => setEditor(null));
  return (
    <Dialog title={t('ui.connections')} onClose={close} initialFocus=".dialog-header button">
      <section className="profile-library">
        {sourceControls}
        <div className="section-heading">
          <h3>{t('ui.profiles')}</h3>
          {(!snapshot.hasUnsupportedProfiles || snapshot.profiles.length > 0) && (
            <p>{hint ?? t('ui.profilesHint')}</p>
          )}
          {snapshot.hasUnsupportedProfiles && (
            <p role="status">{t('ui.unsupportedProfilesHidden')}</p>
          )}
        </div>
        <div className="library-toolbar">
          <div className="button-group" role="group" aria-label={t('ui.exportImport')}>
            {fileImport && (
              <>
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
                    setMode(null);
                    setBusy(true);
                    setSummary('');
                    void fileImport
                      .read(file)
                      .then(setSummary)
                      .finally(() => setBusy(false));
                  }}
                />
              </>
            )}
            <button
              disabled={busy}
              onClick={() => {
                setMode('import');
                setContent('');
                setSummary('');
              }}
            >
              {!fileImport && <Icon name="FileInput" />}
              {fileImport?.pasteLabel ?? t('library.import')}
            </button>
            <button
              disabled={busy || !canExport}
              onClick={() => {
                setBusy(true);
                void run({ action: 'save-export', kind: 'profiles' }).finally(() => setBusy(false));
              }}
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
        <p className="muted small">{archiveHint ?? t('library.archiveWarning')}</p>
        <label className="search-field">
          <Icon name="Search" />
          <input
            aria-label={t('library.search')}
            placeholder={t('ui.sourceSearch')}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        </label>
        {mode === 'folder' ? (
          <form
            className="inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
              if (
                !name ||
                /[\\/]/u.test(name) ||
                [...name].some((character) => character.charCodeAt(0) < 32) ||
                folders.some((folder) => folder.toLocaleLowerCase() === name.toLocaleLowerCase())
              ) {
                setFolderError(true);
                return;
              }
              setBusy(true);
              void run({ action: 'create-profile-folder', name })
                .then((result) => {
                  if (result) setMode(null);
                })
                .finally(() => setBusy(false));
            }}
          >
            <label>
              {t('ui.folderName')}
              <input autoFocus name="name" maxLength={100} required disabled={busy} />
            </label>
            {folderError ? (
              <p role="alert" className="inline-error">
                {t('ui.folderError')}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button type="button" disabled={busy} onClick={() => setMode(null)}>
                {t('ui.cancel')}
              </button>
              <button className="primary" disabled={busy}>
                {t('ui.create')}
              </button>
            </div>
          </form>
        ) : null}
        {mode === 'import' ? (
          <section className="inline-form">
            {!fileImport && (
              <label>
                {t('library.chooseFile')}
                <input
                  className="file-picker"
                  type="file"
                  accept=".json,application/json"
                  disabled={busy}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    setContent('');
                    setSummary('');
                    if (!file) return;
                    if (file.size > 1048576) {
                      setSummary(t('library.validation'));
                      return;
                    }
                    void file
                      .text()
                      .then(setContent)
                      .catch(() => setSummary(t('library.validation')));
                  }}
                />
              </label>
            )}
            <label>
              {t('library.content')}
              <textarea
                rows={5}
                maxLength={1048576}
                value={content}
                disabled={busy}
                onChange={(event) => setContent(event.currentTarget.value)}
              />
            </label>
            <div className="dialog-actions">
              <button disabled={busy} onClick={() => setMode(null)}>
                {t('ui.cancel')}
              </button>
              <button
                className="primary"
                disabled={busy || !content.trim()}
                onClick={() => {
                  setBusy(true);
                  void run({ action: 'import-profiles', content })
                    .then((result) => {
                      if (result?.importSummary) {
                        setSummary(t('library.summary', result.importSummary));
                        setContent('');
                        setMode(null);
                      }
                    })
                    .finally(() => setBusy(false));
                }}
              >
                {t('library.importConfirm')}
              </button>
            </div>
          </section>
        ) : null}
        <ProfileGroups
          snapshot={snapshot}
          search={search}
          busy={busy}
          onOpen={onOpen}
          showConnect={showConnect}
          actions={{
            onEdit: setEditor,
            onDuplicate: (id, name) => void duplicate(id, name),
            onRemove: setRemoving,
          }}
        />
        {removing ? (
          <Dialog
            title={t('library.remove')}
            className="confirmation-dialog"
            initialFocus='[data-dialog-result="ok"]'
            onClose={(result) => {
              if (busy) return;
              if (result === 'cancel') {
                setRemoving(null);
                return;
              }
              setBusy(true);
              void run({ action: 'delete-profile', profileId: removing })
                .then((response) => {
                  if (response) setRemoving(null);
                })
                .finally(() => setBusy(false));
            }}
          >
            <p>
              {t('library.removeWarning')}{' '}
              {snapshot.profiles.find((item) => item.id === removing)?.name}
            </p>
            <div className="dialog-actions">
              <button type="button" data-dialog-result="cancel" disabled={busy}>
                {t('ui.cancel')}
              </button>
              <button className="destructive" disabled={busy} type="button" data-dialog-result="ok">
                {t('operations.confirm')}
              </button>
            </div>
            {errorKey ? (
              <p role="alert" className="inline-error">
                {t(errorKey)}
              </p>
            ) : null}
          </Dialog>
        ) : null}
        {summary ? <p role="status">{summary}</p> : null}
        {errorKey ? (
          <p role="alert" className="inline-error">
            {t(errorKey)}
          </p>
        ) : null}
      </section>
      <div className="dialog-actions dialog-footer">
        <button disabled={busy} onClick={close}>
          {t('library.close')}
        </button>
      </div>
    </Dialog>
  );
};
