import { useEffect, useRef, useState, type ReactNode } from 'react';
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
import { Icon, type IconName } from '../renderer/src/components/Icon';
import type { CatalogSelection } from './catalog-access-panel';
import {
  ConnectionEditor,
  CopyEditor,
  CredentialEditor,
  FolderEditor,
  credentialKindName,
  type ConnectionOverview,
} from './catalog-editor';
import { RequestError, type AdminRequest } from './request';
import './catalog-tree.css';

interface Folder {
  id: string;
  name: string;
}

interface TreeConnection extends Partial<ConnectionOverview> {
  id: string;
  name: string;
  folderId: string | null;
  inheritPermissions?: boolean | undefined;
  address?: string | undefined;
  credentialName?: string | undefined;
}

export interface CatalogTreeData {
  folders: readonly Folder[];
  connections: readonly TreeConnection[];
}

type Resource = 'folders' | 'connections' | 'credentials';

type Editor =
  | { kind: 'folder'; item?: Folder }
  | {
      kind: 'connection';
      item?: ConnectionOverview;
      details?: CatalogConnection;
      folderId?: string;
    }
  | { kind: 'copy'; item: ConnectionOverview }
  | { kind: 'credential'; item?: CatalogCredential }
  | { kind: 'delete'; resource: Resource; id: string; name: string };

interface CatalogProps {
  catalog: CatalogTreeData;
  canCheck: boolean;
  version: string;
  request: AdminRequest;
  onCatalogChanged: () => void;
  onSessionExpired: () => void;
  selection?: CatalogSelection | undefined;
  onSelectionChange?: ((selection: CatalogSelection) => void) | undefined;
  rightsToggle?: ReactNode;
  showRights?: boolean;
  view?: 'tree' | 'credentials';
  canManageCatalog?: boolean;
  manageableIds?: ReadonlySet<string> | undefined;
  credentialRefresh?: number;
  onCredentialsChanged?: () => void;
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

function isOverview(connection: TreeConnection): connection is TreeConnection & ConnectionOverview {
  return connection.protocol !== undefined && connection.enabled !== undefined;
}

function treeSelection(kind: 'folder' | 'connection', item: Folder): CatalogSelection {
  return { kind, id: item.id, name: item.name };
}

function EditorDialog({ children, onCancel }: { children: ReactNode; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.open = true;
  }, []);

  return (
    <dialog
      ref={dialog}
      className="catalog-dialog"
      aria-label="Редактор каталога"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      {children}
    </dialog>
  );
}

