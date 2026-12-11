import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { MailruPasswordLabel } from './MailruPasswordLabel';
import { PasswordInput } from './PasswordInput';

export const PasswordDialog = ({
  name,
  busy: passwordBusy,
  error,
  onSubmit,
  onCancel,
  children,
  allowSave = true,
  mailru = false,
  cancelWhileBusy = false,
  submitLabel,
}: {
  name: string;
  busy: boolean;
  error: string | null;
  onSubmit: (password: string, save: boolean) => void;
  onCancel: () => void;
  children?: ReactNode;
  allowSave?: boolean;
  mailru?: boolean;
  cancelWhileBusy?: boolean;
  submitLabel?: string;
}) => {
  const { t } = useTranslation();
  const passwordId = useId();
  return (
    <Dialog
      title={t('connections.passwordPromptTitle')}
      onClose={() => {
        if (!passwordBusy || cancelWhileBusy) onCancel();
      }}
    >
      <p>{t('connections.passwordPromptHint', { name: name })}</p>
      {children}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (passwordBusy) return;
          const form = event.currentTarget;
          const data = new FormData(form);
          const password = String(data.get('password') ?? '');
          const save = data.get('save') === 'on';
          if (!password) return;
          form.reset();
          onSubmit(password, save);
        }}
      >
        <div className="form-field">
          {mailru ? (
            <MailruPasswordLabel inputId={passwordId} />
          ) : (
            <label htmlFor={passwordId}>{t('connections.password')}</label>
          )}
          <PasswordInput
            id={passwordId}
            autoFocus
            autoComplete="current-password"
            disabled={passwordBusy}
            maxLength={65536}
            name="password"
            required
          />
        </div>
        {allowSave && (
          <label className="checkbox-label">
            <input disabled={passwordBusy} name="save" type="checkbox" />
            <span>{t('connections.savePassword')}</span>
          </label>
        )}
        {error ? (
          <p role="alert" className="inline-error">
            {error}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button disabled={passwordBusy && !cancelWhileBusy} type="button" onClick={onCancel}>
            {t('connections.cancel')}
          </button>
          <button className="primary" disabled={passwordBusy}>
            {passwordBusy ? t('ui.working') : (submitLabel ?? t('connections.submitPassword'))}
          </button>
        </div>
      </form>
    </Dialog>
  );
};
