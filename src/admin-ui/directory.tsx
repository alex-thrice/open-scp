import { useEffect, useState, type FormEvent } from 'react';
import type { z } from 'zod';
import {
  directoryDetailSchema,
  directoryGroupSchema,
  directoryPageSchema,
  directoryUserSchema,
  type DirectoryDetail,
  type DirectoryGroup,
  type DirectoryPage,
  type DirectoryUser,
} from '../shared/admin-directory';

const endpoint = '/api/v1/admin/directory';
const pageSize = 25;
const refreshInterval = 60_000;
const usersSchema = directoryPageSchema(directoryUserSchema);
const groupsSchema = directoryPageSchema(directoryGroupSchema);
const userDetailSchema = directoryDetailSchema(directoryUserSchema);
const groupDetailSchema = directoryDetailSchema(directoryGroupSchema);

type Resource = 'users' | 'groups';
type Location =
  | { kind: 'list'; resource: Resource; search: string; offset: number }
  | { kind: 'user'; id: string; offset: number }
  | { kind: 'group'; id: string; relation: 'members' | 'children'; offset: number };

type DirectoryData =
  | { kind: 'users'; list: DirectoryPage<DirectoryUser> }
  | { kind: 'groups'; list: DirectoryPage<DirectoryGroup> }
  | {
      kind: 'user';
      detail: DirectoryDetail<DirectoryUser>;
      list: DirectoryPage<DirectoryGroup>;
    }
  | {
      kind: 'group-members';
      detail: DirectoryDetail<DirectoryGroup>;
      list: DirectoryPage<DirectoryUser>;
    }
  | {
      kind: 'group-children';
      detail: DirectoryDetail<DirectoryGroup>;
      list: DirectoryPage<DirectoryGroup>;
    };

export type DirectoryRequest = <Result>(
  path: string,
  schema: z.ZodType<Result>,
  options: { version: string; signal: AbortSignal },
) => Promise<Result>;

interface DirectoryProps {
  version: string;
  request: DirectoryRequest;
  onSessionExpired: () => void;
}

interface DirectoryFailure {
  status: number | undefined;
  queryTooBroad: boolean;
}

interface LoadState {
  location: Location;
  version: string;
  pending: boolean;
  data?: DirectoryData;
  failure?: DirectoryFailure;
}

const listLocation = (resource: Resource): Location => ({
  kind: 'list',
  resource,
  search: '',
  offset: 0,
});

const load = async (
  request: DirectoryRequest,
  version: string,
  location: Location,
  signal: AbortSignal,
): Promise<DirectoryData> => {
  const options = { version, signal };
  const query = new URLSearchParams({ offset: String(location.offset), limit: String(pageSize) });
  if (location.kind === 'list') {
    if (location.search) query.set('search', location.search);
    const path = endpoint + '/' + location.resource + '?' + query;
    return location.resource === 'users'
      ? { kind: 'users', list: await request(path, usersSchema, options) }
      : { kind: 'groups', list: await request(path, groupsSchema, options) };
  }

  const user = location.kind === 'user';
  const base = endpoint + '/' + (user ? 'users' : 'groups') + '/' + encodeURIComponent(location.id);
  if (user) {
    const [detail, list] = await Promise.all([
      request(base, userDetailSchema, options),
      request(base + '/groups?' + query, groupsSchema, options),
    ]);
    return { kind: 'user', detail, list };
  }
  if (location.relation === 'members') {
    const [detail, list] = await Promise.all([
      request(base, groupDetailSchema, options),
      request(base + '/members?' + query, usersSchema, options),
    ]);
    return { kind: 'group-members', detail, list };
  }
  const [detail, list] = await Promise.all([
    request(base, groupDetailSchema, options),
    request(base + '/children?' + query, groupsSchema, options),
  ]);
  return { kind: 'group-children', detail, list };
};

const describeFailure = (error: unknown): DirectoryFailure => {
  const status =
    error instanceof Error && 'status' in error && typeof error.status === 'number'
      ? error.status
      : undefined;
  return {
    status,
    queryTooBroad:
      status === 400 &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'directory_query_too_broad',
  };
};

const setIfCurrent = (state: LoadState | undefined, location: Location, version: string) =>
  state?.location === location && state.version === version ? state : undefined;

