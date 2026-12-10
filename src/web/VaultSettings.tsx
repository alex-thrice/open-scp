import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PasswordInput } from '@renderer/components/PasswordInput';
import { Dialog } from '@renderer/components/Dialog';
import { minMasterLength, PasswordVault } from './vault';
import { browserVaultStore } from './vaultStore';
import './vaultMessages';

export const vault = new PasswordVault(browserVaultStore);
window.addEventListener('pagehide', () => vault.lock());

export const useVault = (enabled: boolean) => {
  const state = useSyncExternalStore(vault.subscribe, vault.snapshot);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => void vault.refresh();
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [enabled]);
  return state;
};

export const VaultSettings = ({
  onUnlocked,
  onSkip,
}: {
  onUnlocked?: () => void;
  onSkip?: () => void;
} = {}) => {
  const { t } = useTranslation();
  const id = useId();
  // ConnectionDialog already watches the vault while either login form is open.
  const { phase, busy, items } = useVault(!onUnlocked);
  const [error, setError] = useState('');
  const setup = phase === 'empty';
  const run = async (operation: () => Promise<void>) => {
    setError('');
    try {
      await operation();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '';
      setError(
        message === 'vault.invalid' || message === 'vault.changed' ? message : 'vault.failed',
      );
    }
  };
  if (phase === 'loading') return <p role="status">{t('ui.working')}</p>;
  if (phase === 'unavailable') return <p role="alert">{t('vault.unavailable')}</p>;
  return (
    <div className="web-form">
      <p className="muted">
        {t('vault.hint')} {!onUnlocked && t('vault.immediate')}
      </p>
      {phase === 'unlocked' ? (
        <>
          <div className="button-group">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError('');
                vault.lock();
              }}
            >
              {t('vault.lock')}
            </button>
          </div>
          {items.length === 0 && <p>{t('vault.empty')}</p>}
          {items.map((item) => (
            <div className="web-library-source" key={item.id}>
              <span>
                {item.name} · {item.detail}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => vault.forget(item.id))}
              >
                {t('vault.forget')}
              </button>
            </div>
          ))}
        </>
      ) : (
        <form
          key={phase}
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            const form = event.currentTarget;
            const data = new FormData(form);
            const password = String(data.get('masterPassword') ?? '');
            form.reset();
            if (setup && Array.from(password).length < minMasterLength) {
              setError('vault.short');
              return;
            }
            if (!password || (setup && password !== data.get('repeatMasterPassword'))) {
              setError('vault.mismatch');
              return;
            }
            void run(async () => {
              if (setup) await vault.create(password);
              else await vault.unlock(password);
              onUnlocked?.();
            });
          }}
        >
          {setup && <small>{t('vault.setupHint', { min: minMasterLength })}</small>}
          <div className="form-field">
            <label htmlFor={id}>{t('vault.master')}</label>
            <PasswordInput
              id={id}
              name="masterPassword"
              disabled={busy}
              autoComplete="off"
              required
            />
          </div>
          {setup && (
            <div className="form-field">
              <label htmlFor={id + '-repeat'}>{t('vault.repeat')}</label>
              <PasswordInput
                id={id + '-repeat'}
                name="repeatMasterPassword"
                disabled={busy}
                autoComplete="off"
                required
              />
            </div>
          )}
          <div className="button-group">
            <button type="submit" className="primary" disabled={busy}>
              {t(setup ? 'vault.setup' : 'vault.unlock')}
            </button>
            {onSkip && !setup && (
              <button type="button" disabled={busy} onClick={onSkip}>
                {t('vault.sessionOnly')}
              </button>
            )}
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="inline-error">
          {t(error, { min: minMasterLength })}
        </p>
      )}
      {!setup && !onUnlocked && (
        <div className="button-group">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t('vault.confirmReset'))) void run(() => vault.reset());
            }}
          >
            {t('vault.reset')}
          </button>
        </div>
      )}
    </div>
  );
};

export const VaultAccess = ({ disabled }: { disabled: boolean }) => {
  const { t } = useTranslation();
  const { phase, busy } = useSyncExternalStore(vault.subscribe, vault.snapshot);
  const [open, setOpen] = useState(false);
  if (phase !== 'locked' && phase !== 'empty') return null;
  const label = t(phase === 'locked' ? 'vault.unlock' : 'vault.setup');
  return (
    <>
      {phase === 'locked' && <p className="muted">{t('vault.locked')}</p>}
      <div className="button-group">
        <button type="button" disabled={busy || disabled} onClick={() => setOpen(true)}>
          {label}
        </button>
      </div>
      {open && (
        <Dialog
          title={label}
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <VaultSettings onUnlocked={() => setOpen(false)} />
        </Dialog>
      )}
    </>
  );
};
