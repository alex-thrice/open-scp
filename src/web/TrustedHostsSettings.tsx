import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@renderer/i18n';
import { knownHosts, type KnownHost } from './knownHosts';

const en = {
  title: 'SSH keys',
  hint: 'SFTP and SCP share trusted server keys in this browser. Revoking trust takes effect immediately. Open sessions and saved passwords are unchanged.',
  empty: 'No trusted SSH server keys in this browser.',
  revoke: 'Revoke trust',
  confirm:
    'Revoke trust for {{server}}?\n\n{{fingerprint}}\n\nVerify the fingerprint again on your next connection.',
  changed: 'This key has already been removed or replaced. Check the updated list.',
  failed: 'Could not access trusted SSH keys. Check browser storage and try again.',
};
const ru: Record<keyof typeof en, string> = {
  title: 'SSH-ключи',
  hint: 'SFTP и SCP используют общий список доверенных ключей серверов в этом браузере. Отзыв доверия действует сразу. Открытые сеансы и сохранённые пароли не изменятся.',
  empty: 'В этом браузере нет доверенных ключей SSH-серверов.',
  revoke: 'Отозвать доверие',
  confirm:
    'Отозвать доверие к ключу сервера {{server}}?\n\n{{fingerprint}}\n\nПри следующем подключении потребуется снова проверить отпечаток.',
  changed: 'Этот ключ уже удалён или заменён. Проверьте обновлённый список.',
  failed:
    'Не удалось получить доступ к доверенным SSH-ключам. Проверьте хранилище браузера и повторите попытку.',
};
i18n.addResourceBundle('en', 'translation', { trustedHosts: en }, true);
i18n.addResourceBundle('ru', 'translation', { trustedHosts: ru }, true);

const address = ({ host, port }: KnownHost) =>
  (host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host) + ':' + port;

export const TrustedHostsSettings = () => {
  const { t } = useTranslation();
  const [hosts, setHosts] = useState<KnownHost[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const reload = useCallback(async (revoke?: KnownHost) => {
    setBusy(true);
    setError('');
    try {
      if (revoke && !(await knownHosts.forget(revoke.host, revoke.port, revoke.fingerprint))) {
        setError('trustedHosts.changed');
      }
      setHosts(await knownHosts.list());
    } catch {
      setError('trustedHosts.failed');
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div className="web-form">
      <p className="muted">{t('trustedHosts.hint')}</p>
      {busy && <p role="status">{t('ui.working')}</p>}
      {error && (
        <p role="alert" className="inline-error">
          {t(error)}
        </p>
      )}
      {error === 'trustedHosts.failed' ? (
        <button type="button" disabled={busy} onClick={() => void reload()}>
          {t('toolbar.refresh')}
        </button>
      ) : (
        <>
          {!busy && !hosts.length && <p>{t('trustedHosts.empty')}</p>}
          {hosts.map((item) => (
            <div
              className="web-library-source"
              role="group"
              aria-label={address(item)}
              key={JSON.stringify([item.host, item.port])}
            >
              <span>
                <span>
                  <strong>{address(item)}</strong>
                  <br />
                  <code>{item.fingerprint}</code>
                </span>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      t('trustedHosts.confirm', {
                        server: address(item),
                        fingerprint: item.fingerprint,
                      }),
                    )
                  )
                    void reload(item);
                }}
              >
                {t('trustedHosts.revoke')}
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
};
