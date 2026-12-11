import { i18n } from '@renderer/i18n';

const en = {
  title: 'Passwords',
  setup: 'Create master password',
  unlock: 'Unlock passwords',
  forConnection: 'Enter your master password to continue connecting to “{{name}}”.',
  sessionOnly: 'Sign in for this session only',
  lock: 'Lock passwords',
  master: 'Master password',
  repeat: 'Repeat master password',
  mismatch: 'The passwords do not match.',
  short: 'Use at least {{min}} characters for the master password.',
  setupHint:
    'Choose a unique passphrase of at least {{min}} characters. OpenSCP cannot recover it. Resetting deletes all saved credentials.',
  hint: 'Saved credentials are encrypted in this browser. The master password stays on this computer. Reloading locks the vault.',
  immediate: 'Changes here take effect immediately.',
  locked: 'Saved passwords are locked. Unlock them or enter credentials for this session.',
  empty: 'No credentials saved. Select Save password when connecting to a saved profile.',
  saved: 'Use the credentials saved for this profile?',
  manual: 'Enter different credentials',
  keys: 'Save access key and session token',
  forget: 'Forget',
  reset: 'Reset password vault',
  confirmReset:
    'Delete every saved password, S3 key and token in this browser? This cannot be undone. Profiles and settings will remain.',
  invalid: 'The master password is incorrect or the vault is damaged. No data has been changed.',
  unavailable:
    'Encrypted storage is unavailable. Open OpenSCP on localhost or HTTPS and allow browser storage.',
  changed: 'The vault changed or was locked. Unlock it again to use saved credentials.',
  failed: 'Could not update the password vault. Check browser storage and try again.',
  saveFailed:
    'Connected, but the credentials could not be saved. Check the password vault in Settings.',
};
const ru: Record<keyof typeof en, string> = {
  title: 'Пароли',
  setup: 'Создать мастер-пароль',
  unlock: 'Разблокировать пароли',
  forConnection: 'Введите мастер-пароль, чтобы продолжить подключение к «{{name}}».',
  sessionOnly: 'Войти на один сеанс',
  lock: 'Заблокировать пароли',
  master: 'Мастер-пароль',
  repeat: 'Повторите мастер-пароль',
  mismatch: 'Пароли не совпадают.',
  short: 'Длина мастер-пароля должна быть не меньше {{min}} символов.',
  setupHint:
    'Выберите уникальную фразу длиной от {{min}} символов. Восстановить мастер-пароль нельзя. Сброс удалит все сохранённые данные входа.',
  hint: 'Данные для входа хранятся в этом браузере в зашифрованном виде. Мастер-пароль остаётся на компьютере. После перезагрузки хранилище блокируется.',
  immediate: 'Изменения в этом разделе применяются сразу.',
  locked: 'Пароли заблокированы. Разблокируйте их или введите данные для текущего сеанса.',
  empty:
    'Сохранённых данных нет. При подключении к сохранённому профилю отметьте «Сохранить пароль».',
  saved: 'Использовать данные для входа, сохранённые для этого профиля?',
  manual: 'Ввести другие данные',
  keys: 'Сохранить ключ доступа и токен сеанса',
  forget: 'Забыть',
  reset: 'Сбросить хранилище паролей',
  confirmReset:
    'Удалить все сохранённые в браузере пароли, ключи S3 и токены? Отменить это действие нельзя. Профили и настройки останутся.',
  invalid: 'Неверный мастер-пароль или повреждено хранилище. Данные не изменились.',
  unavailable:
    'Хранилище недоступно. Откройте OpenSCP на localhost или по HTTPS и разрешите сохранение данных браузера.',
  changed: 'Хранилище изменилось или заблокировано. Разблокируйте его ещё раз.',
  failed:
    'Не удалось обновить хранилище паролей. Проверьте доступ к данным браузера и повторите попытку.',
  saveFailed:
    'Подключение установлено, но сохранить данные входа не удалось. Проверьте раздел «Пароли» в настройках.',
};
i18n.addResourceBundle('en', 'translation', { vault: en }, true);
i18n.addResourceBundle('ru', 'translation', { vault: ru }, true);
