import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '@renderer/components/Dialog';
import { PasswordInput } from '@renderer/components/PasswordInput';
import type { EnterpriseCredentialPrompt } from '@shared/enterprise-catalog';
import { disconnect, type RemoteSession } from './api';
import { connectEnterprise, EnterpriseConnectionError } from './enterprise';
import { VaultAccess, useVault, vault } from './VaultSettings';
import { corporateVaultItem, type CorporateCredentials } from './vault';

interface PromptProps {
  connectionId: string;
  name: string;
  initial: EnterpriseCredentialPrompt;
  onClose: () => void;
  onDenied: () => void;
  onConnected: (session: RemoteSession, saveFailed: boolean) => void;
}

export function EnterpriseCredentialDialog({
  connectionId,
  name,
  initial,
  onClose,
  onDenied,
  onConnected,
}: PromptProps) {
  const { t } = useTranslation();
  const id = useId();
  const formId = useId();
  const [challenge, setChallenge] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
  const [problem, setProblem] = useState('');
  const operation = useRef<AbortController | null>(null);
  const passwords = useVault(true);
  const item = corporateVaultItem(connectionId, challenge, name);
  const canSave = passwords.phase === 'unlocked';
  const saved =
    canSave && !manual && passwords.items.some(({ id: savedId }) => savedId === item.id);
  useEffect(() => () => operation.current?.abort(), []);

  const run = async (entered?: CorporateCredentials, remember = false) => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    setBusy(true);
    setProblem('');
    try {
      let credentials = entered;
      if (!credentials) {
        try {
          credentials = await vault.corporateCredentials(item.id);
        } catch {
          if (!signal.aborted) {
            setManual(true);
            setProblem('vault.changed');
          }
          return;
        }
      }
      signal.throwIfAborted();

      let session: RemoteSession;
      let usedCredentials = true;
      try {
        session = await connectEnterprise(connectionId, signal, {
          scope: challenge.scope,
          ...credentials,
        });
      } catch (error) {
        if (
          !(error instanceof EnterpriseConnectionError) ||
          error.code !== 'credentials_not_expected'
        )
          throw error;
        signal.throwIfAborted();
        usedCredentials = false;
        session = await connectEnterprise(connectionId, signal);
      }

      let saveFailed = false;
      if (usedCredentials && remember && !signal.aborted) {
        try {
          await vault.saveCorporate(item, credentials);
        } catch {
          saveFailed = true;
        }
      }
      if (signal.aborted) void disconnect(session.sessionId).catch(() => undefined);
      else onConnected(session, saveFailed);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof EnterpriseConnectionError) {
        if (error.challenge) {
          setChallenge(error.challenge);
          setManual(true);
          setProblem('web.enterpriseCredentialsChanged');
          return;
        }
        if (error.status === 403 || error.status === 404) {
          onDenied();
          return;
        }
        if (error.code === 'authentication_failed') {
          setManual(true);
          setProblem('web.enterpriseAuthenticationFailed');
          return;
        }
        if (error.status === 503) {
          setProblem('web.enterpriseUnavailable');
          return;
        }
      }
      setProblem('web.enterpriseConnectionFailed');
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (!signal.aborted) setBusy(false);
      }
    }
  };

  const close = () => {
    operation.current?.abort();
    onClose();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (operation.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = String(values.get('password') ?? '');
    const username =
      challenge.mode === 'username-password' ? String(values.get('username') ?? '') : undefined;
    if (!password || username === '') return;
    form.reset();
    void run(
      { password, ...(username !== undefined && { username }) },
      canSave && values.has('remember'),
    );
  };
  return (
    <Dialog
      title={t('connections.passwordPromptTitle')}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close}>
            {t('connections.cancel')}
          </button>
          {saved ? (
            <button
              type="button"
              className="primary"
              disabled={busy || passwords.busy}
              onClick={() => void run()}
            >
              {t('connections.submitPassword')}
            </button>
          ) : (
            <button type="submit" className="primary" form={formId} disabled={busy}>
              {t('connections.submitPassword')}
            </button>
          )}
        </>
      }
    >
      <div className="web-form">
        <p>
          <strong>{name}</strong>
        </p>
        <p>{t('web.enterpriseCredentialsHint')}</p>
        {saved ? (
          <>
            <p>{t('vault.saved')}</p>
            <div className="button-group">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setManual(true);
                  setProblem('');
                }}
              >
                {t('vault.manual')}
              </button>
            </div>
          </>
        ) : (
          <>
            <VaultAccess disabled={busy} />
            <form key={item.id} id={formId} autoComplete="off" onSubmit={submit}>
              {challenge.mode === 'username-password' && (
                <div className="form-field">
                  <label htmlFor={id + '-username'}>{t('connections.username')}</label>
                  <input
                    id={id + '-username'}
                    name="username"
                    type="text"
                    maxLength={320}
                    required
                    disabled={busy}
                    autoComplete="off"
                  />
                </div>
              )}
              <div className="form-field">
                <label htmlFor={id + '-password'}>{t('connections.password')}</label>
                <PasswordInput
                  id={id + '-password'}
                  name="password"
                  maxLength={8192}
                  required
                  disabled={busy}
                  autoComplete="off"
                />
              </div>
              {canSave && (
                <label className="checkbox-label">
                  <input type="checkbox" name="remember" disabled={busy} />
                  <span>{t('web.enterpriseSavePassword')}</span>
                </label>
              )}
            </form>
          </>
        )}
        {problem && (
          <p role="alert" className="inline-error">
            {t(problem)}
          </p>
        )}
        {busy && <p role="status">{t('web.enterpriseConnecting')}</p>}
      </div>
    </Dialog>
  );
}
