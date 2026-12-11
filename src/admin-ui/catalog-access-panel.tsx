import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { z } from 'zod';
import { Icon } from '../renderer/src/components/Icon';
import {
  catalogAssignmentInputSchema,
  catalogAssignmentSchema,
  catalogAssignmentsSchema,
  catalogPermissionSchema,
  type CatalogAssignment,
  type CatalogAssignmentInput,
  type CatalogPermission,
} from '../shared/admin-access';
import {
  directoryExternalIdSchema,
  type DirectoryGroup,
  type DirectoryUser,
} from '../shared/admin-directory';
import { adminDirectorySchemas } from '../shared/admin-directory-routing';
import {
  assignmentFailureMessage,
  displayTime,
  isoDateTime,
  localDateTime,
  permissionLabels,
  subjectTypeLabel,
} from './access';
import { adminPaths } from './api-contract';
import { RequestError, type AdminRequest } from './request';
import './catalog-access-panel.css';

export interface CatalogSelection {
  kind: 'folder' | 'connection';
  id: string;
  name: string;
  folderId?: string | null | undefined;
  folderName?: string | undefined;
  canInherit?: boolean | undefined;
}

interface AccessSession {
  version: string;
  request: AdminRequest;
  onSessionExpired: () => void;
}

interface CatalogAccessPanelProps extends AccessSession {
  selection: CatalogSelection | undefined;
  onSelectFolder: (id: string) => void;
  active: boolean;
  onPendingChange?: (pending: boolean) => void;
  children?: ReactNode;
}

type SubjectType = CatalogAssignment['subjectType'];
interface PersonLabel {
  name: string;
  caption: string;
}
interface AssignmentRow {
  item: CatalogAssignment;
  inherited: boolean;
}
interface Draft {
  id?: string;
  subjectType: SubjectType;
  externalId: string;
  permissions: CatalogPermission[];
  validFrom: string;
  validUntil: string;
}
interface ResourceView {
  draft?: Draft;
  selected?: string;
  revoke?: string;
  notice?: string;
  error?: string;
}
type AssignmentLoad = { items: CatalogAssignment[] } | { error: string };

const directoryPath = '/api/v1/admin/directory/';
const subjectKey = (subject: Pick<CatalogAssignment, 'subjectType' | 'externalId'>) =>
  subject.subjectType + ':' + subject.externalId;
const isUnauthorized = (error: unknown) => error instanceof RequestError && error.status === 401;
const userLabel = (user: DirectoryUser): PersonLabel => ({
  name: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username,
  caption: user.username,
});
const groupLabel = (group: DirectoryGroup): PersonLabel => ({
  name: group.name,
  caption: group.path ?? '',
});
const assignmentLabel = (item: CatalogAssignment, names: Map<string, PersonLabel | null>) =>
  names.get(subjectKey(item)) ?? { name: item.externalId, caption: '' };
const assignmentStatus = (item: CatalogAssignment, now: number) => {
  if (item.validUntil && Date.parse(item.validUntil) <= now) return 'Истекло';
  if (item.validFrom && Date.parse(item.validFrom) > now) return 'Ожидает начала';
  return '';
};
const newDraft = (): Draft => ({
  subjectType: 'user',
  externalId: '',
  permissions: [],
  validFrom: '',
  validUntil: '',
});
const editDraft = (item: CatalogAssignment): Draft => ({
  id: item.id,
  subjectType: item.subjectType,
  externalId: item.externalId,
  permissions: item.permissions,
  validFrom: localDateTime(item.validFrom),
  validUntil: localDateTime(item.validUntil),
});

function assignmentRows(
  items: CatalogAssignment[] | undefined,
  id: string | undefined,
  kind: CatalogSelection['kind'] | undefined,
  folderId: string | null | undefined,
  canInherit: boolean | undefined,
): AssignmentRow[] {
  if (!id || !items) return [];
  const rows: AssignmentRow[] = [];
  for (const item of items) {
    if (kind === 'folder' ? item.folderId === id : item.connectionId === id)
      rows.push({ item, inherited: false });
    else if (kind === 'connection' && canInherit === true && folderId && item.folderId === folderId)
      rows.push({ item, inherited: true });
  }
  return rows.sort((a, b) => Number(a.inherited) - Number(b.inherited));
}

