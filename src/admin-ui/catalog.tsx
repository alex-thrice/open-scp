import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  catalogCheckResultSchema,
  catalogConnectionCreateSchema,
  catalogConnectionSchema,
  catalogCredentialInputSchema,
  catalogCredentialListSchema,
  catalogCredentialSchema,
  catalogFolderSchema,
  type CatalogCheckResult,
  type CatalogConnection,
  type CatalogCredential,
} from '../shared/admin-catalog';
import { catalogSchema } from './api-contract';
import {
  ConnectionEditor,
  CopyEditor,
  CredentialEditor,
  FolderEditor,
  credentialKindName,
  type ConnectionOverview,
} from './catalog-editor';
import { RequestError, type AdminRequest } from './request';

type Catalog = z.infer<typeof catalogSchema>;
type Folder = Catalog['folders'][number];
type Resource = 'folders' | 'connections' | 'credentials';

type Editor =
  | { kind: 'folder'; item?: Folder }
  | { kind: 'connection'; item?: ConnectionOverview; details?: CatalogConnection }
  | { kind: 'copy'; item: ConnectionOverview }
  | { kind: 'credential'; item?: CatalogCredential }
  | { kind: 'delete'; resource: Resource; id: string; name: string };

interface CatalogProps {
  catalog: Catalog;
  canCheck: boolean;
  version: string;
  request: AdminRequest;
  onCatalogChanged: () => void;
  onSessionExpired: () => void;
}

const prefix = '/api/v1/admin/catalog/';
const noContent = z.undefined();
const path = (resource: Resource, id?: string) =>
  prefix + resource + (id === undefined ? '' : '/' + encodeURIComponent(id));

const userConnectionCheck =
  'Подключение проверяется, когда пользователь вводит свои учётные данные.';

const reasons: Readonly<Record<string, string>> = {
  folder_not_empty: 'Перед удалением перенесите подключения из этой папки.',
  credential_in_use: 'Учётные данные используются в подключениях.',
  incompatible_credentials: 'Выберите учётные данные для выбранного протокола.',
  fingerprint_confirmation_required:
    'Для замены доверенного отпечатка SSH требуется подтверждение.',
  connection_disabled: 'Включите подключение перед проверкой.',
  user_credentials_required: userConnectionCheck,
  connection_unconfigured: 'Заполните параметры подключения и учётные данные.',
  secret_unavailable: 'Не удалось получить доступ к защищённому хранилищу учётных данных.',
  conflict: 'Действие конфликтует с текущим состоянием каталога. Обновите данные и повторите.',
};

const checkResultText = (result: CatalogCheckResult) => {
  if (result.ok) return 'Подключение установлено.';
  const reasons = {
    ssh_fingerprint_mismatch: 'Отпечаток SSH не совпадает.',
    tls_validation_failed: 'Проверка TLS не пройдена.',
    authentication_failed: 'Учётные данные отклонены.',
    connection_failed: 'Не удалось подключиться.',
  };
  return reasons[result.code];
};

const describeError = (failure: unknown) => {
  if (failure instanceof RequestError) {
    const details = failure.code && reasons[failure.code];
    if (details) return details;
    if (failure.status === 400) return 'Проверьте параметры формы и повторите.';
    if (failure.status === 403) return 'У вас нет права на это действие.';
    if (failure.status === 404) return 'Запись удалена или больше недоступна.';
    if (failure.status === 413) return 'Сократите введённые данные.';
  }
  return 'Каталог временно недоступен. Повторите действие.';
};

const resourceName: Record<Resource, string> = {
  folders: 'папку',
  connections: 'подключение',
  credentials: 'учётные данные',
};

