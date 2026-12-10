import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { WebDavConnectionProfile } from '@shared/models/connection-profile';
import type { WebDavProfileDraft } from '@shared/models/webdav-profile';
import type { WorkspaceResult } from '@shared/ipc/workspace';
import { Dialog } from './Dialog';
import { PasswordInput } from './PasswordInput';
import { useProfileConnectionTest } from './useProfileConnectionTest';
import type { WorkspaceRunner } from './useWorkspaceService';

export const WebDavConnectionForm = ({
  profile,
  profileId,
  run,
  runLogin,
  onClose,
  onConfirm,
  errorKey,
  editorControls,
  afterSave,
  initialName,
}: {
  readonly profile: WebDavConnectionProfile | undefined;
  readonly profileId?: string;
  readonly run: WorkspaceRunner;
  readonly runLogin: WorkspaceRunner;
  readonly onClose: () => void;
  readonly onConfirm?: () => void;
  readonly errorKey: string | null;
  readonly editorControls?: ReactNode;
  readonly afterSave?: (result: WorkspaceResult) => Promise<boolean>;
  readonly initialName?: string;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  const [id] = useState(() => profileId ?? profile?.id ?? crypto.randomUUID());
  const [mode, setMode] = useState<WebDavProfileDraft['authMode']>(
    profile?.authentication.method ?? 'password',
  );
  const [serverUrl, setServerUrl] = useState(profile?.serverUrl ?? '');
  const [savedBrowserAccount, setSavedBrowserAccount] = useState(
    profile?.authentication.method === 'browser'
      ? { serverUrl: profile.serverUrl, url: profile.url, username: profile.username }
      : undefined,
  );
  const [login, setLogin] = useState<WorkspaceResult['webdavLogin']>();
  const request = useRef<string | null>(null);
  const serverInput = useRef<HTMLInputElement>(null);
  const [waiting, setWaiting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loginFailed, setLoginFailed] = useState(false);
  const feedbackKey =
    loginFailed && errorKey === 'errors.provider.unsupported'
      ? 'webdav.browserUnsupported'
      : errorKey;
  const connectionTest = useProfileConnectionTest(run, feedbackKey);
  const busy = saving || connectionTest.isTesting;
  const account =
    login ??
    (savedBrowserAccount?.serverUrl === serverUrl.trim() ? savedBrowserAccount : undefined);
  const canSave = !busy && !waiting && (mode === 'password' || !!account);

  useEffect(
    () => () => {
      if (request.current) {
        void runLogin({ action: 'webdav-login-cancel', requestId: request.current });
        request.current = null;
      }
    },
    [runLogin],
  );

  const cancelLogin = () => {
    const requestId = request.current;
    request.current = null;
    setLogin(undefined);
    setLoginFailed(false);
    setWaiting(false);
    if (requestId) void runLogin({ action: 'webdav-login-cancel', requestId });
  };
  const authorize = async () => {
    if (!serverInput.current?.reportValidity() || waiting) return;
    cancelLogin();
    const requestId = crypto.randomUUID();
    request.current = requestId;
    setWaiting(true);
    connectionTest.reset();
    try {
      const result = await runLogin({
        action: 'webdav-login',
        profileId: id,
        serverUrl: serverUrl.trim(),
        requestId,
      });
      if (request.current !== requestId) return;
      setLogin(result?.webdavLogin);
      if (!result?.webdavLogin) {
        request.current = null;
        setLoginFailed(true);
      }
    } finally {
      if (!request.current || request.current === requestId) setWaiting(false);
    }
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    const form = event.currentTarget;
    setLoginFailed(false);
    const test = connectionTest.isTestSubmission();
    connectionTest.reset();
    if (!form.checkValidity()) return;
    const data = new FormData(form);
    const passwordInput = form.elements.namedItem('password');
    let password;
    if (passwordInput instanceof HTMLInputElement) {
      password = passwordInput.value;
      passwordInput.value = '';
    }
    const draft: WebDavProfileDraft = {
      id,
      name: String(data.get('name')),
      authMode: mode,
      initialDirectory: String(data.get('initialDirectory')),
      timeout: Number(data.get('timeout')),
      url: mode === 'browser' && account ? account.url : String(data.get('url')).trim(),
      username:
        mode === 'browser' && account ? account.username : String(data.get('username')).trim(),
      ...(mode === 'browser' ? { serverUrl: serverUrl.trim() } : {}),
    };
    setSaving(true);
    try {
      const result = await run({
        action: 'save-webdav-profile',
        profile: draft,
        ...(password ? { password } : {}),
        ...(mode === 'browser' && login ? { webdavCredentialId: login.credentialId } : {}),
      });
      if (!result?.savedProfileId) return;
      if (mode === 'browser') {
        request.current = null;
        setLogin(undefined);
        setSavedBrowserAccount({
          serverUrl: draft.serverUrl,
          url: draft.url,
          username: draft.username,
        });
      } else setSavedBrowserAccount(undefined);
      if (afterSave && !(await afterSave(result))) return;
      if (test) await connectionTest.test(result.savedProfileId);
      else (onConfirm ?? onClose)();
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={t('webdav.profile')}
      notice={connectionTest.feedback}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose}>
            {t('connections.cancel')}
          </button>
          <button
            type="button"
            disabled={!canSave}
            form={formId}
            onClick={(event) => connectionTest.submitTest(event.currentTarget.form)}
          >
            {t('connections.test')}
          </button>
          <button className="primary" type="submit" disabled={!canSave} form={formId}>
            {t('connections.save')}
          </button>
        </>
      }
    >
      {editorControls && (
        <button className="back-button" type="button" disabled={busy} onClick={onClose}>
          ← {t('ui.backProfiles')}
        </button>
      )}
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
            name="name"
            defaultValue={profile?.name ?? initialName ?? ''}
            maxLength={200}
            required
          />
        </label>
        {editorControls}
        <label>
          {t('connections.authMode')}
          <select
            value={mode}
            disabled={busy}
            onChange={(event) => {
              cancelLogin();
              setMode(event.currentTarget.value === 'browser' ? 'browser' : 'password');
            }}
          >
            <option value="password">{t('webdav.passwordMode')}</option>
            <option value="browser">{t('webdav.browserMode')}</option>
          </select>
        </label>
        {mode === 'browser' ? (
          <>
            <label>
              {t('webdav.serverUrl')}
              <input
                ref={serverInput}
                type="url"
                pattern="https://.+"
                placeholder="https://cloud.example.org/office"
                value={serverUrl}
                required
                disabled={busy || waiting}
                onChange={(event) => {
                  cancelLogin();
                  setServerUrl(event.currentTarget.value);
                }}
              />
            </label>
            {account && <p role="status">{t('webdav.account', { username: account.username })}</p>}
            {waiting ? (
              <>
                <p role="status">{t('webdav.waiting')}</p>
                <button type="button" onClick={cancelLogin}>
                  {t('webdav.cancelLogin')}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy || !serverUrl.trim()}
                onClick={() => void authorize()}
              >
                {t('webdav.openBrowser')}
              </button>
            )}
          </>
        ) : (
          <>
            <WebDavAddressFields profile={profile} />
            <div className="form-field">
              <label htmlFor={formId + '-password'}>{t('connections.password')}</label>
              <PasswordInput
                id={formId + '-password'}
                name="password"
                autoComplete="off"
                aria-describedby={formId + '-password-hint'}
              />
            </div>
            <small id={formId + '-password-hint'}>{t('webdav.passwordHint')}</small>
          </>
        )}
        <WebDavDirectoryFields profile={profile} />
      </form>
    </Dialog>
  );
};