function useAssignmentLabels(
  { version, request, onSessionExpired }: AccessSession,
  rows: AssignmentRow[],
  active: boolean,
) {
  const cache = useRef(new Map<string, PersonLabel | null>());
  const [names, setNames] = useState(cache.current);
  useEffect(() => {
    if (!active) return;
    const subjects = new Map<string, CatalogAssignment>();
    for (const { item } of rows) {
      const key = subjectKey(item);
      if (!cache.current.has(key) && directoryExternalIdSchema.safeParse(item.externalId).success)
        subjects.set(key, item);
    }
    const controller = new AbortController();
    const options = { version, signal: controller.signal };
    const entries = [...subjects];
    const resolveNames = async () => {
      for (let offset = 0; offset < entries.length && !controller.signal.aborted; offset += 6) {
        const batch = await Promise.all(
          entries.slice(offset, offset + 6).map(async ([key, item]) => {
            const id = encodeURIComponent(item.externalId);
            try {
              if (item.subjectType === 'user') {
                const { item: user } = await request(
                  directoryPath + 'users/' + id,
                  adminDirectorySchemas.user,
                  options,
                );
                return [key, user.issuer === item.issuer ? userLabel(user) : null] as const;
              }
              const { item: group } = await request(
                directoryPath + 'groups/' + id,
                adminDirectorySchemas.group,
                options,
              );
              return [key, group.issuer === item.issuer ? groupLabel(group) : null] as const;
            } catch (error) {
              if (!controller.signal.aborted && isUnauthorized(error)) {
                controller.abort();
                onSessionExpired();
              }
              return [key, null] as const;
            }
          }),
        );
        if (controller.signal.aborted) return;
        const next = new Map(cache.current);
        for (const [key, label] of batch) next.set(key, label);
        cache.current = next;
        setNames(next);
      }
    };
    void resolveNames();
    return () => controller.abort();
  }, [active, onSessionExpired, request, rows, version]);
  return names;
}