export function CatalogView({
  catalog,
  canCheck,
  version,
  request,
  onCatalogChanged,
  onSessionExpired,
}: CatalogProps) {
  const [editor, setEditor] = useState<Editor>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const [credentials, setCredentials] = useState<CatalogCredential[]>([]);
  const [credentialsLoading, setCredentialsLoading] = useState(true);
  const [credentialsFailure, setCredentialsFailure] = useState(false);
  const [credentialRevision, setCredentialRevision] = useState(0);
  const running = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    setCredentialsLoading(true);
    setCredentialsFailure(false);
    void request(path('credentials'), catalogCredentialListSchema, {
      version,
      signal: controller.signal,
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        setCredentials(result.items);
        setCredentialsLoading(false);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof RequestError && failure.status === 401) {
          onSessionExpired();
          return;
        }
        setCredentials([]);
        setCredentialsFailure(true);
        setCredentialsLoading(false);
      },
    );
    return () => controller.abort();
  }, [credentialRevision, onSessionExpired, request, version]);

  useEffect(() => () => running.current?.abort(), [version]);

  const reset = () => {
    setFailure('');
    setNotice('');
  };
  const open = (next: Editor | undefined) => {
    reset();
    setEditor(next);
  };
  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    reset();
    try {
      await work(controller.signal);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof RequestError && failure.status === 401) onSessionExpired();
      else setFailure(describeError(failure));
    } finally {
      running.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const reloadCredentials = () => setCredentialRevision((value) => value + 1);
  const openConnection = (item: ConnectionOverview) => {
    void run(async (signal) => {
      try {
        const details = await request(path('connections', item.id), catalogConnectionSchema, {
          version,
          signal,
        });
        if (!signal.aborted) setEditor({ kind: 'connection', item, details });
      } catch (failure) {
        if (!(failure instanceof RequestError) || failure.code !== 'connection_unconfigured')
          throw failure;
        if (!signal.aborted) setEditor({ kind: 'connection', item });
      }
    });
  };

  const save = (
    resource: Resource,
    target: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    schema: z.ZodType,
    message: string,
    body?: unknown,
  ) => {
    void run(async (signal) => {
      await request(target, schema, { version, signal, method, body });
      if (signal.aborted) return;
      setEditor(undefined);
      setNotice(message);
      if (resource === 'credentials') reloadCredentials();
      else onCatalogChanged();
    });
  };

  const check = (id: string) => {
    void run(async (signal) => {
      const result = await request(path('connections', id) + '/check', catalogCheckResultSchema, {
        version,
        signal,
        method: 'POST',
      });
      if (!signal.aborted) {
        const message = checkResultText(result);
        if (result.ok) setNotice(message);
        else setFailure(message);
      }
    });
  };

  const controls = {
    busy,
    onCancel: () => open(undefined),
    onInvalid: () => setFailure('Проверьте параметры формы и повторите.'),
  };
  const names = new Map(catalog.folders.map((folder) => [folder.id, folder.name]));
  const usage = new Map<string, number>();
  for (const connection of catalog.connections) {
    if (connection.folderId)
      usage.set(connection.folderId, (usage.get(connection.folderId) ?? 0) + 1);
  }

  return (
    <>
      {notice && <p role="status">{notice}</p>}
      {failure && (
        <p className="warning" role="alert">
          {failure}
        </p>
      )}
      {editor?.kind === 'folder' && (
        <FolderEditor
          {...controls}
          {...(editor.item && { current: editor.item })}
          onSave={(value) =>
            save(
              'folders',
              path('folders', editor.item?.id),
              editor.item ? 'PATCH' : 'POST',
              catalogFolderSchema,
              editor.item ? 'Папка переименована.' : 'Папка создана.',
              value,
            )
          }
        />
      )}
      {editor?.kind === 'connection' && (
        <ConnectionEditor
          {...controls}
          {...(editor.item && { overview: editor.item })}
          {...(editor.details && { current: editor.details })}
          folders={catalog.folders}
          credentials={credentials}
          onSave={(value) =>
            save(
              'connections',
              path('connections', editor.item?.id),
              editor.item ? 'PATCH' : 'POST',
              catalogConnectionSchema,
              editor.item ? 'Подключение сохранено.' : 'Подключение создано.',
              editor.item ? value : catalogConnectionCreateSchema.parse(value),
            )
          }
        />
      )}
      {editor?.kind === 'copy' && (
        <CopyEditor
          {...controls}
          source={editor.item}
          folders={catalog.folders}
          credentials={credentials}
          onSave={(value) =>
            save(
              'connections',
              path('connections', editor.item.id) + '/copy',
              'POST',
              catalogConnectionSchema,
              'Копия подключения создана.',
              value,
            )
          }
        />
      )}
      {editor?.kind === 'credential' && (
        <CredentialEditor
          {...controls}
          {...(editor.item && { current: editor.item })}
          onSave={(value) =>
            save(
              'credentials',
              path('credentials', editor.item?.id),
              editor.item ? 'PATCH' : 'POST',
              catalogCredentialSchema,
              editor.item ? 'Учётные данные обновлены.' : 'Учётные данные созданы.',
              editor.item ? value : catalogCredentialInputSchema.parse(value),
            )
          }
        />
      )}
      {editor?.kind === 'delete' && (
        <section className="panel" aria-labelledby="catalog-delete">
          <h2 id="catalog-delete">Подтвердите удаление</h2>
          <p>
            Удалить {resourceName[editor.resource]} «{editor.name}»?
          </p>
          <div className="catalog-actions">
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() =>
                save(
                  editor.resource,
                  path(editor.resource, editor.id),
                  'DELETE',
                  noContent,
                  'Запись удалена.',
                )
              }
            >
              Удалить {resourceName[editor.resource]}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => open(undefined)}
            >
              Отмена
            </button>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="folders">
        <div className="catalog-toolbar">
          <h2 id="folders">
            Папки <span>{catalog.folders.length}</span>
          </h2>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => open({ kind: 'folder' })}
          >
            Новая папка
          </button>
        </div>
        {catalog.folders.length === 0 ? (
          <p className="empty">В каталоге пока нет папок.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Название</th>
                  <th>Подключений</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {catalog.folders.map((folder) => (
                  <tr key={folder.id}>
                    <td>{folder.name}</td>
                    <td>{usage.get(folder.id) ?? 0}</td>
                    <td>
                      <div className="catalog-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          aria-label={'Переименовать папку ' + folder.name}
                          onClick={() => open({ kind: 'folder', item: folder })}
                        >
                          Переименовать
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy || usage.has(folder.id)}
                          aria-label={'Удалить папку ' + folder.name}
                          title={
                            usage.has(folder.id)
                              ? 'Сначала перенесите подключения из папки.'
                              : undefined
                          }
                          onClick={() =>
                            open({
                              kind: 'delete',
                              resource: 'folders',
                              id: folder.id,
                              name: folder.name,
                            })
                          }
                        >
                          Удалить
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="connections">
        <div className="catalog-toolbar">
          <h2 id="connections">
            Подключения <span>{catalog.connections.length}</span>
          </h2>
          <button
            type="button"
            className="primary"
            disabled={busy || credentialsLoading || credentialsFailure}
            onClick={() => open({ kind: 'connection' })}
          >
            Новое подключение
          </button>
        </div>
        {catalog.connections.length === 0 ? (
          <p className="empty">В каталоге пока нет корпоративных подключений.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Название</th>
                  <th>Папка</th>
                  <th>Протокол</th>
                  <th>Состояние</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {catalog.connections.map((item) => (
                  <tr key={item.id}>
                    <td>{item.name}</td>
                    <td>
                      {item.folderId === null
                        ? 'В корне'
                        : (names.get(item.folderId) ?? item.folderId)}
                    </td>
                    <td>{item.protocol.toUpperCase()}</td>
                    <td>{item.enabled ? 'Включено' : 'Выключено'}</td>
                    <td>
                      <div className="catalog-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy || credentialsLoading || credentialsFailure}
                          aria-label={'Изменить подключение ' + item.name}
                          onClick={() => openConnection(item)}
                        >
                          Изменить
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={
                            busy ||
                            credentialsLoading ||
                            credentialsFailure ||
                            item.protocol === 'ftp'
                          }
                          aria-label={'Копировать подключение ' + item.name}
                          onClick={() => open({ kind: 'copy', item })}
                        >
                          Копировать
                        </button>
                        {canCheck &&
                          (item.requiresUserCredentials ? (
                            <span>{userConnectionCheck}</span>
                          ) : (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy || !item.enabled}
                              aria-label={'Проверить подключение ' + item.name}
                              onClick={() => check(item.id)}
                            >
                              Проверить
                            </button>
                          ))}
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          aria-label={'Удалить подключение ' + item.name}
                          onClick={() =>
                            open({
                              kind: 'delete',
                              resource: 'connections',
                              id: item.id,
                              name: item.name,
                            })
                          }
                        >
                          Удалить
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="catalog-credentials">
        <div className="catalog-toolbar">
          <h2 id="catalog-credentials">
            Учётные данные <span>{credentials.length}</span>
          </h2>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => open({ kind: 'credential' })}
          >
            Новые учётные данные
          </button>
        </div>
        {credentialsLoading && <p role="status">Загружаем учётные данные…</p>}
        {credentialsFailure && (
          <p className="warning" role="alert">
            Не удалось загрузить список учётных данных.{' '}
            <button type="button" className="secondary" onClick={reloadCredentials}>
              Повторить
            </button>
          </p>
        )}
        {!credentialsLoading && !credentialsFailure && !credentials.length && (
          <p className="empty">Сохранённых учётных данных пока нет.</p>
        )}
        {credentials.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Название</th>
                  <th>Тип</th>
                  <th>Версия секрета</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {credentials.map((item) => (
                  <tr key={item.id}>
                    <td>{item.name}</td>
                    <td>{credentialKindName(item.kind)}</td>
                    <td>{item.version}</td>
                    <td>
                      <div className="catalog-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          aria-label={'Изменить учётные данные ' + item.name}
                          onClick={() => open({ kind: 'credential', item })}
                        >
                          Изменить
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          aria-label={'Удалить учётные данные ' + item.name}
                          onClick={() =>
                            open({
                              kind: 'delete',
                              resource: 'credentials',
                              id: item.id,
                              name: item.name,
                            })
                          }
                        >
                          Удалить
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