export const WebDavAddressFields = ({
  profile,
}: {
  readonly profile: Pick<WebDavConnectionProfile, 'url' | 'username'> | undefined;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  return (
    <>
      <label>
        {t('webdav.url')}
        <input
          type="url"
          name="url"
          aria-describedby={formId + '-url-hint'}
          pattern="https://.+"
          placeholder="https://cloud.example.org/dav/"
          defaultValue={profile?.url ?? ''}
          required
        />
      </label>
      <small id={formId + '-url-hint'}>{t('webdav.urlHint')}</small>
      <label>
        {t('connections.username')}
        <input
          name="username"
          autoComplete="username"
          defaultValue={profile?.username ?? ''}
          required
        />
      </label>
    </>
  );
};

export const WebDavDirectoryFields = ({
  profile,
}: {
  readonly profile: Pick<WebDavConnectionProfile, 'initialDirectory' | 'timeout'> | undefined;
}) => {
  const { t } = useTranslation();
  return (
    <details className="advanced-fields">
      <summary>{t('ui.advanced')}</summary>
      <label>
        {t('connections.initialDirectory')}
        <input name="initialDirectory" defaultValue={profile?.initialDirectory ?? '/'} required />
      </label>
      <label>
        {t('connections.timeout')}
        <input
          name="timeout"
          type="number"
          defaultValue={profile?.timeout ?? 20000}
          min={1000}
          max={120000}
          required
        />
      </label>
    </details>
  );
};
