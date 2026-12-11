import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProfileDraft } from '@shared/ipc/workspace';
import type { SshConnectionProfile } from '@shared/models/connection-profile';
import { Dialog } from './Dialog';
import { PasswordInput } from './PasswordInput';

type FormProfile = Pick<
  SshConnectionProfile,
  'id' | 'name' | 'host' | 'username' | 'port' | 'timeout' | 'keepalive' | 'initialDirectory'
> &
  Partial<Pick<SshConnectionProfile, 'authentication'>>;

export const SshConnectionForm = ({
  profile,
  initialName,
  editorControls,
  onClose,
  onSave,
  onConnect,
  feedback,
  testing = false,
  onReset,
  onTest,
  pickPrivateKey,
  passwordHint,
}: {
  profile: FormProfile | undefined;
  initialName?: string | undefined;
  editorControls?: ReactNode;
  onClose: () => void;
  onSave: (draft: ProfileDraft, secret: string) => Promise<void> | void;
  onConnect?: (draft: ProfileDraft) => Promise<void> | void;
  feedback?: ReactNode;
  testing?: boolean;
  onReset?: () => void;
  onTest?: (form: HTMLFormElement | null) => void;
  pickPrivateKey?: () => Promise<string | null | undefined>;
  passwordHint?: string;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  const [authMode, setAuthMode] = useState(
    profile?.authentication?.method ?? (pickPrivateKey ? 'agent' : 'password'),
  );
  const [isSaving, setIsSaving] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const isBusy = isSaving || testing;
  const keyInput = useRef<HTMLInputElement>(null);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    onReset?.();
    if (!form.checkValidity()) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const data = new FormData(form);
    const secretInput = form.elements.namedItem('secret') as HTMLInputElement;
    const secret = secretInput?.value ?? '';
    if (secretInput) secretInput.value = '';
    setIsSaving(true);
    try {
      const draft: ProfileDraft = {
        id: profile?.id ?? null,
        name: String(data.get('name')),
        host: String(data.get('host')),
        port: Number(data.get('port')),
        username: String(data.get('username')),
        initialDirectory: String(data.get('initialDirectory')),
        timeout: Number(data.get('timeout')),
        keepalive: Number(data.get('keepalive')),
        authMode,
        privateKeyPath: keyInput.current?.value ?? '',
      };
      if (
        onConnect &&
        (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'connect'
      )
        await onConnect(draft);
      else await onSave(draft, secret);
    } finally {
      setIsSaving(false);
    }
  };
  return (
    <Dialog
      title={t('ui.connections')}
      notice={feedback}
      footer={
        <>
          <button disabled={isBusy} type="button" onClick={onClose}>
            {t('connections.cancel')}
          </button>
          {onTest && (
            <button
              disabled={isBusy}
              type="button"
              form={formId}
              onClick={(event) => onTest(event.currentTarget.form)}
            >
              {t('connections.test')}
            </button>
          )}
          <button
            className={onConnect ? '' : 'primary'}
            disabled={isBusy}
            type="submit"
            form={formId}
          >
            {t('connections.save')}
          </button>
          {onConnect && (
            <button
              className="primary"
              value="connect"
              disabled={isBusy}
              type="submit"
              form={formId}
            >
              {t('connections.submitPassword')}
            </button>
          )}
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
      <form id={formId} noValidate onInput={onReset} onSubmit={(event) => void save(event)}>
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
        <div className="form-columns form-columns--host">
          <label>
            {t('connections.host')}
            <input defaultValue={profile?.host ?? ''} name="host" required />
          </label>
          <label>
            {t('connections.port')}
            <input
              defaultValue={profile?.port ?? 22}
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
        {pickPrivateKey ? (
          <>
            <label>
              {t('connections.authMode')}
              <select
                aria-label={t('connections.authMode')}
                value={authMode}
                onChange={(event) => setAuthMode(event.currentTarget.value as typeof authMode)}
              >
                <option value="password">{t('connections.password')}</option>
                <option value="private-key">{t('connections.privateKey')}</option>
                <option value="agent">{t('connections.agent')}</option>
              </select>
            </label>
            <label hidden={authMode !== 'private-key'}>
              {t('connections.privateKey')}
              <input
                defaultValue={
                  profile?.authentication?.method === 'private-key'
                    ? profile.authentication.privateKeyPath
                    : ''
                }
                name="privateKeyPath"
                ref={keyInput}
              />
              <button
                type="button"
                onClick={() =>
                  void pickPrivateKey().then((path) => {
                    if (path && keyInput.current) keyInput.current.value = path;
                  })
                }
              >
                {t('connections.browse')}
              </button>
            </label>
            <div className="form-field" hidden={authMode === 'agent'}>
              <label htmlFor={`${formId}-secret`}>
                {t(authMode === 'private-key' ? 'connections.passphrase' : 'connections.password')}
              </label>
              <PasswordInput
                key={authMode}
                id={`${formId}-secret`}
                autoComplete="off"
                name="secret"
              />
            </div>
            <small>{t('connections.secretHint')}</small>
          </>
        ) : (
          <small>{passwordHint}</small>
        )}
        <details className="advanced-fields">
          <summary>{t('ui.advanced')}</summary>
          <label>
            {t('connections.initialDirectory')}
            <input
              defaultValue={profile?.initialDirectory ?? '/'}
              name="initialDirectory"
              required
            />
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
          <label>
            {t('connections.keepalive')}
            <input
              defaultValue={profile?.keepalive ?? 10000}
              min={1000}
              max={120000}
              name="keepalive"
              type="number"
              required
            />
          </label>
        </details>
      </form>
    </Dialog>
  );
};
