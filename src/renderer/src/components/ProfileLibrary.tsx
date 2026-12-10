import type { WorkspaceSnapshot } from '@shared/ipc/workspace';
import { isSshProfile } from '@shared/models/connection-profile';
import { useTranslation } from 'react-i18next';
import { ConnectionEditor } from './ConnectionEditor';
import { ProfileLibraryDialog } from './ProfileLibraryDialog';
import type { WorkspaceRunner } from './useWorkspaceService';

export const ProfileLibrary = ({
  snapshot,
  run,
  errorKey,
  onClose,
  onOpen,
}: {
  readonly snapshot: WorkspaceSnapshot;
  readonly run: WorkspaceRunner;
  readonly errorKey: string | null;
  readonly onClose: () => void;
  readonly onOpen: (profileId: string) => void;
}) => {
  const { t } = useTranslation();
  return (
    <ProfileLibraryDialog
      snapshot={{
        profiles: snapshot.profiles.map((item) => ({
          id: item.id,
          name: item.name,
          kind: item.kind,
          detail:
            isSshProfile(item) || item.kind === 'ftp'
              ? `${item.username}@${item.host}`
              : item.kind === 'icloud' || item.kind === 'google'
                ? item.remote
                  ? `${item.remote}:`
                  : t('google.chooseRemote')
                : item.kind === 'webdav'
                  ? item.url
                  : item.kind === 'mailru'
                    ? item.username
                    : item.kind === 'yandex'
                      ? (item.accountName ?? t('yandex.signedOut'))
                      : item.bucket || item.endpoint || item.region,
        })),
        profileFolders: snapshot.profileFolders,
        profileGroups: snapshot.profileGroups,
        hasUnsupportedProfiles: snapshot.hasUnsupportedProfiles,
      }}
      run={run}
      errorKey={errorKey}
      onClose={onClose}
      onOpen={onOpen}
      renderEditor={(id, close) => (
        <ConnectionEditor
          key={id}
          profile={snapshot.profiles.find((item) => item.id === id)}
          snapshot={snapshot}
          run={run}
          errorKey={errorKey}
          onClose={close}
        />
      )}
    />
  );
};
