import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ProfileLibraryDialog,
  type LibraryRunner,
  type LibrarySnapshot,
} from '@renderer/components/ProfileLibraryDialog';
import { SshConnectionForm } from '@renderer/components/SshConnectionForm';
import { Dialog } from '@renderer/components/Dialog';
import { Icon } from '@renderer/components/Icon';
import { FtpConnectionFields } from '@renderer/components/FtpConnectionForm';
import { S3ProfileFields } from '@renderer/components/S3ConnectionForm';
import {
  WebDavAddressFields,
  WebDavDirectoryFields,
} from '@renderer/components/WebDavConnectionForm';
import { protocolName } from '@renderer/components/workspace-layout';
import './profileMessages';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import {
  createWebProfile,
  describeProfile,
  exportWebProfiles,
  mergeWebProfiles,
  parseDesktopProfiles,
  type WebProfile,
} from './profiles';
import type { Preferences } from './storage';
import type { Desktop } from './useDesktop';
import type { EnterpriseLibraryControls } from './CorporateConnections';
import { EnterpriseLibraryDialog } from './EnterpriseLibraryDialog';
import { DesktopButtons, readImportFile, type ImportData } from './ImportButtons';

export const browserFolders = (settings: Preferences) => [
  ...new Set(
    [...(settings.folders ?? []), ...settings.profiles.map((profile) => profile.group)].filter(
      Boolean,
    ),
  ),
];

export const librarySnapshot = (
  settings: Preferences,
  desktop: readonly WebProfile[],
  browserLabel: string,
): LibrarySnapshot => {
  const group = (source: string, folder: string) => [source, folder].filter(Boolean).join(' / ');
  const items = [...settings.profiles, ...desktop];
  const readOnly = new Set(desktop.map((item) => item.id));
  return {
    profiles: items.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      detail: describeProfile(item),
      readOnly: readOnly.has(item.id),
    })),
    profileGroups: Object.fromEntries(
      items.map((item) => [
        item.id,
        group(readOnly.has(item.id) ? 'OpenSCP Desktop' : browserLabel, item.group),
      ]),
    ),
    profileFolders: browserFolders(settings).map((folder) => group(browserLabel, folder)),
  };
};

