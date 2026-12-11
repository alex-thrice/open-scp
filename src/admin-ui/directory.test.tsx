import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectoryView, type DirectoryRequest } from './directory';
import type { DirectoryGroup, DirectoryUser } from '../shared/admin-directory';

const prefix = '/api/v1/admin/directory';
const issuer = 'https://id.example.test/realms/staging';
const refreshedAt = '2026-01-19T12:15:00Z';

const alice: DirectoryUser = {
  issuer,
  externalId: 'external:alice',
  username: 'alice',
  firstName: 'Алиса',
  lastName: null,
  email: 'alice@example.test',
  enabled: true,
};

const blocked: DirectoryUser = {
  ...alice,
  externalId: 'external:second-alice',
  firstName: 'Алиса',
  username: 'alice-second',
  email: null,
  enabled: false,
};

const team: DirectoryGroup = {
  issuer,
  externalId: 'external:team',
  name: 'Команда',
  path: '/Команда',
  parentId: null,
};

const subGroup: DirectoryGroup = {
  ...team,
  externalId: 'external:subgroup',
  name: 'Подкоманда',
  path: '/Команда/Подкоманда',
  parentId: team.externalId,
};

const paged = <Item,>(items: Item[], hasMore = false, offset = 0) => ({
  items,
  hasMore,
  offset,
  limit: 25,
  refreshedAt,
});

const rejected = (status: number) => Object.assign(new Error('Request failed'), { status });

const fixture = (respond: (path: string) => unknown | Promise<unknown>) => {
  const calls = vi.fn(respond);
  const onSessionExpired = vi.fn();
  const request: DirectoryRequest = async (path, schema, { version }) => {
    expect(version).toBe('authenticated-session');
    return schema.parse(await calls(path));
  };
  return {
    onSessionExpired,
    calls,
    ...render(
      <DirectoryView
        version="authenticated-session"
        request={request}
        onSessionExpired={onSessionExpired}
      />,
    ),
  };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Admin identity directory', () => {
  it('searches and pages users and keeps same-name users distinct', async () => {
    const { calls } = fixture((path) => {
      if (path === prefix + '/users?offset=0&limit=25') return paged([alice], true);
      if (path === prefix + '/users?offset=25&limit=25') return paged([blocked], false, 25);
      if (path === prefix + '/users?offset=0&limit=25&search=alice-second') return paged([blocked]);
      if (path === prefix + '/users/external%3Asecond-alice') return { item: blocked, refreshedAt };
      if (path === prefix + '/users/external%3Asecond-alice/groups?offset=0&limit=25')
        return paged([]);
      throw new Error('Unexpected request');
    });
    expect(await screen.findByText('alice@example.test')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Следующая' }));
    expect(await screen.findByText('Записи 26–26')).toBeTruthy();
    expect(screen.getByText('alice-second')).toBeTruthy();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Поиск пользователей' }), {
      target: { value: '  alice-second  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Найти' }));
    expect(await screen.findByText('Заблокирован')).toBeTruthy();
    expect(calls).toHaveBeenLastCalledWith(prefix + '/users?offset=0&limit=25&search=alice-second');

    fireEvent.click(screen.getByRole('button', { name: 'Алиса' }));
    expect(await screen.findByText('external:second-alice')).toBeTruthy();
    expect(screen.getByText(issuer)).toBeTruthy();
    expect(screen.getByText('Группы на этой странице не найдены.')).toBeTruthy();
  });

  it('opens membership in both directions and browses nested groups', async () => {
    fixture((path) => {
      if (path.startsWith(prefix + '/groups?')) return paged([team]);
      if (path === prefix + '/groups/external%3Ateam') return { item: team, refreshedAt };
      if (path.startsWith(prefix + '/groups/external%3Ateam/members?')) return paged([alice]);
      if (path.startsWith(prefix + '/groups/external%3Ateam/children?')) return paged([subGroup]);
      if (path === prefix + '/users/external%3Aalice') return { item: alice, refreshedAt };
      if (path.startsWith(prefix + '/users/external%3Aalice/groups?')) return paged([team]);
      if (path.startsWith(prefix + '/users?')) return paged([]);
      throw new Error('Unexpected request');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Группы' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Команда' }));
    expect(await screen.findByText('external:team')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Алиса' }));
    expect(await screen.findByText('external:alice')).toBeTruthy();
    const results = screen.getByRole('region', { name: 'Результаты каталога' });
    expect(within(results).getByRole('button', { name: 'Команда' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    fireEvent.click(screen.getByRole('button', { name: 'Вложенные группы' }));
    expect(await screen.findByRole('button', { name: 'Подкоманда' })).toBeTruthy();
    expect(screen.getByText('/Команда/Подкоманда')).toBeTruthy();
  });

  it('retains the last refresh on an outage and separates an empty response from an error', async () => {
    let status: number | undefined;
    fixture(() => {
      if (status) throw rejected(status);
      return paged([]);
    });
    expect(await screen.findByText('Пользователи на этой странице не найдены.')).toBeTruthy();
    const first = screen.getByText('Обновлено').querySelector('time')?.dateTime;
    expect(first).toBe(refreshedAt);

    status = 503;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Показаны устаревшие данные.');
    expect(screen.getByText('Обновлено').querySelector('time')?.dateTime).toBe(first);

    status = 403;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(
      await screen.findByText('У вас нет права на просмотр каталога пользователей и групп.'),
    ).toBeTruthy();
    expect(screen.queryByText('Обновлено')).toBeNull();
    expect(screen.queryByText('Пользователи на этой странице не найдены.')).toBeNull();
  });

  it('asks for a narrower query only when the group search is too broad', async () => {
    let tooBroad = true;
    fixture((path) => {
      if (path.startsWith(prefix + '/groups?')) {
        const error = rejected(400);
        throw tooBroad ? Object.assign(error, { code: 'directory_query_too_broad' }) : error;
      }
      return paged([]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Группы' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Слишком много групп. Уточните поиск.',
    );
    tooBroad = false;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByText('Не удалось обработать параметры поиска.')).toBeTruthy();
  });

  it('reports the group limit in a membership card without a search hint', async () => {
    fixture((path) => {
      if (path === prefix + '/users/external%3Aalice') return { item: alice, refreshedAt };
      if (path.startsWith(prefix + '/users/external%3Aalice/groups?')) {
        throw Object.assign(rejected(400), { code: 'directory_query_too_broad' });
      }
      return paged([alice]);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Алиса' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'В списке слишком много групп для отображения.',
    );
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('hides previous directory records when the session expires', async () => {
    let expired = false;
    const { onSessionExpired } = fixture(() => {
      if (expired) throw rejected(401);
      return paged([alice]);
    });
    expect(await screen.findByText('alice@example.test')).toBeTruthy();
    expired = true;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await act(async () => Promise.resolve());
    expect(onSessionExpired).toHaveBeenCalledOnce();
    expect(screen.queryByText('alice@example.test')).toBeNull();
  });

  it('refreshes only while visible and unmounts the timer with the section', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { calls, unmount } = fixture(() => paged([alice]));
    expect(await screen.findByText('alice@example.test')).toBeTruthy();

    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(calls).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(calls).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => Promise.resolve());
    expect(calls).toHaveBeenCalledTimes(3);
    unmount();
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(calls).toHaveBeenCalledTimes(3);
  });
});