function DirectoryPicker({
  version,
  request,
  onSessionExpired,
  subjectType,
  onSelect,
}: AccessSession & {
  subjectType: SubjectType;
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<{ value: string; offset: number }>();
  const [results, setResults] = useState<{
    rows: (PersonLabel & { id: string })[];
    offset: number;
    limit: number;
    hasMore: boolean;
  }>();
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ offset: String(search.offset), limit: '15' });
    if (search.value) params.set('search', search.value);
    const options = { version, signal: controller.signal };
    const lookup = async () => {
      try {
        let rows: (PersonLabel & { id: string })[];
        let page: { offset: number; limit: number; hasMore: boolean };
        if (subjectType === 'user') {
          const users = await request(
            directoryPath + 'users?' + params,
            adminDirectorySchemas.users,
            options,
          );
          rows = users.items.map((user) => ({ id: user.externalId, ...userLabel(user) }));
          page = users;
        } else {
          const groups = await request(
            directoryPath + 'groups?' + params,
            adminDirectorySchemas.groups,
            options,
          );
          rows = groups.items.map((group) => ({ id: group.externalId, ...groupLabel(group) }));
          page = groups;
        }
        if (!controller.signal.aborted)
          setResults({ rows, offset: page.offset, limit: page.limit, hasMore: page.hasMore });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isUnauthorized(error)) onSessionExpired();
        else
          setFailure(
            error instanceof RequestError && error.code === 'directory_query_too_broad'
              ? 'Уточните название группы.'
              : 'Каталог Keycloak недоступен. Можно указать внешний ID.',
          );
      } finally {
        if (!controller.signal.aborted) setPending(false);
      }
    };
    void lookup();
    return () => controller.abort();
  }, [onSessionExpired, request, search, subjectType, version]);

  const load = (value: string, offset: number) => {
    setPending(true);
    setFailure('');
    setResults(undefined);
    setSearch({ value, offset });
  };
  return (
    <div className="access-directory-picker">
      <label className="catalog-field">
        Поиск в Keycloak
        <input
          type="search"
          value={query}
          maxLength={200}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              load(query.trim(), 0);
            }
          }}
        />
      </label>
      <button type="button" className="secondary" onClick={() => load(query.trim(), 0)}>
        Найти
      </button>
      {pending && <p role="status">Ищем в каталоге…</p>}
      {failure && <p role="status">{failure}</p>}
      {results && (
        <div className="access-picker-results">
          {!results.rows.length && <p role="status">Ничего не найдено.</p>}
          {results.rows.map(({ id, name, caption }) => (
            <button type="button" key={id} onClick={() => onSelect(id)}>
              <span>{name}</span>
              {caption && <small>{caption}</small>}
            </button>
          ))}
          {(results.offset > 0 || results.hasMore) && (
            <div className="catalog-actions">
              <button
                type="button"
                className="secondary"
                disabled={!results.offset}
                onClick={() =>
                  load(search?.value ?? '', Math.max(0, results.offset - results.limit))
                }
              >
                Назад
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!results.hasMore}
                onClick={() => load(search?.value ?? '', results.offset + results.limit)}
              >
                Далее
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PermissionInputs({
  values,
  onChange,
}: {
  values: CatalogPermission[];
  onChange?: (next: CatalogPermission[]) => void;
}) {
  return (
    <div className="access-permission-switches" role="group" aria-label="Права">
      {catalogPermissionSchema.options.map((permission) => (
        <label key={permission}>
          {permissionLabels[permission]}
          <input
            type="checkbox"
            checked={values.includes(permission)}
            disabled={!onChange}
            onChange={(event) =>
              onChange?.(
                event.currentTarget.checked
                  ? [...values, permission]
                  : values.filter((value) => value !== permission),
              )
            }
          />
        </label>
      ))}
    </div>
  );
}

export function CatalogAccessPanel(props: CatalogAccessPanelProps) {
  return <AccessPanel key={props.version} {...props} />;
}

function AccessPanel(props: CatalogAccessPanelProps) {
  const { active, selection, version, request, onSessionExpired, onPendingChange } = props;
  const [load, setLoad] = useState<AssignmentLoad>();
  const [revision, setRevision] = useState(0);
  const [views, setViews] = useState<Record<string, ResourceView>>({});
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const mutateController = useRef<AbortController | null>(null);
  const loadController = useRef<AbortController | null>(null);
  const resourceKey = selection ? selection.kind + ':' + selection.id : '';
  const view = views[resourceKey] ?? {};
  const { draft, revoke } = view;
  const pending = Boolean(draft);
  const items = load && 'items' in load ? load.items : undefined;
  const { id, kind, folderId, canInherit } = selection ?? {};
  const rows = useMemo(
    () => assignmentRows(items, id, kind, folderId, canInherit),
    [items, id, kind, folderId, canInherit],
  );
  const names = useAssignmentLabels(props, rows, active);
  const query = filter.trim().toLocaleLowerCase('ru');
  const now = Date.now();
  const filtered = rows.filter(({ item }) => {
    const label = assignmentLabel(item, names);
    return [label.name, label.caption, item.externalId].some((value) =>
      value.toLocaleLowerCase('ru').includes(query),
    );
  });
  const selected = filtered.find(({ item }) => item.id === view.selected) ?? filtered[0];
  const shown = draft?.id ? rows.find(({ item }) => item.id === draft.id) : selected;

  useEffect(() => onPendingChange?.(pending), [onPendingChange, pending]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  useEffect(() => () => mutateController.current?.abort(), []);

  useEffect(() => {
    if (!active || busy) return;
    const controller = new AbortController();
    loadController.current = controller;
    void request(adminPaths.assignments, catalogAssignmentsSchema, {
      signal: controller.signal,
      version,
    }).then(
      (data) => {
        if (!controller.signal.aborted) setLoad(data);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (isUnauthorized(error)) onSessionExpired();
        else {
          if (error instanceof RequestError && error.status === 403) setViews({});
          setLoad({ error: assignmentFailureMessage(error) });
        }
      },
    );
    return () => {
      controller.abort();
      if (loadController.current === controller) loadController.current = null;
    };
  }, [active, busy, onSessionExpired, request, revision, version]);

  const update = (next: ResourceView) =>
    setViews((previous) => ({ ...previous, [resourceKey]: next }));
  const setDraft = (next: Draft) => update({ ...view, draft: next });
  const refresh = () => {
    setLoad(undefined);
    setRevision((value) => value + 1);
  };
  const mutate = async (itemId: string | undefined, input?: CatalogAssignmentInput) => {
    if (mutateController.current) return;
    loadController.current?.abort();
    const controller = new AbortController();
    const path = adminPaths.assignments + (itemId ? '/' + encodeURIComponent(itemId) : '');
    mutateController.current = controller;
    setBusy(true);
    try {
      const options = { version, signal: controller.signal };
      if (input) {
        const saved = await request(path, catalogAssignmentSchema, {
          ...options,
          method: itemId ? 'PUT' : 'POST',
          body: input,
        });
        if (controller.signal.aborted) return;
        setLoad((state) => {
          if (!state || !('items' in state)) return state;
          return {
            items: itemId
              ? state.items.map((item) => (item.id === itemId ? saved : item))
              : [...state.items, saved],
          };
        });
        setFilter('');
        update({ selected: saved.id, notice: 'Назначение сохранено.' });
      } else {
        await request(path, z.undefined(), { ...options, method: 'DELETE' });
        if (controller.signal.aborted) return;
        setLoad((state) =>
          state && 'items' in state
            ? { items: state.items.filter((item) => item.id !== itemId) }
            : state,
        );
        update({ notice: 'Назначение удалено.' });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isUnauthorized(error)) onSessionExpired();
      else if (error instanceof RequestError && error.status === 403) {
        setLoad({ error: assignmentFailureMessage(error) });
        setViews({});
      } else update({ ...view, error: assignmentFailureMessage(error) });
    } finally {
      mutateController.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selection || !draft) return;
    const original = shown?.item;
    const parsed = catalogAssignmentInputSchema.safeParse({
      subjectType: draft.subjectType,
      externalId: draft.externalId.trim(),
      folderId: selection.kind === 'folder' ? selection.id : null,
      connectionId: selection.kind === 'connection' ? selection.id : null,
      permissions: draft.permissions,
      validFrom: isoDateTime(draft.validFrom, draft.id ? original?.validFrom : null),
      validUntil: isoDateTime(draft.validUntil, draft.id ? original?.validUntil : null),
    });
    if (!parsed.success) {
      update({
        ...view,
        error: 'Укажите субъект и хотя бы одно право. Окончание должно быть позже начала.',
      });
      return;
    }
    void mutate(draft.id, parsed.data);
  };

  return (
    <section
      className="catalog-access-panel"
      id="catalog-access-panel"
      aria-label="Права на выбранный объект"
      hidden={!active}
      aria-busy={busy}
    >
      <header className="catalog-access-heading">
        {props.children}
        <h2>
          <Icon
            name={kind === 'folder' ? 'Folder' : kind === 'connection' ? 'Plug' : 'ShieldCheck'}
          />
          <span>{selection?.name ?? 'Права доступа'}</span>
        </h2>
        <button
          type="button"
          className="secondary access-refresh"
          aria-label="Обновить назначения"
          title="Обновить назначения"
          onClick={refresh}
          disabled={busy || pending || !load}
        >
          <Icon name="RefreshCw" />
        </button>
        <button
          type="button"
          className="secondary"
          aria-label="Добавить назначение"
          disabled={!selection || !items || busy || pending}
          onClick={() => update({ draft: newDraft() })}
        >
          <Icon name="Plus" />
          Добавить
        </button>
      </header>
      {selection && (
        <div className="catalog-access-search">
          <Icon name="Search" />
          <input
            type="search"
            aria-label="Поиск групп и пользователей"
            placeholder="Поиск групп и пользователей"
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
        </div>
      )}
      {load && 'error' in load && (
        <p className="warning" role="alert">
          {load.error}
        </p>
      )}
      {selection && !load && (
        <p className="access-message" role="status">
          Загружаем назначения…
        </p>
      )}
      {selection && kind === 'connection' && folderId && canInherit === undefined && (
        <p className="access-message">
          Не удалось определить наследование.{' '}
          <button
            type="button"
            className="directory-link"
            onClick={() => props.onSelectFolder(folderId)}
          >
            Открыть права папки
          </button>
        </p>
      )}
      {!selection && <p className="access-message">Выберите папку или подключение в каталоге.</p>}
      {selection && items && (
        <>
          <div className="access-list-label">
            <span>Группы и пользователи</span>
            <span>Права</span>
          </div>
          {!filtered.length && (
            <p className="access-message">
              {query ? 'Ничего не найдено.' : 'Назначений доступа пока нет.'}
            </p>
          )}
          <ul className="access-subject-list">
            {filtered.map((row) => {
              const { item, inherited } = row;
              const label = assignmentLabel(item, names);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={!draft && selected?.item.id === item.id}
                    disabled={busy || pending}
                    onClick={() => update({ selected: item.id })}
                  >
                    <span className="access-avatar">
                      {item.subjectType === 'group' ? (
                        <Icon name="Folder" />
                      ) : (
                        [...label.name][0]?.toLocaleUpperCase('ru')
                      )}
                    </span>
                    <span className="access-subject">
                      <strong>{label.name}</strong>
                      <small>
                        {[
                          subjectTypeLabel[item.subjectType],
                          label.caption,
                          inherited ? 'Из папки' : '',
                          assignmentStatus(item, now),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    </span>
                    <span className="access-summary">
                      {item.permissions
                        .map((permission) => permissionLabels[permission])
                        .join(', ')}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {view.notice && (
        <p className="access-message" role="status">
          {view.notice}
        </p>
      )}
      {view.error && (
        <p className="warning" role="alert">
          {view.error}
        </p>
      )}
      {selection &&
        (draft ? (
          <section
            className="access-editor"
            aria-label={draft.id ? 'Редактирование назначения' : 'Новое назначение'}
          >
            <h3>
              {draft.id && shown ? assignmentLabel(shown.item, names).name : 'Новое назначение'}
            </h3>
            <form onSubmit={save}>
              <fieldset disabled={busy}>
                {!draft.id && (
                  <>
                    <label className="catalog-field">
                      Тип субъекта
                      <select
                        value={draft.subjectType}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            subjectType: event.currentTarget.value === 'group' ? 'group' : 'user',
                            externalId: '',
                          })
                        }
                      >
                        <option value="user">Пользователь</option>
                        <option value="group">Группа</option>
                      </select>
                    </label>
                    <details>
                      <summary>Выбрать в каталоге Keycloak</summary>
                      <DirectoryPicker
                        key={draft.subjectType}
                        {...props}
                        subjectType={draft.subjectType}
                        onSelect={(externalId) => setDraft({ ...draft, externalId })}
                      />
                    </details>
                    <label className="catalog-field">
                      Внешний ID
                      <input
                        value={draft.externalId}
                        maxLength={512}
                        required
                        onChange={(event) =>
                          setDraft({ ...draft, externalId: event.currentTarget.value })
                        }
                      />
                    </label>
                  </>
                )}
                <PermissionInputs
                  values={draft.permissions}
                  onChange={(next) => setDraft({ ...draft, permissions: next })}
                />
                <div className="access-dates">
                  <label className="catalog-field">
                    Начало действия
                    <input
                      type="datetime-local"
                      step="0.001"
                      value={draft.validFrom}
                      onChange={(event) =>
                        setDraft({ ...draft, validFrom: event.currentTarget.value })
                      }
                    />
                  </label>
                  <label className="catalog-field">
                    Окончание действия
                    <input
                      type="datetime-local"
                      step="0.001"
                      value={draft.validUntil}
                      onChange={(event) =>
                        setDraft({ ...draft, validUntil: event.currentTarget.value })
                      }
                    />
                  </label>
                </div>
                <small>Время местное. Пустая дата снимает ограничение.</small>
                <div className="catalog-actions access-editor-actions">
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => update(draft.id ? { selected: draft.id } : {})}
                  >
                    Отмена
                  </button>
                  <button type="submit" className="primary">
                    {draft.id ? 'Сохранить назначение' : 'Создать назначение'}
                  </button>
                </div>
              </fieldset>
            </form>
          </section>
        ) : selected ? (
          <section className="access-editor" aria-label="Права выбранного субъекта">
            <h3>Права · {assignmentLabel(selected.item, names).name}</h3>
            {selected.inherited && folderId && (
              <p className="access-source">
                Наследование ·{' '}
                <button
                  type="button"
                  className="directory-link"
                  onClick={() => props.onSelectFolder(folderId)}
                >
                  {selection.folderName ?? 'Права папки'}
                </button>
              </p>
            )}
            <PermissionInputs
              values={selected.item.permissions}
              {...(!selected.inherited &&
                !busy &&
                revoke !== selected.item.id && {
                  onChange: (permissions: CatalogPermission[]) =>
                    update({
                      selected: selected.item.id,
                      draft: { ...editDraft(selected.item), permissions },
                    }),
                })}
            />
            <p className="access-term">
              Срок действия
              <span>
                {selected.item.validFrom || selected.item.validUntil
                  ? [
                      selected.item.validFrom && 'с ' + displayTime(selected.item.validFrom),
                      selected.item.validUntil && 'до ' + displayTime(selected.item.validUntil),
                    ]
                      .filter(Boolean)
                      .join(' ')
                  : 'Бессрочно'}
              </span>
            </p>
            {!selected.inherited && (
              <div className="catalog-actions access-editor-actions">
                {revoke === selected.item.id ? (
                  <>
                    <p className="access-revoke-label">Удалить назначение?</p>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => update({ selected: selected.item.id })}
                    >
                      Отмена
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => void mutate(selected.item.id)}
                    >
                      Удалить назначение
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        update({ selected: selected.item.id, draft: editDraft(selected.item) })
                      }
                    >
                      Изменить срок
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() =>
                        update({ selected: selected.item.id, revoke: selected.item.id })
                      }
                    >
                      Отозвать доступ
                    </button>
                  </>
                )}
              </div>
            )}
          </section>
        ) : null)}
    </section>
  );
}