const useDirectoryData = (
  { request, version, onSessionExpired }: DirectoryProps,
  location: Location,
  refresh: number,
) => {
  const [state, setState] = useState<LoadState>();

  useEffect(() => {
    let inFlight: AbortController | undefined;
    const run = () => {
      if (inFlight || document.visibilityState === 'hidden') return;
      const controller = new AbortController();
      inFlight = controller;
      setState((previous) => ({
        ...setIfCurrent(previous, location, version),
        location,
        version,
        pending: true,
      }));
      void load(request, version, location, controller.signal).then(
        (data) => {
          if (controller.signal.aborted) return;
          inFlight = undefined;
          setState({ location, version, data, pending: false });
        },
        (failure: unknown) => {
          if (controller.signal.aborted) return;
          inFlight = undefined;
          // Если один запрос карточки завершился ошибкой, прерываем второй.
          controller.abort();
          const problem = describeFailure(failure);
          if (problem.status === 401) {
            setState(undefined);
            onSessionExpired();
            return;
          }
          setState((previous) => {
            const snapshot = setIfCurrent(previous, location, version)?.data;
            const keepSnapshot = problem.status === 503 || problem.status === undefined;
            return {
              location,
              version,
              pending: false,
              failure: problem,
              ...(keepSnapshot && snapshot ? { data: snapshot } : {}),
            };
          });
        },
      );
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        inFlight?.abort();
        inFlight = undefined;
      } else {
        run();
      }
    };
    run();
    const timer = window.setInterval(run, refreshInterval);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      inFlight?.abort();
    };
  }, [location, onSessionExpired, refresh, request, version]);

  return setIfCurrent(state, location, version);
};