const downloadArchive = (settings: Preferences) => {
  const text = exportWebProfiles(settings.profiles, browserFolders(settings));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  link.download = 'openscp-profiles.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

export const BrowserLibrary = ({
  snapshot,
  settings,
  update,
  onClose,
  onOpen,
  onConnect,
  allProfiles,
  desktop,
  activeSession,
  applyImport,
  enterprise,
  onImportError,
}: {
  snapshot: LibrarySnapshot;
  settings: Preferences;
  update: (value: Preferences) => void;
  onClose: () => void;
  onOpen: (id: string) => void;
  onConnect: (profile: WebProfile) => void;
  allProfiles: readonly WebProfile[];
  desktop: Desktop;
  activeSession?:
    { name: string; side: 'left' | 'right'; busy: boolean; disconnect: () => void } | undefined;
  applyImport: (data: ImportData) => string;
  enterprise?: EnterpriseLibraryControls;
  onImportError: (message: string) => void;
}) => {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const folders = browserFolders(settings);
  const { profiles } = settings;
  const run: LibraryRunner = async (request) => {
    setError(null);
    switch (request.action) {
      case 'clone-profile': {
        const original = allProfiles.find((item) => item.id === request.profileId);
        if (!original) return;
        const copy = { ...original, id: crypto.randomUUID(), name: request.name };
        update({ ...settings, profiles: [...profiles, copy] });
        return { savedProfileId: copy.id };
      }
      case 'delete-profile':
        if (!profiles.some((profile) => profile.id === request.profileId)) return;
        update({
          ...settings,
          profiles: profiles.filter((profile) => profile.id !== request.profileId),
        });
        return {};
      case 'create-profile-folder':
        if (folders.some((name) => name.toLocaleLowerCase() === request.name.toLocaleLowerCase())) {
          setError('ui.folderError');
          return;
        }
        update({ ...settings, folders: [...folders, request.name] });
        return {};
      case 'import-profiles': {
        try {
          const archive = parseDesktopProfiles(request.content);
          const merged = mergeWebProfiles(profiles, archive.profiles);
          const imported = merged.length - profiles.length;
          update({
            ...settings,
            profiles: merged,
            folders: [...new Set([...folders, ...archive.folders])],
          });
          return {
            importSummary: {
              imported,
              skipped: archive.skipped,
              conflicts: archive.profiles.length - imported,
            },
          };
        } catch {
          setError('web.invalid');
          return;
        }
      }
      case 'save-export':
        if (profiles.some((profile) => profile.kind === 's3' && !profile.accessKeyId)) {
          setError('webProfiles.missingKeyId');
          return;
        }
        try {
          downloadArchive(settings);
          return {};
        } catch {
          setError('web.exportFailed');
          return;
        }
    }
  };
  const sessionControls = activeSession && (
    <div className="web-library-source">
      <span>
        <Icon name="Plug" />
        {t('ui.' + activeSession.side)} · {activeSession.name}
      </span>
      <div className="button-group">
        <button disabled={activeSession.busy} onClick={activeSession.disconnect}>
          {t('connections.disconnect')}
        </button>
      </div>
    </div>
  );
  const desktopControls = <DesktopButtons desktop={desktop} />;
  const fileImport = {
    label: t('web.importJson'),
    pasteLabel: t('webProfiles.paste'),
    disabled: desktop.busy,
    read: async (file: File) => {
      setError(null);
      try {
        return applyImport(await readImportFile(file));
      } catch {
        setError('web.invalid');
        onImportError(t('web.invalid'));
        return '';
      }
    },
  };
  const renderEditor = (id: string, close: () => void) => (
    <BrowserEditor
      key={id}
      profile={profiles.find((item) => item.id === id)}
      folders={folders}
      onClose={() => {
        setError(null);
        close();
      }}
      onConnect={onConnect}
      onSave={(profile) => {
        update({
          ...settings,
          profiles: [...profiles.filter((item) => item.id !== profile.id), profile],
        });
        close();
      }}
    />
  );
  const common = {
    snapshot,
    run,
    errorKey: error,
    onClose,
    onOpen,
    canExport: profiles.length > 0 || folders.length > 0,
    fileImport,
    renderEditor,
  };
  if (enterprise) {
    return (
      <EnterpriseLibraryDialog
        {...common}
        corporate={enterprise}
        sessionControls={sessionControls}
        desktopControls={desktopControls}
        folderNames={folders}
      />
    );
  }
  return (
    <ProfileLibraryDialog
      {...common}
      showConnect
      sourceControls={
        <div className="web-library-sources">
          {sessionControls}
          {desktopControls}
        </div>
      }
      hint={t('web.libraryHint')}
      archiveHint={t('web.archiveHint')}
    />
  );
};

const BrowserEditor = ({
  profile,
  folders,
  onClose,
  onConnect,
  onSave,
}: {
  profile: WebProfile | undefined;
  folders: readonly string[];
  onClose: () => void;
  onConnect: (profile: WebProfile) => void;
  onSave: (profile: WebProfile) => void;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  const [group, setGroup] = useState(profile?.group ?? '');
  const [kind, setKind] = useState<WebProfile['kind']>(profile?.kind ?? 'sftp');
  const [name, setName] = useState(profile?.name ?? '');
  const [invalid, setInvalid] = useState(false);
  const submit = (draft: object, complete: (item: WebProfile) => void) => {
    const item = createWebProfile({ ...draft, kind }, group);
    if (
      !item ||
      (item.kind !== 's3' &&
        (!absoluteRemotePathSchema.safeParse(item.initialDirectory).success ||
          !item.username.trim()))
    ) {
      setInvalid(true);
      return;
    }
    complete(profile ? { ...item, id: profile.id } : item);
  };
  const controls = (
    <>
      <label>
        {t('ui.profileGroup')}
        <select
          aria-label={t('ui.profileGroup')}
          value={group}
          onChange={(event) => setGroup(event.currentTarget.value)}
        >
          <option value="">{t('ui.ungrouped')}</option>
          {folders.map((folder) => (
            <option key={folder}>{folder}</option>
          ))}
        </select>
      </label>
      <label>
        {t('ui.profileType')}
        <select
          disabled={!!profile}
          aria-label={t('ui.profileType')}
          value={kind}
          onChange={(event) => {
            const input = event.currentTarget.form?.elements.namedItem('name');
            if (input instanceof HTMLInputElement) setName(input.value);
            setInvalid(false);
            setKind(event.currentTarget.value as WebProfile['kind']);
          }}
        >
          {(['sftp', 'scp', 'ftp', 'webdav', 's3'] as const).map((protocol) => (
            <option key={protocol} value={protocol}>
              {protocolName(protocol)}
            </option>
          ))}
        </select>
      </label>
    </>
  );
  const feedback = invalid && <p role="alert">{t('library.validation')}</p>;
  if (kind === 'sftp' || kind === 'scp')
    return (
      <SshConnectionForm
        profile={profile?.kind === 'sftp' || profile?.kind === 'scp' ? profile : undefined}
        initialName={name}
        onClose={onClose}
        passwordHint={t('web.passwordHint')}
        onSave={(draft) => submit(draft, onSave)}
        onConnect={(draft) => submit(draft, onConnect)}
        onReset={() => setInvalid(false)}
        feedback={feedback}
        editorControls={controls}
      />
    );
  return (
    <Dialog
      title={t('ui.connections')}
      onClose={onClose}
      notice={feedback}
      footer={
        <>
          <button type="button" onClick={onClose}>
            {t('connections.cancel')}
          </button>
          <button type="submit" form={formId}>
            {t('connections.save')}
          </button>
          <button className="primary" value="connect" type="submit" form={formId}>
            {t('connections.submitPassword')}
          </button>
        </>
      }
    >
      <button className="back-button" type="button" onClick={onClose}>
        ← {t('ui.backProfiles')}
      </button>
      {kind === 'ftp' && (
        <div className="inline-error" role="alert">
          {t('ftp.insecureWarning')}
        </div>
      )}
      <form
        id={formId}
        key={kind}
        onInput={() => setInvalid(false)}
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const fields = Object.fromEntries(data);
          const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
          submit(
            {
              ...fields,
              port: Number(data.get('port')),
              timeout: Number(data.get('timeout')),
              forcePathStyle: data.has('forcePathStyle'),
            },
            action === 'connect' ? onConnect : onSave,
          );
        }}
      >
        <label>
          {t('connections.name')}
          <input data-dialog-autofocus name="name" defaultValue={name} maxLength={200} required />
        </label>
        {controls}
        {kind === 'ftp' ? (
          <FtpConnectionFields profile={profile?.kind === 'ftp' ? profile : undefined} />
        ) : kind === 'webdav' ? (
          <>
            <WebDavAddressFields profile={profile?.kind === 'webdav' ? profile : undefined} />
            <small>{t('webdav.passwordHint')}</small>
            <WebDavDirectoryFields profile={profile?.kind === 'webdav' ? profile : undefined} />
          </>
        ) : (
          <S3ProfileFields profile={profile?.kind === 's3' ? profile : undefined} />
        )}
        <small>{t(kind === 's3' ? 'webProfiles.keys' : 'webProfiles.password')}</small>
      </form>
    </Dialog>
  );
};
