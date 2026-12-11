import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  catalogConnectionCopySchema,
  catalogConnectionCreateSchema,
  catalogConnectionPatchSchema,
  catalogCredentialInputSchema,
  catalogCredentialPatchSchema,
  catalogFolderInputSchema,
  type CatalogConnection,
  type CatalogConnectionCopyInput,
  type CatalogConnectionInput,
  type CatalogConnectionPatch,
  type CatalogCredential,
  type CatalogCredentialInput,
  type CatalogCredentialPatch,
  type CatalogCredentialSecret,
  type CatalogFolderInput,
  type CatalogProtocol,
  type CatalogTarget,
} from '../shared/admin-catalog';

interface FolderOption {
  id: string;
  name: string;
}
export interface ConnectionOverview {
  id: string;
  name: string;
  folderId: string | null;
  protocol: CatalogProtocol | 'ftp';
  enabled: boolean;
  requiresUserCredentials?: boolean | undefined;
}

interface FormControls {
  busy: boolean;
  onCancel: () => void;
  onInvalid: () => void;
}

const field = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
};

const optional = (form: FormData, name: string) => field(form, name) || undefined;

function EditorPanel({
  title,
  busy,
  onCancel,
  onSubmit,
  submitLabel,
  children,
}: {
  title: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  submitLabel: string;
  children: ReactNode;
}) {
  return (
    <section className="panel" aria-labelledby="catalog-editor-title">
      <h2 id="catalog-editor-title">{title}</h2>
      <form className="catalog-form" onSubmit={onSubmit}>
        <fieldset disabled={busy}>
          {children}
          <div className="catalog-actions">
            <button type="submit" className="primary">
              {submitLabel}
            </button>
            <button type="button" className="secondary" onClick={onCancel}>
              Отмена
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

export function FolderEditor({
  current,
  busy,
  onCancel,
  onInvalid,
  onSave,
}: FormControls & { current?: FolderOption; onSave: (value: CatalogFolderInput) => void }) {
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameInput.current?.focus();
    nameInput.current?.select();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = catalogFolderInputSchema.safeParse({
      name: field(new FormData(event.currentTarget), 'name'),
    });
    if (result.success) onSave(result.data);
    else onInvalid();
  };
  return (
    <form className="catalog-inline-folder" onSubmit={submit}>
      <input
        ref={nameInput}
        name="name"
        aria-label="Название папки"
        placeholder="Название папки"
        required
        maxLength={200}
        defaultValue={current?.name ?? ''}
        disabled={busy}
      />
      <button type="submit" className="primary" disabled={busy}>
        {current ? 'Сохранить папку' : 'Создать папку'}
      </button>
      <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
        Отмена
      </button>
    </form>
  );
}

const protocolName = {
  sftp: 'SFTP',
  scp: 'SCP',
  webdav: 'WebDAV по HTTPS',
  s3: 'S3',
};

function FolderField({
  folders,
  value,
  onChange,
}: {
  folders: readonly FolderOption[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="catalog-field">
      Папка
      <select value={value} onChange={(event) => onChange(event.currentTarget.value)}>
        <option value="">В корне</option>
        {folders.map((folder) => (
          <option value={folder.id} key={folder.id}>
            {folder.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function CredentialField({
  credentials,
  protocol,
  value,
  onChange,
}: {
  credentials: readonly CatalogCredential[];
  protocol: CatalogProtocol;
  value: string;
  onChange: (value: string) => void;
}) {
  const compatible = credentials.filter(
    ({ kind }) => kind === (protocol === 's3' ? 's3' : 'password'),
  );
  return (
    <label className="catalog-field">
      Учётные данные
      <select value={value} required onChange={(event) => onChange(event.currentTarget.value)}>
        <option value="">Выберите учётные данные</option>
        {compatible.map((credential) => (
          <option value={credential.id} key={credential.id}>
            {credential.name}
          </option>
        ))}
      </select>
      {!compatible.length && <span>Создайте учётные данные для этого протокола.</span>}
    </label>
  );
}

type CredentialChoice =
  { mode: 'managed'; credentialId: string } | { mode: 'user'; username: string };

const managedCredentials = (credentialId = ''): CredentialChoice => ({
  mode: 'managed',
  credentialId,
});

const initialCredentials = (current: CatalogConnection | undefined): CredentialChoice => {
  const prompt = current?.userCredentials;
  return prompt
    ? { mode: 'user', username: prompt.mode === 'password' ? prompt.username : '' }
    : managedCredentials(current?.credentialId ?? '');
};

const connectionCredentials = (choice: CredentialChoice) => {
  if (choice.mode === 'managed') return { credentialId: choice.credentialId };
  const username = choice.username.trim();
  return {
    credentialId: null,
    userCredentials: username
      ? { mode: 'password' as const, username }
      : { mode: 'username-password' as const },
  };
};

function CredentialChoiceFields({
  credentials,
  protocol,
  value,
  onChange,
}: {
  credentials: readonly CatalogCredential[];
  protocol: CatalogProtocol;
  value: CredentialChoice;
  onChange: (choice: CredentialChoice) => void;
}) {
  const managedOnly = protocol === 's3';
  const askUser = !managedOnly && value.mode === 'user';
  return (
    <>
      {!managedOnly && (
        <label className="catalog-field">
          Способ ввода учётных данных
          <select
            value={value.mode}
            onChange={(event) =>
              onChange(
                event.currentTarget.value === 'user'
                  ? { mode: 'user', username: '' }
                  : managedCredentials(),
              )
            }
          >
            <option value="managed">Все учётные данные заданы</option>
            <option value="user">Пользователь вводит недостающие данные</option>
          </select>
        </label>
      )}
      {askUser ? (
        <label className="catalog-field">
          Имя пользователя (необязательно)
          <input
            value={value.username}
            maxLength={320}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange({ mode: 'user', username: event.currentTarget.value })}
          />
          <span>
            Если указать имя, пользователь введёт только пароль. С пустым полем Web запросит имя и
            пароль.
          </span>
        </label>
      ) : (
        <CredentialField
          credentials={credentials}
          protocol={protocol}
          value={value.mode === 'managed' ? value.credentialId : ''}
          onChange={(id) => onChange(managedCredentials(id))}
        />
      )}
    </>
  );
}

const isSsh = (protocol: CatalogProtocol | undefined) => protocol === 'sftp' || protocol === 'scp';

function TargetFields({
  initial,
  protocol,
  fingerprint,
  onFingerprint,
}: {
  initial?: CatalogTarget | undefined;
  protocol: CatalogProtocol;
  fingerprint: string;
  onFingerprint: (value: string) => void;
}) {
  if (protocol === 'sftp' || protocol === 'scp') {
    const ssh = initial?.protocol === 'sftp' || initial?.protocol === 'scp' ? initial : undefined;
    return (
      <>
        <label className="catalog-field">
          Хост SSH
          <input name="host" required maxLength={253} defaultValue={ssh?.host ?? ''} />
        </label>
        <label className="catalog-field">
          Порт SSH
          <input
            name="port"
            type="number"
            required
            min={1}
            max={65535}
            defaultValue={ssh?.port ?? 22}
          />
        </label>
        <label className="catalog-field">
          Отпечаток SSH
          <input
            name="fingerprint"
            required
            spellCheck={false}
            value={fingerprint}
            placeholder="SHA256:…"
            onChange={(event) => onFingerprint(event.currentTarget.value)}
          />
          <span>Сверьте отпечаток ключа узла по доверенному каналу.</span>
        </label>
        <label className="catalog-field">
          Начальный каталог
          <input
            name="initialDirectory"
            defaultValue={ssh?.initialDirectory ?? ''}
            placeholder="/"
          />
        </label>
      </>
    );
  }
  if (protocol === 'webdav') {
    const dav = initial?.protocol === 'webdav' ? initial : undefined;
    return (
      <>
        <label className="catalog-field">
          URL WebDAV по HTTPS
          <input
            name="url"
            type="url"
            required
            defaultValue={dav?.url ?? ''}
            placeholder="https://webdav.example.test/"
          />
        </label>
        <label className="catalog-field">
          Начальный каталог
          <input
            name="initialDirectory"
            defaultValue={dav?.initialDirectory ?? ''}
            placeholder="/"
          />
        </label>
      </>
    );
  }
  const s3 = initial?.protocol === 's3' ? initial : undefined;
  return (
    <>
      <label className="catalog-field">
        Регион S3
        <input name="region" required defaultValue={s3?.region ?? 'us-east-1'} />
      </label>
      <label className="catalog-field">
        Бакет S3
        <input name="bucket" required defaultValue={s3?.bucket ?? ''} />
      </label>
      <label className="catalog-field">
        Адрес S3 по HTTPS
        <input name="endpoint" type="url" defaultValue={s3?.endpoint ?? ''} />
        <span>Оставьте поле пустым для AWS S3.</span>
      </label>
      <label className="catalog-field">
        Начальный префикс
        <input name="initialPrefix" defaultValue={s3?.initialPrefix ?? ''} />
      </label>
      <label className="catalog-option">
        <input type="checkbox" name="forcePathStyle" defaultChecked={s3?.forcePathStyle ?? false} />
        Имя бакета в пути запроса
      </label>
    </>
  );
}

const targetFrom = (form: FormData, protocol: CatalogProtocol, fingerprint: string) => {
  const initialDirectory = optional(form, 'initialDirectory');
  if (protocol === 'sftp' || protocol === 'scp') {
    return {
      protocol,
      host: field(form, 'host'),
      port: Number(field(form, 'port')),
      fingerprint: fingerprint.trim(),
      ...(initialDirectory === undefined ? {} : { initialDirectory }),
    };
  }
  if (protocol === 'webdav') {
    return {
      protocol,
      url: field(form, 'url').trim(),
      ...(initialDirectory === undefined ? {} : { initialDirectory }),
    };
  }
  const endpoint = optional(form, 'endpoint')?.trim() || undefined;
  const initialPrefix = optional(form, 'initialPrefix');
  return {
    protocol,
    region: field(form, 'region'),
    bucket: field(form, 'bucket'),
    forcePathStyle: form.has('forcePathStyle'),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(initialPrefix === undefined ? {} : { initialPrefix }),
  };
};

export function ConnectionEditor({
  overview,
  current,
  initialFolderId,
  folders,
  credentials,
  busy,
  onCancel,
  onInvalid,
  onSave,
}: FormControls & {
  overview?: ConnectionOverview;
  current?: CatalogConnection;
  initialFolderId?: string;
  folders: readonly FolderOption[];
  credentials: readonly CatalogCredential[];
  onSave: (value: CatalogConnectionInput | CatalogConnectionPatch) => void;
}) {
  const shown = current?.target.protocol ?? overview?.protocol;
  const oldFingerprint =
    current?.target.protocol === 'sftp' || current?.target.protocol === 'scp'
      ? current.target.fingerprint
      : undefined;
  const [protocol, setProtocol] = useState<CatalogProtocol>(
    shown && shown !== 'ftp' ? shown : 'sftp',
  );
  const [folder, setFolder] = useState(overview?.folderId ?? initialFolderId ?? '');
  const [credential, setCredential] = useState(() => initialCredentials(current));
  const [fingerprint, setFingerprint] = useState(oldFingerprint ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [inherits, setInherits] = useState(current?.inheritPermissions ?? true);
  const pinChanged = !!current && isSsh(protocol) && fingerprint.trim() !== oldFingerprint;
  const moved = !!overview && (folder || null) !== overview.folderId;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = {
      name: field(form, 'name'),
      folderId: folder || null,
      ...connectionCredentials(credential),
      enabled: form.has('enabled'),
      inheritPermissions: inherits,
      target: targetFrom(form, protocol, fingerprint),
    };
    if (pinChanged && !confirmed) return;
    const parsed = overview
      ? catalogConnectionPatchSchema.safeParse({
          ...value,
          ...(pinChanged && { confirmFingerprintChange: true }),
          ...(credential.mode === 'managed' &&
            current?.userCredentials && { userCredentials: null }),
        })
      : catalogConnectionCreateSchema.safeParse(value);
    if (parsed.success) onSave(parsed.data);
    else onInvalid();
  };
  return (
    <EditorPanel
      title={overview ? 'Настройка подключения' : 'Новое подключение'}
      busy={busy}
      onCancel={onCancel}
      onSubmit={submit}
      submitLabel={overview ? 'Сохранить подключение' : 'Создать подключение'}
    >
      {overview && !current && (
        <p className="warning">Заполните адрес, параметры протокола и учётные данные профиля.</p>
      )}
      <label className="catalog-field">
        Название подключения
        <input name="name" required maxLength={200} defaultValue={overview?.name ?? ''} />
      </label>
      <FolderField folders={folders} value={folder} onChange={setFolder} />
      <label className="catalog-option">
        <input
          type="checkbox"
          checked={inherits}
          onChange={(event) => setInherits(event.currentTarget.checked)}
        />
        Наследовать права папки
      </label>
      {moved && (
        <p className="warning">
          {!inherits
            ? 'Наследование отключено. При переносе прямые назначения профиля сохранятся.'
            : folder
              ? 'При переносе профиль сможет наследовать права выбранной папки. Прямые назначения профиля сохранятся.'
              : 'После переноса в корень наследование прав папки прекратится. Прямые назначения профиля сохранятся.'}
        </p>
      )}
      <label className="catalog-field">
        Протокол
        <select
          value={protocol}
          onChange={(event) => {
            const next = event.currentTarget.value as CatalogProtocol;
            if ((next === 's3') !== (protocol === 's3')) setCredential(managedCredentials());
            setConfirmed(false);
            setProtocol(next);
          }}
        >
          {Object.entries(protocolName).map(([key, label]) => (
            <option value={key} key={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <TargetFields
        key={protocol === 'sftp' || protocol === 'scp' ? 'ssh' : protocol}
        initial={current?.target}
        protocol={protocol}
        fingerprint={fingerprint}
        onFingerprint={(value) => {
          setFingerprint(value);
          setConfirmed(false);
        }}
      />
      {pinChanged && (
        <label className="catalog-option warning">
          <input
            type="checkbox"
            checked={confirmed}
            required
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
          />
          {oldFingerprint === undefined
            ? 'Подтверждаю доверенный отпечаток SSH'
            : 'Подтверждаю смену доверенного отпечатка SSH'}
        </label>
      )}
      <CredentialChoiceFields
        credentials={credentials}
        protocol={protocol}
        value={credential}
        onChange={setCredential}
      />
      <label className="catalog-option">
        <input name="enabled" type="checkbox" defaultChecked={overview?.enabled ?? true} />
        Подключение включено
      </label>
    </EditorPanel>
  );
}

export function CopyEditor({
  source,
  folders,
  credentials,
  busy,
  onCancel,
  onInvalid,
  onSave,
}: FormControls & {
  source: ConnectionOverview;
  folders: readonly FolderOption[];
  credentials: readonly CatalogCredential[];
  onSave: (value: CatalogConnectionCopyInput) => void;
}) {
  const [folder, setFolder] = useState(source.folderId ?? '');
  const [credential, setCredential] = useState(() => managedCredentials());
  const protocol = source.protocol === 'ftp' ? 'sftp' : source.protocol;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = catalogConnectionCopySchema.safeParse({
      name: field(new FormData(event.currentTarget), 'name'),
      folderId: folder || null,
      ...connectionCredentials(credential),
    });
    if (value.success) onSave(value.data);
    else onInvalid();
  };
  return (
    <EditorPanel
      title="Копирование подключения"
      submitLabel="Создать копию"
      busy={busy}
      onCancel={onCancel}
      onSubmit={submit}
    >
      <p>
        Исходный профиль <strong>{source.name}</strong>. Укажите способ ввода учётных данных для
        копии.
      </p>
      <label className="catalog-field">
        Название копии
        <input name="name" required maxLength={200} />
      </label>
      <FolderField folders={folders} value={folder} onChange={setFolder} />
      <CredentialChoiceFields
        credentials={credentials}
        protocol={protocol}
        value={credential}
        onChange={setCredential}
      />
    </EditorPanel>
  );
}

const credentialKinds: Record<CatalogCredential['kind'], string> = {
  password: 'Имя пользователя и пароль',
  s3: 'Ключи S3',
};
export const credentialKindName = (kind: CatalogCredential['kind']) => credentialKinds[kind];

function SecretFields({ kind }: { kind: CatalogCredential['kind'] }) {
  return kind === 'password' ? (
    <>
      <label className="catalog-field">
        Имя пользователя
        <input name="username" required autoComplete="off" spellCheck={false} />
      </label>
      <label className="catalog-field">
        Пароль
        <input name="password" type="password" required autoComplete="new-password" />
      </label>
    </>
  ) : (
    <>
      <label className="catalog-field">
        ID ключа доступа
        <input name="accessKeyId" type="password" required autoComplete="new-password" />
      </label>
      <label className="catalog-field">
        Секретный ключ доступа
        <input name="secretAccessKey" type="password" required autoComplete="new-password" />
      </label>
      <label className="catalog-field">
        Токен сессии
        <input name="sessionToken" type="password" autoComplete="new-password" />
      </label>
    </>
  );
}

const secretFrom = (form: FormData, kind: CatalogCredential['kind']): CatalogCredentialSecret => {
  if (kind === 'password') {
    return { kind, username: field(form, 'username'), password: field(form, 'password') };
  }
  const token = optional(form, 'sessionToken');
  return {
    kind,
    accessKeyId: field(form, 'accessKeyId'),
    secretAccessKey: field(form, 'secretAccessKey'),
    ...(token === undefined ? {} : { sessionToken: token }),
  };
};

export function CredentialEditor({
  current,
  busy,
  onCancel,
  onInvalid,
  onSave,
}: FormControls & {
  current?: CatalogCredential;
  onSave: (value: CatalogCredentialInput | CatalogCredentialPatch) => void;
}) {
  const [kind, setKind] = useState<CatalogCredential['kind']>(current?.kind ?? 'password');
  const [replaceSecret, setReplaceSecret] = useState(false);
  const needsSecret = !current || replaceSecret;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    const value = {
      name: field(form, 'name'),
      ...(needsSecret && { secret: secretFrom(form, kind) }),
    };
    for (const input of element.querySelectorAll<HTMLInputElement>(
      'input[type="password"], input[name="username"]',
    )) {
      input.value = '';
    }
    const result = current
      ? catalogCredentialPatchSchema.safeParse(value)
      : catalogCredentialInputSchema.safeParse(value);
    if (result.success) onSave(result.data);
    else onInvalid();
  };
  return (
    <EditorPanel
      title={current ? 'Настройка учётных данных' : 'Новые учётные данные'}
      busy={busy}
      onCancel={onCancel}
      onSubmit={submit}
      submitLabel={current ? 'Сохранить учётные данные' : 'Создать учётные данные'}
    >
      <label className="catalog-field">
        Название учётных данных
        <input name="name" required maxLength={200} defaultValue={current?.name ?? ''} />
      </label>
      {current ? (
        <label className="catalog-option">
          <input
            type="checkbox"
            checked={replaceSecret}
            onChange={(event) => setReplaceSecret(event.currentTarget.checked)}
          />
          Заменить секрет и создать новую версию
        </label>
      ) : (
        <label className="catalog-field">
          Тип учётных данных
          <select
            value={kind}
            onChange={(event) => setKind(event.currentTarget.value as CatalogCredential['kind'])}
          >
            {Object.entries(credentialKinds).map(([key, label]) => (
              <option value={key} key={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {needsSecret && <SecretFields key={kind} kind={kind} />}
    </EditorPanel>
  );
}
