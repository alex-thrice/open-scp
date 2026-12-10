import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FtpConnectionProfile } from '@shared/models/connection-profile';
import type { WorkspaceResult } from '@shared/ipc/workspace';
import type { WorkspaceRunner } from './useWorkspaceService';
import { Dialog } from './Dialog';
import { PasswordInput } from './PasswordInput';
import { Icon } from './Icon';
import { useProfileConnectionTest } from './useProfileConnectionTest';

export const FtpConnectionForm = ({
  profile,
  run,
  onClose,
  onConfirm,
  errorKey,
  editorControls,
  afterSave,
  initialName,
}: {
  readonly profile: FtpConnectionProfile | undefined;
  readonly run: WorkspaceRunner;
  readonly onClose: () => void;
  readonly onConfirm?: () => void;
  readonly errorKey: string | null;
  readonly editorControls?: ReactNode;
  readonly afterSave?: (result: WorkspaceResult) => Promise<boolean>;
  readonly initialName?: string;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const connectionTest = useProfileConnectionTest(run, errorKey);
  const isBusy = isSaving || connectionTest.isTesting;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const shouldTest = connectionTest.isTestSubmission();
    connectionTest.reset();
    if (!form.checkValidity()) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const data = new FormData(form);
    const passwordInput = form.elements.namedItem('password') as HTMLInputElement;
    const password = passwordInput.value;
    passwordInput.value = '';
    setIsSaving(true);
    try {
      const result = await run({
        action: 'save-ftp-profile',
        profile: {
          id: profile?.id ?? createdId,
          name: String(data.get('name')),
          host: String(data.get('host')),
          port: Number(data.get('port')),
          username: String(data.get('username')),
          initialDirectory: String(data.get('initialDirectory')),
          timeout: Number(data.get('timeout')),
        },
        ...(password ? { password } : {}),
      });
      if (result) {
        if (result.savedProfileId) setCreatedId(result.savedProfileId);
        if (afterSave && !(await afterSave(result))) return;
        if (shouldTest && result.savedProfileId) await connectionTest.test(result.savedProfileId);
        else (onConfirm ?? onClose)();
      }
    } finally {
      setIsSaving(false);
    }
  };
  return (
    <Dialog
      title={t('ui.connections')}
      notice={connectionTest.feedback}
      footer={
        <>
          <button disabled={isBusy} type="button" onClick={onClose}>
            {t('connections.cancel')}
          </button>
          <button
            disabled={isBusy}
            type="button"
            form={formId}
            onClick={(event) => connectionTest.submitTest(event.currentTarget.form)}
          >
            {t('connections.test')}
          </button>
          <button className="primary" disabled={isBusy} type="submit" form={formId}>
            {t('connections.save')}
          </button>
        </>
      }
      onClose={() => {
        if (!isBusy) onClose();
      }}
    >
      {editorControls ? (
        <button className="back-button" type="button" disabled={isBusy} onClick={onClose}>
          ← {t('ui.backProfiles')}
        </button>
      ) : null}
      {invalid ? <p role="alert">{t('library.validation')}</p> : null}
      <div className="inline-error" role="alert">
        <Icon name="Plug" />
        {t('ftp.insecureWarning')}
      </div>
      <form
        id={formId}
        noValidate
        onInput={connectionTest.reset}
        onSubmit={(event) => void save(event)}
      >
        <label>
          {t('connections.name')}
          <input
            data-dialog-autofocus
            defaultValue={profile?.name ?? initialName ?? ''}
            name="name"
            required
          />
        </label>
        {editorControls}
        <FtpConnectionFields profile={profile}>
          <div className="form-field">
            <label htmlFor={`${formId}-password`}>{t('connections.password')}</label>
            <PasswordInput id={`${formId}-password`} autoComplete="off" name="password" />
          </div>
          <small>{t('connections.secretHint')}</small>
        </FtpConnectionFields>
      </form>
    </Dialog>
  );
};

export const FtpConnectionFields = ({
  profile,
  children,
}: {
  readonly profile:
    | Pick<FtpConnectionProfile, 'host' | 'port' | 'username' | 'initialDirectory' | 'timeout'>
    | undefined;
  readonly children?: ReactNode;
}) => {
  const { t } = useTranslation();
  return (
    <>
      <div className="form-columns form-columns--host">
        <label>
          {t('connections.host')}
          <input defaultValue={profile?.host ?? ''} name="host" required />
        </label>
        <label>
          {t('connections.port')}
          <input
            defaultValue={profile?.port ?? 21}
            max={65535}
            min={1}
            name="port"
            required
            type="number"
          />
        </label>
      </div>
      <label>
        {t('connections.username')}
        <input
          autoComplete="username"
          defaultValue={profile?.username ?? ''}
          name="username"
          required
        />
      </label>
      {children}
      <details className="advanced-fields">
        <summary>{t('ui.advanced')}</summary>
        <label>
          {t('connections.initialDirectory')}
          <input defaultValue={profile?.initialDirectory ?? '/'} name="initialDirectory" required />
        </label>
        <label>
          {t('connections.timeout')}
          <input
            defaultValue={profile?.timeout ?? 20000}
            min={1000}
            max={120000}
            name="timeout"
            type="number"
            required
          />
        </label>
      </details>
    </>
  );
};
