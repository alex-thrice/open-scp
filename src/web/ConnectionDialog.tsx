import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '@renderer/components/Dialog';
import { PasswordDialog } from '@renderer/components/PasswordDialog';
import type { TransferSettings } from '@shared/models/transfer-settings';
import { S3AccessKeyField, S3CredentialFields } from '@renderer/components/S3ConnectionForm';
import './profileMessages';
import { connect, disconnect, errorMessage, fingerprint } from './api';
import { describeProfile, type WebProfile, type WebCredentials } from './profiles';
import { vaultItem, type VaultScope } from './vault';
import { VaultAccess, VaultSettings, useVault, vault } from './VaultSettings';
import { knownHosts } from './knownHosts';

interface KeyProbe {
  profile: WebProfile;
  seen: string;
  remembered: string | undefined;
  canRemember: boolean;
}

export const ConnectionDialog = ({
  profile,
  transferSettings,
  vaultScope,
  onVaultError,
  outdated,
  onClose,
  onConnected,
}: {
  profile: WebProfile;
  transferSettings?: TransferSettings | undefined;
  vaultScope?: VaultScope | undefined;
  onVaultError?: (message: string) => void;
  outdated: boolean;
  onClose: () => void;
  onConnected: (session: Awaited<ReturnType<typeof connect>>, profile: WebProfile) => void;
}) => {
  const { t } = useTranslation();
  const needsFingerprint = profile.kind === 'sftp' || profile.kind === 'scp';
  const [probe, setProbe] = useState<KeyProbe>();
  const key = probe?.profile === profile ? probe : undefined;
  const serverKey = key?.seen;
  const trusted = !!key?.remembered && key.remembered === key.seen;
  const changed = !!key?.remembered && key.remembered !== key.seen;
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [manual, setManual] = useState(false);
  const [differentAccessKey, setDifferentAccessKey] = useState(false);
  const [skipUnlockFor, setSkipUnlockFor] = useState<WebProfile>();
  const passwords = useVault(true);
  const item = vaultScope ? vaultItem(vaultScope, profile, serverKey || undefined) : undefined;
  const canSave = !!item && passwords.phase === 'unlocked' && !differentAccessKey;
  const saved = canSave && !manual && passwords.items.some((entry) => entry.id === item.id);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    if (outdated) return;
    const controller = new AbortController();
    operation.current = controller;
    setError('');
    setProbe(undefined);
    setManual(false);
    setDifferentAccessKey(false);
    if (profile.kind !== 'sftp' && profile.kind !== 'scp') return () => controller.abort();
    void Promise.all([
      fingerprint(profile.host, profile.port, controller.signal, profile.kind),
      knownHosts
        .get(profile.host, profile.port)
        .then((remembered) => ({ remembered, canRemember: true }))
        .catch(() => ({ remembered: undefined, canRemember: false })),
    ])
      .then(([seen, stored]) => {
        if (!controller.signal.aborted) setProbe({ profile, seen, ...stored });
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, [profile, attempt, outdated]);

  const submit = async (credentials?: WebCredentials, save = false) => {
    const signal = operation.current?.signal;
    if (!signal || signal.aborted || (needsFingerprint && !key) || changed || busy || outdated)
      return;
    setError('');
    setBusy(true);
    try {
      if (key?.canRemember && (profile.kind === 'sftp' || profile.kind === 'scp')) {
        if (trusted) {
          const remembered = await knownHosts.get(profile.host, profile.port);
          if (signal.aborted) return;
          if (remembered !== key.seen) {
            setAttempt((current) => current + 1);
            return;
          }
        } else {
          let result: Awaited<ReturnType<typeof knownHosts.trust>>;
          try {
            result = await knownHosts.trust(profile.host, profile.port, key.seen);
          } catch {
            if (!signal.aborted) setProbe({ ...key, canRemember: false });
            return;
          }
          if (signal.aborted) return;
          if (result === 'mismatch') {
            setAttempt((current) => current + 1);
            return;
          }
          setProbe({ ...key, remembered: key.seen });
        }
      }
      if (!credentials) {
        if (!saved || !item) return;
        try {
          credentials = await vault.credentials(item.id);
        } catch {
          if (!signal.aborted) setError(t('vault.changed'));
          return;
        }
      }
      if (signal.aborted) return;
      const session = await connect(
        profile,
        credentials,
        serverKey || undefined,
        signal,
        transferSettings,
      );
      if (save && canSave && item && !signal.aborted) {
        try {
          await vault.save(item, credentials);
        } catch {
          if (!signal.aborted) onVaultError?.(t('vault.saveFailed'));
        }
      }
      if (signal.aborted) void disconnect(session.sessionId).catch(() => undefined);
      else onConnected(session, profile);
    } catch (reason) {
      if (!signal.aborted) {
        if (reason instanceof Error && 'code' in reason && reason.code === 'host_key_changed') {
          setAttempt((current) => current + 1);
        } else setError(errorMessage(reason));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const endpoint = describeProfile(profile);
  const confirm = t(
    needsFingerprint && !trusted
      ? key?.canRemember
        ? 'connections.trust'
        : 'web.trustOnce'
      : 'connections.submitPassword',
  );
  if (changed && key && !outdated)
    return (
      <Dialog
        title={profile.name}
        onClose={onClose}
        footer={
          <button type="button" onClick={onClose}>
            {t('library.close')}
          </button>
        }
      >
        <div className="host-key" role="alert">
          <strong>{endpoint}</strong>
          <span>{t('web.hostKeyChanged')}</span>
          <span>{t('web.hostKeyPrevious')}</span>
          <code>{key.remembered}</code>
          <span>{t('web.hostKeyReceived')}</span>
          <code>{key.seen}</code>
        </div>
        <p>{t('web.hostKeyChangedHelp')}</p>
      </Dialog>
    );
  if ((needsFingerprint && !key) || outdated || passwords.phase === 'loading')
    return (
      <Dialog
        title={profile.name}
        onClose={onClose}
        footer={
          <>
            <button onClick={onClose}>{t('ui.cancel')}</button>
            {!outdated && error && (
              <button className="primary" onClick={() => setAttempt(attempt + 1)}>
                {t('toolbar.retry')}
              </button>
            )}
          </>
        }
      >
        <p>{endpoint}</p>
        {outdated || error ? (
          <p role="alert">{outdated ? t('web.profileChanged') : error}</p>
        ) : (
          <p role="status">{t('connections.states.connecting')}</p>
        )}
      </Dialog>
    );
  if (passwords.phase === 'locked' && skipUnlockFor !== profile && !busy)
    return (
      <Dialog
        key="unlock"
        title={t('vault.unlock')}
        onClose={() => {
          if (!passwords.busy) onClose();
        }}
      >
        <p>{t('vault.forConnection', { name: profile.name })}</p>
        <VaultSettings onUnlocked={() => setError('')} onSkip={() => setSkipUnlockFor(profile)} />
      </Dialog>
    );
  const identity = (
    <>
      {needsFingerprint ? (
        <div className={trusted ? 'host-key host-key-trusted' : 'host-key'}>
          <strong>{endpoint}</strong>
          <span>{t(trusted ? 'web.hostKeyTrusted' : 'connections.unknownKey')}</span>
          <code>{serverKey}</code>
          {key && !key.canRemember && <span>{t('web.hostKeyStorageUnavailable')}</span>}
        </div>
      ) : (
        <p>{endpoint}</p>
      )}
      {profile.kind === 'ftp' && <p className="inline-error">{t('ftp.insecureWarning')}</p>}
      {profile.kind === 'webdav' && <p>{t('webProfiles.webdav')}</p>}
    </>
  );
  if (saved)
    return (
      <Dialog
        title={profile.name}
        onClose={onClose}
        footer={
          <>
            <button type="button" onClick={onClose}>
              {t('connections.cancel')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setManual(true);
                setError('');
              }}
            >
              {t('vault.manual')}
            </button>
            <button
              className="primary"
              disabled={busy || passwords.busy}
              onClick={() => void submit()}
            >
              {busy ? t('ui.working') : confirm}
            </button>
          </>
        }
      >
        {identity}
        <p>{t('vault.saved')}</p>
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
      </Dialog>
    );
  const access = item && <VaultAccess disabled={busy} />;
  if (profile.kind === 's3')
    return (
      <Dialog title={profile.name} onClose={onClose}>
        {identity}
        {access}
        <form
          onChange={(event) => {
            const input = event.target;
            if (input instanceof HTMLInputElement && input.name === 'accessKeyId')
              setDifferentAccessKey(input.value.trim() !== profile.accessKeyId);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            const form = event.currentTarget;
            const data = new FormData(form);
            const accessKeyId = String(data.get('accessKeyId')).trim();
            const secretAccessKey = String(data.get('secretAccessKey'));
            const sessionToken = String(data.get('sessionToken') ?? '');
            if (!accessKeyId || !secretAccessKey) {
              setError(t('library.validation'));
              return;
            }
            // Keep the public identifier for retries, including for older Desktop profiles.
            for (const field of ['secretAccessKey', 'sessionToken']) {
              const input = form.elements.namedItem(field);
              if (input instanceof HTMLInputElement) input.value = '';
            }
            const save = data.has('save') && accessKeyId === profile.accessKeyId;
            void submit(
              { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) },
              save,
            );
          }}
        >
          <S3AccessKeyField accessKeyId={profile.accessKeyId} />
          <S3CredentialFields requireSecret allowClearToken={false} />
          <small>{t('webProfiles.keys')}</small>
          {canSave && (
            <label className="checkbox-label">
              <input name="save" type="checkbox" disabled={busy} />
              <span>{t('vault.keys')}</span>
            </label>
          )}
          {error && (
            <p role="alert" className="inline-error">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <button type="button" onClick={onClose}>
              {t('connections.cancel')}
            </button>
            <button className="primary" type="submit" disabled={busy}>
              {t(busy ? 'ui.working' : 'connections.submitPassword')}
            </button>
          </div>
        </form>
      </Dialog>
    );
  return (
    <PasswordDialog
      name={profile.name}
      busy={busy}
      error={error}
      allowSave={canSave}
      cancelWhileBusy
      onCancel={onClose}
      onSubmit={(password, save) => void submit({ password }, save)}
      submitLabel={confirm}
    >
      {identity}
      {access}
      <small>{t('webProfiles.password')}</small>
    </PasswordDialog>
  );
};