const fullName = (user: DirectoryUser) =>
  [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username;

const failureText = ({ status, queryTooBroad }: DirectoryFailure, location: Location) => {
  if (queryTooBroad) {
    return location.kind === 'list' && location.resource === 'groups'
      ? 'Слишком много групп. Уточните поиск.'
      : 'В списке слишком много групп для отображения.';
  }
  if (status === 403) return 'У вас нет права на просмотр каталога пользователей и групп.';
  if (status === 404) return 'Запись удалена или больше недоступна.';
  if (status === 400) return 'Не удалось обработать параметры поиска.';
  return 'Каталог Keycloak недоступен. Повторите обновление позже.';
};

function UsersTable({ users, open }: { users: DirectoryUser[]; open: (id: string) => void }) {
  if (!users.length) return <p className="empty">Пользователи на этой странице не найдены.</p>;
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Имя</th>
            <th>Логин</th>
            <th>Почта</th>
            <th>Состояние</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={JSON.stringify([user.issuer, user.externalId])}>
              <td>
                <button
                  className="directory-link"
                  type="button"
                  onClick={() => open(user.externalId)}
                >
                  {fullName(user)}
                </button>
              </td>
              <td>{user.username}</td>
              <td>{user.email ?? '—'}</td>
              <td>{user.enabled ? 'Активен' : 'Заблокирован'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GroupsTable({ groups, open }: { groups: DirectoryGroup[]; open: (id: string) => void }) {
  if (!groups.length) return <p className="empty">Группы на этой странице не найдены.</p>;
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Группа</th>
            <th>Путь</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={JSON.stringify([group.issuer, group.externalId])}>
              <td>
                <button
                  className="directory-link"
                  type="button"
                  onClick={() => open(group.externalId)}
                >
                  {group.name}
                </button>
              </td>
              <td>{group.path ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UserCard({ user }: { user: DirectoryUser }) {
  return (
    <section className="panel" aria-labelledby="directory-user">
      <h2 id="directory-user">{fullName(user)}</h2>
      <dl>
        <dt>Логин</dt>
        <dd>{user.username}</dd>
        <dt>Почта</dt>
        <dd>{user.email ?? '—'}</dd>
        <dt>Состояние учётной записи</dt>
        <dd>{user.enabled ? 'Активен' : 'Заблокирован'}</dd>
        <dt>Внешний ID</dt>
        <dd>
          <code>{user.externalId}</code>
        </dd>
        <dt>Издатель</dt>
        <dd>{user.issuer}</dd>
      </dl>
    </section>
  );
}

function GroupCard({ group }: { group: DirectoryGroup }) {
  return (
    <section className="panel" aria-labelledby="directory-group">
      <h2 id="directory-group">{group.name}</h2>
      <dl>
        <dt>Путь</dt>
        <dd>{group.path ?? '—'}</dd>
        <dt>Внешний ID</dt>
        <dd>
          <code>{group.externalId}</code>
        </dd>
        <dt>Родительская группа</dt>
        <dd>{group.parentId ? <code>{group.parentId}</code> : '—'}</dd>
        <dt>Издатель</dt>
        <dd>{group.issuer}</dd>
      </dl>
    </section>
  );
}

function Pagination({
  list,
  change,
}: {
  list: DirectoryPage<unknown>;
  change: (offset: number) => void;
}) {
  if (!list.hasMore && list.offset === 0) return null;
  return (
    <div className="directory-actions" role="group" aria-label="Страницы каталога">
      <button
        className="secondary"
        type="button"
        disabled={list.offset === 0}
        onClick={() => change(Math.max(0, list.offset - list.limit))}
      >
        Предыдущая
      </button>
      {list.items.length > 0 && (
        <span>
          Записи {list.offset + 1}–{list.offset + list.items.length}
        </span>
      )}
      <button
        className="secondary"
        type="button"
        disabled={!list.hasMore}
        onClick={() => change(list.offset + list.limit)}
      >
        Следующая
      </button>
    </div>
  );
}

const initialLocation = listLocation('users');

export function DirectoryView(props: DirectoryProps) {
  const [trail, setTrail] = useState<Location[]>([initialLocation]);
  const [draft, setDraft] = useState('');
  const [refresh, setRefresh] = useState(0);
  const location = trail.at(-1) ?? initialLocation;
  const state = useDirectoryData(props, location, refresh);
  const data = state?.data;
  const failure = state?.failure;
  const refreshNow = () => setRefresh((value) => value + 1);
  const replace = (next: Location) => setTrail((previous) => [...previous.slice(0, -1), next]);
  const openUser = (id: string) =>
    setTrail((previous) => [...previous, { kind: 'user', id, offset: 0 }]);
  const openGroup = (id: string) =>
    setTrail((previous) => [...previous, { kind: 'group', id, relation: 'members', offset: 0 }]);
  const changeResource = (resource: Resource) => {
    setDraft('');
    setTrail([listLocation(resource)]);
  };
  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (location.kind !== 'list') return;
    const query = draft.trim();
    if (query === location.search && location.offset === 0) refreshNow();
    else replace({ ...location, search: query, offset: 0 });
  };

  return (
    <div className="directory">
      <div className="directory-toolbar">
        {location.kind === 'list' ? (
          <div className="directory-actions" role="group" aria-label="Разделы каталога">
            <button
              type="button"
              className="secondary"
              aria-pressed={location.resource === 'users'}
              onClick={() => changeResource('users')}
            >
              Пользователи
            </button>
            <button
              type="button"
              className="secondary"
              aria-pressed={location.resource === 'groups'}
              onClick={() => changeResource('groups')}
            >
              Группы
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="secondary"
            onClick={() => setTrail((previous) => previous.slice(0, -1))}
          >
            Назад
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={!state || state.pending}
          onClick={refreshNow}
        >
          Обновить
        </button>
      </div>
      {location.kind === 'list' && (
        <form className="directory-toolbar" onSubmit={search}>
          <label className="directory-field">
            {location.resource === 'users' ? 'Поиск пользователей' : 'Поиск групп'}
            <input
              type="search"
              maxLength={200}
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
          </label>
          <button className="primary" type="submit">
            Найти
          </button>
        </form>
      )}
      {data && (
        <p className="directory-freshness">
          Обновлено{' '}
          <time dateTime={data.list.refreshedAt}>
            {new Date(data.list.refreshedAt).toLocaleString('ru-RU')}
          </time>
        </p>
      )}
      {failure ? (
        <p className="warning" role="alert">
          {data ? 'Показаны устаревшие данные. ' : ''}
          {failureText(failure, location)}
        </p>
      ) : !data ? (
        <p role="status">Загружаем данные…</p>
      ) : null}
      {data?.kind === 'user' && <UserCard user={data.detail.item} />}
      {(data?.kind === 'group-members' || data?.kind === 'group-children') && (
        <GroupCard group={data.detail.item} />
      )}
      {location.kind === 'group' && (
        <div className="directory-actions" role="group" aria-label="Членство группы">
          <button
            type="button"
            className="secondary"
            aria-pressed={location.relation === 'members'}
            onClick={() => replace({ ...location, relation: 'members', offset: 0 })}
          >
            Участники
          </button>
          <button
            type="button"
            className="secondary"
            aria-pressed={location.relation === 'children'}
            onClick={() => replace({ ...location, relation: 'children', offset: 0 })}
          >
            Вложенные группы
          </button>
        </div>
      )}
      {data && (
        <section
          className="panel"
          aria-label="Результаты каталога"
          aria-busy={state?.pending ?? false}
        >
          {data.kind === 'user' && <h2>Группы пользователя</h2>}
          {data.kind === 'users' || data.kind === 'group-members' ? (
            <UsersTable users={data.list.items} open={openUser} />
          ) : (
            <GroupsTable groups={data.list.items} open={openGroup} />
          )}
          <Pagination list={data.list} change={(offset) => replace({ ...location, offset })} />
        </section>
      )}
    </div>
  );
}