export function CatalogView({
  catalog,
  canCheck,
  version,
  request,
  onCatalogChanged,
  onSessionExpired,
  selection,
  onSelectionChange,
  rightsToggle,
  showRights = false,
  view = 'tree',
  canManageCatalog = true,
  manageableIds,
  credentialRefresh,
  onCredentialsChanged,
}: CatalogProps) {
  const [editor, setEditor] = useState<Editor>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const [credentials, setCredentials] = useState<CatalogCredential[]>([]);
  const [credentialsLoading, setCredentialsLoading] = useState(true);
  const [credentialsFailure, setCredentialsFailure] = useState(false);
  const [credentialRevision, setCredentialRevision] = useState(0);
  const [localSelection, setLocalSelection] = useState<CatalogSelection>();
  const [closedFolders, setClosedFolders] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'asc' | 'desc'>('asc');
  const [menu, setMenu] = useState<'create' | 'actions'>();
  const running = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    if (!canManageCatalog) return;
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
  }, [canManageCatalog, credentialRefresh, credentialRevision, onSessionExpired, request, version]);

  useEffect(() => () => running.current?.abort(), [version]);

  const reset = () => {
    setFailure('');
    setNotice('');
  };
  const open = (next: Editor | undefined) => {
    reset();
    setMenu(undefined);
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

  const save = <Result,>(
    resource: Resource,
    target: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    schema: z.ZodType<Result>,
    message: string,
    body?: unknown,
    onSuccess?: (value: Result) => void,
  ) => {
    void run(async (signal) => {
      const saved = await request(target, schema, { version, signal, method, body });
      if (signal.aborted) return;
      setEditor(undefined);
      setNotice(message);
      onSuccess?.(saved);
      if (resource === 'credentials') {
        if (onCredentialsChanged) onCredentialsChanged();
        else reloadCredentials();
      } else onCatalogChanged();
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
  const firstConnection = catalog.connections[0];
  const firstFolder = catalog.folders[0];
  const selected = onSelectionChange
    ? selection
    : (localSelection ??
      (firstConnection
        ? treeSelection('connection', firstConnection)
        : firstFolder && treeSelection('folder', firstFolder)));
  const selectedFolder =
    selected?.kind === 'folder'
      ? catalog.folders.find((folder) => folder.id === selected.id)
      : undefined;
  const selectedConnection =
    selected?.kind === 'connection'
      ? catalog.connections.find((connection) => connection.id === selected.id)
      : undefined;
  const selectedOverview =
    selectedConnection && isOverview(selectedConnection) ? selectedConnection : undefined;
  const canManageSelection =
    canManageCatalog && selected && (!manageableIds || manageableIds.has(selected.id));
  const availableFolders = manageableIds
    ? catalog.folders.filter((folder) => manageableIds.has(folder.id))
    : catalog.folders;
  const profileEditorUnavailable = busy || credentialsLoading || credentialsFailure;
  const choose = (kind: 'folder' | 'connection', item: Folder) => {
    const next = treeSelection(kind, item);
    if (onSelectionChange) onSelectionChange(next);
    else setLocalSelection(next);
  };
  const selectRow = (kind: 'folder' | 'connection', item: Folder) => {
    if (selected?.kind === kind && selected.id === item.id) return;
    open(undefined);
    choose(kind, item);
  };
  const sortByName = (left: Folder, right: Folder) =>
    left.name.localeCompare(right.name, 'ru', { numeric: true }) * (sort === 'asc' ? 1 : -1);
  const normalizedQuery = query.trim().toLocaleLowerCase('ru');
  const matches = (value: string) => value.toLocaleLowerCase('ru').includes(normalizedQuery);
  const itemsInFolder = new Map<string, TreeConnection[]>();
  const rootItems: TreeConnection[] = [];
  const knownFolders = new Set(catalog.folders.map((folder) => folder.id));
  for (const item of catalog.connections) {
    if (item.folderId === null || !knownFolders.has(item.folderId)) rootItems.push(item);
    else {
      const currentItems = itemsInFolder.get(item.folderId);
      if (currentItems) currentItems.push(item);
      else itemsInFolder.set(item.folderId, [item]);
    }
  }
  const allExpanded = catalog.folders.every(
    (folder) => !closedFolders.has(folder.id) || !itemsInFolder.has(folder.id),
  );
  const toggleFolder = (id: string) => {
    setClosedFolders((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const pickSaved = (kind: 'folder' | 'connection', item: Folder) => {
    setQuery('');
    choose(kind, item);
  };
  const pickSavedConnection = (connection: CatalogConnection) => {
    const folderId = connection.folderId;
    if (folderId !== null) {
      setClosedFolders((current) => {
        const next = new Set(current);
        next.delete(folderId);
        return next;
      });
    }
    pickSaved('connection', connection);
  };
  const folderForm = (item?: Folder) => (
    <FolderEditor
      {...controls}
      {...(item && { current: item })}
      onSave={(value) =>
        save(
          'folders',
          path('folders', item?.id),
          item ? 'PATCH' : 'POST',
          catalogFolderSchema,
          item ? 'Папка переименована.' : 'Папка создана.',
          value,
          (saved) => pickSaved('folder', saved),
        )
      }
    />
  );
  const messages = (
    <div className="catalog-messages">
      {notice && <p role="status">{notice}</p>}
      {failure && (
        <p className="warning" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
  const editDialog =
    editor &&
    editor.kind !== 'folder' &&
    !(editor.kind === 'delete' && editor.resource === 'folders');
  const editContent = (
    <>
      {editor?.kind === 'connection' && (
        <ConnectionEditor
          {...controls}
          {...(editor.item && { overview: editor.item })}
          {...(editor.details && { current: editor.details })}
          {...(editor.folderId && { initialFolderId: editor.folderId })}
          folders={availableFolders}
          credentials={credentials}
          onSave={(value) =>
            save(
              'connections',
              path('connections', editor.item?.id),
              editor.item ? 'PATCH' : 'POST',
              catalogConnectionSchema,
              editor.item ? 'Подключение сохранено.' : 'Подключение создано.',
              editor.item ? value : catalogConnectionCreateSchema.parse(value),
              pickSavedConnection,
            )
          }
        />
      )}
      {editor?.kind === 'copy' && (
        <CopyEditor
          {...controls}
          source={editor.item}
          folders={availableFolders}
          credentials={credentials}
          onSave={(value) =>
            save(
              'connections',
              path('connections', editor.item.id) + '/copy',
              'POST',
              catalogConnectionSchema,
              'Копия подключения создана.',
              value,
              pickSavedConnection,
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
      {editor?.kind === 'delete' && editor.resource !== 'folders' && (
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
    </>
  );
  const connectionMatches = (item: TreeConnection) =>
    matches(
      [item.name, item.protocol, item.address, item.credentialName].filter(Boolean).join(' '),
    );
  const visibleFolders = catalog.folders
    .map((folder) => {
      const children = (itemsInFolder.get(folder.id) ?? []).slice().sort(sortByName);
      return {
        folder,
        count: children.length,
        children: matches(folder.name) ? children : children.filter(connectionMatches),
      };
    })
    .filter(({ folder, children }) => matches(folder.name) || children.length)
    .sort((left, right) => sortByName(left.folder, right.folder));
  const visibleRootItems = rootItems.filter(connectionMatches).sort(sortByName);

  const connectionRow = (item: TreeConnection) => (
    <li key={item.id}>
      <button
        type="button"
        className="catalog-tree-row catalog-connection-row"
        aria-label={item.name}
        aria-pressed={selectedConnection?.id === item.id}
        disabled={busy}
        onClick={() => selectRow('connection', item)}
      >
        <span className="catalog-tree-name">
          <Icon
            name={
              item.protocol === 's3'
                ? 'Database'
                : item.protocol === 'webdav'
                  ? 'Cloud'
                  : item.protocol === 'scp'
                    ? 'SquareTerminal'
                    : 'HardDrive'
            }
          />
          <span>{item.name}</span>
        </span>
        <span className="catalog-tree-protocol">{item.protocol?.toUpperCase() ?? '—'}</span>
        <span className="catalog-tree-address">{item.address ?? '—'}</span>
        <span className="catalog-tree-credentials">
          {item.requiresUserCredentials ? 'Вводит пользователь' : (item.credentialName ?? '—')}
        </span>
        <span
          className="catalog-tree-state"
          data-enabled={item.enabled === undefined ? undefined : item.enabled}
        >
          {item.enabled === undefined ? '—' : item.enabled ? 'Включено' : 'Выключено'}
        </span>
      </button>
    </li>
  );
  const deleteItem = (resource: Resource, item: Folder) =>
    open({ kind: 'delete', resource, id: item.id, name: item.name });
  const startConnection = () =>
    open({
      kind: 'connection',
      ...(selectedFolder &&
        (!manageableIds || manageableIds.has(selectedFolder.id)) && {
          folderId: selectedFolder.id,
        }),
    });

  interface TreeCommand {
    icon: IconName;
    label: string;
    accessible: string;
    execute: () => void;
    disabled: boolean;
    help?: string | undefined;
  }
  const commands: TreeCommand[] = [];
  if (canManageSelection && selectedFolder) {
    commands.push(
      {
        icon: 'Pencil',
        label: 'Переименовать',
        accessible: 'Переименовать папку ' + selectedFolder.name,
        execute: () => {
          setQuery('');
          open({ kind: 'folder', item: selectedFolder });
        },
        disabled: busy,
      },
      {
        icon: 'Plug',
        label: 'Добавить подключение',
        accessible: 'Добавить подключение в папку ' + selectedFolder.name,
        execute: startConnection,
        disabled: profileEditorUnavailable,
      },
      {
        icon: 'Trash2',
        label: 'Удалить папку',
        accessible: 'Удалить папку ' + selectedFolder.name,
        execute: () => deleteItem('folders', selectedFolder),
        disabled: busy || itemsInFolder.has(selectedFolder.id),
        help: itemsInFolder.has(selectedFolder.id)
          ? 'Сначала перенесите подключения из папки.'
          : undefined,
      },
    );
  }
  if (canManageSelection && selectedOverview) {
    commands.push(
      {
        icon: 'Pencil',
        label: 'Изменить',
        accessible: 'Изменить подключение ' + selectedOverview.name,
        execute: () => openConnection(selectedOverview),
        disabled: profileEditorUnavailable,
      },
      {
        icon: 'Copy',
        label: 'Копировать',
        accessible: 'Копировать подключение ' + selectedOverview.name,
        execute: () => open({ kind: 'copy', item: selectedOverview }),
        disabled: profileEditorUnavailable || selectedOverview.protocol === 'ftp',
      },
    );
    if (canCheck && !selectedOverview.requiresUserCredentials) {
      commands.push({
        icon: 'ListChecks',
        label: 'Проверить',
        accessible: 'Проверить подключение ' + selectedOverview.name,
        execute: () => check(selectedOverview.id),
        disabled: busy || !selectedOverview.enabled,
      });
    }
    commands.push({
      icon: 'Trash2',
      label: 'Удалить подключение',
      accessible: 'Удалить подключение ' + selectedOverview.name,
      execute: () => deleteItem('connections', selectedOverview),
      disabled: busy,
    });
  }
  const commandButton = (command: TreeCommand, presentation: 'main' | 'icon' | 'menu') => (
    <button
      key={command.accessible}
      type="button"
      className={presentation === 'main' ? 'catalog-tree-main-action' : undefined}
      aria-label={command.accessible}
      title={command.help ?? command.accessible}
      disabled={command.disabled}
      onClick={() => {
        setMenu(undefined);
        command.execute();
      }}
    >
      <Icon name={command.icon} />
      {presentation !== 'icon' && <span>{command.label}</span>}
    </button>
  );
  const folderDelete =
    editor?.kind === 'delete' && editor.resource === 'folders' ? editor : undefined;
  const tree = (
    <section
      className="catalog-tree"
      aria-label="Папки и подключения"
      data-wide={!showRights && canManageCatalog}
      data-metadata={canManageCatalog}
    >
      <div
        className="catalog-tree-toolbar"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenu(undefined);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && menu) {
            event.stopPropagation();
            setMenu(undefined);
          }
        }}
      >
        {canManageCatalog && (
          <div className="catalog-tree-popup">
            <button
              type="button"
              className="primary catalog-tree-create"
              aria-expanded={menu === 'create'}
              disabled={busy}
              onClick={() => setMenu(menu === 'create' ? undefined : 'create')}
            >
              <Icon name="Plus" />
              Создать
              <Icon name="ChevronDown" />
            </button>
            {menu === 'create' && (
              <div className="catalog-tree-menu">
                <button type="button" disabled={profileEditorUnavailable} onClick={startConnection}>
                  <Icon name="Plug" />
                  Новое подключение
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setQuery('');
                    open({ kind: 'folder' });
                  }}
                >
                  <Icon name="FolderPlus" />
                  Новая папка
                </button>
              </div>
            )}
          </div>
        )}
        {commands[0] && (
          <>
            <span className="catalog-tree-divider" aria-hidden="true" />
            {commandButton(commands[0], 'main')}
            <div className="catalog-tree-extra">
              {commands.slice(1).map((command) => commandButton(command, 'icon'))}
            </div>
            {commands.length > 1 && (
              <div className="catalog-tree-popup catalog-tree-more">
                <button
                  type="button"
                  aria-label="Другие действия"
                  title="Другие действия"
                  aria-expanded={menu === 'actions'}
                  onClick={() => setMenu(menu === 'actions' ? undefined : 'actions')}
                >
                  <span aria-hidden="true">···</span>
                </button>
                {menu === 'actions' && (
                  <div className="catalog-tree-menu">
                    {commands.slice(1).map((command) => commandButton(command, 'menu'))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
        <div className="catalog-tree-view-tools">
          <button
            type="button"
            className="catalog-tree-fold-all"
            aria-label={allExpanded ? 'Свернуть все папки' : 'Раскрыть все папки'}
            title={allExpanded ? 'Свернуть все папки' : 'Раскрыть все папки'}
            disabled={!itemsInFolder.size || !!normalizedQuery}
            onClick={() =>
              setClosedFolders(
                new Set(allExpanded ? catalog.folders.map((folder) => folder.id) : []),
              )
            }
          >
            <Icon name={allExpanded ? 'ChevronUp' : 'ChevronDown'} />
            <Icon name={allExpanded ? 'ChevronDown' : 'ChevronUp'} />
          </button>
          {rightsToggle}
        </div>
      </div>
      <div className="catalog-tree-search">
        <Icon name="Search" />
        <input
          type="search"
          aria-label="Поиск по каталогу"
          placeholder="Поиск по каталогу"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </div>
      {!editDialog && messages}
      {canManageSelection && canCheck && selectedOverview?.requiresUserCredentials && (
        <p className="catalog-tree-hint">{userConnectionCheck}</p>
      )}
      {!editDialog && credentialsFailure && canManageCatalog && (
        <p className="catalog-tree-hint">
          Список учётных данных недоступен.{' '}
          <button type="button" className="secondary" onClick={reloadCredentials}>
            Повторить
          </button>
        </p>
      )}
      <div className="catalog-tree-columns catalog-tree-row">
        <button
          type="button"
          aria-label="Сортировать по названию"
          onClick={() => setSort(sort === 'asc' ? 'desc' : 'asc')}
        >
          Название
          <Icon name={sort === 'asc' ? 'ChevronUp' : 'ChevronDown'} />
        </button>
        <span className="catalog-tree-protocol">Протокол</span>
        <span className="catalog-tree-address">Адрес или бакет</span>
        <span className="catalog-tree-credentials">Учётные данные</span>
        <span className="catalog-tree-state">Состояние</span>
      </div>
      <ul className="catalog-tree-nodes" aria-label="Каталог">
        {editor?.kind === 'folder' && !editor.item && <li>{folderForm()}</li>}
        {visibleFolders.map(({ folder, count, children }) => {
          const expanded = !!normalizedQuery || !closedFolders.has(folder.id);
          return (
            <li key={folder.id}>
              {editor?.kind === 'folder' && editor.item?.id === folder.id ? (
                folderForm(folder)
              ) : (
                <div
                  className="catalog-tree-branch"
                  data-selected={selectedFolder?.id === folder.id}
                >
                  <button
                    type="button"
                    className="catalog-tree-fold"
                    aria-label={(expanded ? 'Свернуть папку ' : 'Раскрыть папку ') + folder.name}
                    aria-expanded={expanded && !!children.length}
                    disabled={!children.length || !!normalizedQuery}
                    onClick={() => toggleFolder(folder.id)}
                  >
                    {children.length > 0 && <Icon name="ChevronDown" />}
                  </button>
                  <button
                    type="button"
                    className="catalog-tree-name"
                    aria-label={folder.name}
                    aria-pressed={selectedFolder?.id === folder.id}
                    disabled={busy}
                    onClick={() => selectRow('folder', folder)}
                  >
                    <Icon name="Folder" />
                    <span>{folder.name}</span>
                    <small>{count}</small>
                  </button>
                </div>
              )}
              {folderDelete?.id === folder.id && (
                <div
                  className="catalog-inline-folder"
                  role="group"
                  aria-label="Подтвердите удаление"
                >
                  <span>Удалить папку «{folder.name}»?</span>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() =>
                      save(
                        'folders',
                        path('folders', folder.id),
                        'DELETE',
                        noContent,
                        'Запись удалена.',
                      )
                    }
                  >
                    Удалить папку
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
              )}
              {expanded && children.length > 0 && (
                <ul className="catalog-tree-children">{children.map(connectionRow)}</ul>
              )}
            </li>
          );
        })}
        {visibleRootItems.map(connectionRow)}
        {!visibleFolders.length && !visibleRootItems.length && !editor && (
          <li className="catalog-tree-empty">
            {normalizedQuery ? 'Ничего не найдено.' : 'В каталоге пока нет папок и подключений.'}
          </li>
        )}
      </ul>
      <footer className="catalog-tree-footer">
        <span>
          Папок {catalog.folders.length} · Подключений {catalog.connections.length}
        </span>
        {canManageCatalog && catalog.connections.every(isOverview) && (
          <span>
            Включено {catalog.connections.filter((connection) => connection.enabled).length}
          </span>
        )}
      </footer>
    </section>
  );

  const credentialView = (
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
  );
  return (
    <>
      {view === 'tree' ? (
        tree
      ) : (
        <>
          {!editDialog && messages}
          {credentialView}
        </>
      )}
      {editDialog && (
        <EditorDialog
          onCancel={() => {
            if (!busy) open(undefined);
          }}
        >
          {messages}
          {editContent}
        </EditorDialog>
      )}
    </>
  );
}
