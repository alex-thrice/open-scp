import { useState, type ReactNode } from 'react';
import type { WorkspaceResult } from '@shared/ipc/workspace';
import type { SshConnectionProfile } from '@shared/models/connection-profile';
import type { WorkspaceRunner } from './useWorkspaceService';
import { useProfileConnectionTest } from './useProfileConnectionTest';
import { SshConnectionForm } from './SshConnectionForm';

export const ConnectionForm = ({
  profile,
  kind = profile?.kind ?? 'sftp',
  run,
  onClose,
  onConfirm,
  errorKey,
  editorControls,
  afterSave,
  initialName,
}: {
  readonly profile: SshConnectionProfile | undefined;
  readonly kind?: SshConnectionProfile['kind'];
  readonly run: WorkspaceRunner;
  readonly onClose: () => void;
  readonly onConfirm?: () => void;
  readonly errorKey: string | null;
  readonly editorControls?: ReactNode;
  readonly afterSave?: (result: WorkspaceResult) => Promise<boolean>;
  readonly initialName?: string;
}) => {
  const [createdId, setCreatedId] = useState<string | null>(null);
  const connectionTest = useProfileConnectionTest(run, errorKey);
  return (
    <SshConnectionForm
      profile={profile}
      initialName={initialName}
      editorControls={editorControls}
      onClose={onClose}
      feedback={connectionTest.feedback}
      testing={connectionTest.isTesting}
      onReset={connectionTest.reset}
      onTest={connectionTest.submitTest}
      pickPrivateKey={async () => (await run({ action: 'pick-private-key' }))?.privateKeyPath}
      onSave={async (profileDraft, secret) => {
        const shouldTest = connectionTest.isTestSubmission();
        const result = await run({
          action: 'save-profile',
          ...(kind === 'scp' ? { kind } : {}),
          profile: { ...profileDraft, id: profileDraft.id ?? createdId },
          ...(secret === '' || profileDraft.authMode === 'agent' ? {} : { secret }),
        });
        if (!result) return;
        if (result.savedProfileId) setCreatedId(result.savedProfileId);
        if (afterSave && !(await afterSave(result))) return;
        if (shouldTest && result.savedProfileId) await connectionTest.test(result.savedProfileId);
        else (onConfirm ?? onClose)();
      }}
    />
  );
};
