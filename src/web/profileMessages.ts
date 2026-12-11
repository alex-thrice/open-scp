import { i18n } from '@renderer/i18n';

i18n.addResourceBundle(
  'en',
  'translation',
  {
    webProfiles: {
      paste: 'Paste',
      password: 'By default, passwords are used only for the current session.',
      keys: 'The secret key and optional token are used only for this session unless you choose to save them for this access key ID.',
      missingKeyId: 'Before exporting, fill in the access key ID in each S3 profile.',
      webdav:
        'Use your WebDAV password or a Nextcloud app password, including for profiles that use browser sign-in on Desktop.',
    },
  },
  true,
);
i18n.addResourceBundle(
  'ru',
  'translation',
  {
    webProfiles: {
      paste: 'Вставить',
      password: 'По умолчанию пароль используется только для текущего сеанса.',
      keys: 'Секретный ключ и токен используются только для текущего сеанса, если вы не выбрали сохранение для этого идентификатора ключа.',
      missingKeyId: 'Для экспорта укажите идентификатор ключа доступа в каждом профиле S3.',
      webdav:
        'Введите пароль WebDAV или пароль приложения Nextcloud. Он потребуется и для профилей, где в Desktop настроен вход через браузер.',
    },
  },
  true,
);
