import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogAssignment, CatalogAssignmentInput } from '../shared/admin-access';
import { adminPaths } from './api-contract';
import { App } from './main';

const issuer = 'https://login.example.test/realms/example';
const sessionVersion = 'admin-session';
const folder = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Проекты',
  parentId: null,
};
const connection = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Сервер сборки',
  folderId: folder.id,
  protocol: 'sftp',
  enabled: true,
  inheritPermissions: false,
};
const user = {
  issuer,
  externalId: 'user-1',
  username: 'operator',
  firstName: 'Анна',
  lastName: 'Волкова',
  email: 'operator@example.test',
  enabled: true,
};
const assignment: CatalogAssignment = {
  id: '00000000-0000-4000-8000-000000000003',
  issuer,
  externalId: user.externalId,
  subjectType: 'user',
  folderId: null,
  connectionId: connection.id,
  permissions: ['read'],
  validFrom: null,
  validUntil: null,
};

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('uses the runtime base path for the session probe and sign-in link', async () => {
  const base = document.createElement('meta');
  base.name = 'openscp-path-base';
  base.content = '/ops/console';
  document.head.append(base);
  const fetchAdmin = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetchAdmin);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    render(<App />);

    const signIn = await screen.findByRole('link', { name: 'Войти через Keycloak' });
    expect(signIn.getAttribute('href')).toBe('/ops/console/auth/login');
    expect(fetchAdmin).toHaveBeenCalledWith(
      '/ops/console/auth/me',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  } finally {
    base.remove();
  }
});

it('keeps the selection and pending grant changes when the rights panel is collapsed', async () => {
  const updated = vi.fn<(input: CatalogAssignmentInput) => void>();
  const fetchAdmin = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
    if (path === '/auth/me') return Response.json({ sessionVersion });
    expect(new Headers(init?.headers).get('X-OpenSCP-Session-Version')).toBe(sessionVersion);
    if (path === adminPaths.identity)
      return Response.json({ issuer, subject: 'administrator', roles: ['access-admin'] });
    if (path === adminPaths.accessTargets)
      return Response.json({ folders: [folder], connections: [connection] });
    if (path === adminPaths.catalog) return new Response(null, { status: 403 });
    if (path === adminPaths.assignments) return Response.json({ items: [assignment] });
    if (path === adminPaths.assignments + '/' + assignment.id && init?.method === 'PUT') {
      const input = JSON.parse(String(init.body)) as CatalogAssignmentInput;
      updated(input);
      return Response.json({ ...assignment, ...input });
    }
    if (path.startsWith('/api/v1/admin/directory/')) {
      const refreshedAt = '2026-12-11T00:00:00.000Z';
      return Response.json(
        path.split('?')[0]?.endsWith('/' + user.externalId)
          ? { item: user, refreshedAt }
          : { items: [user], offset: 0, limit: 25, hasMore: false, refreshedAt },
      );
    }
    throw new Error('Unexpected Admin API request: ' + path);
  });
  vi.stubGlobal('fetch', fetchAdmin);
  vi.stubGlobal(
    'matchMedia',
    vi.fn((media: string) => ({
      matches: false,
      media,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  render(<App />);

  const target = await screen.findByRole('button', { name: connection.name });
  fireEvent.click(target);
  const rights = await screen.findByRole('region', { name: 'Права на выбранный объект' });
  const panel = within(rights);
  fireEvent.click(await panel.findByRole('button', { name: /Анна Волкова|user-1/u }));
  const edit = panel.getByRole<HTMLInputElement>('checkbox', { name: 'Редактирование' });
  fireEvent.click(edit);
  expect(edit.checked).toBe(true);

  const collapse = screen.getByRole('button', { name: 'Скрыть панель прав' });
  expect(collapse.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(collapse);
  expect(screen.queryByRole('region', { name: 'Права на выбранный объект' })).toBeNull();
  expect(updated).not.toHaveBeenCalled();

  const expand = screen.getByRole('button', { name: 'Показать панель прав' });
  expect(expand.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(expand);
  const reopened = within(screen.getByRole('region', { name: 'Права на выбранный объект' }));
  expect(reopened.getByText(connection.name, { exact: true })).toBeTruthy();
  expect(reopened.getByRole<HTMLInputElement>('checkbox', { name: 'Редактирование' }).checked).toBe(
    true,
  );
  fireEvent.click(reopened.getByRole('button', { name: 'Сохранить назначение' }));
  expect(await reopened.findByText('Назначение сохранено.')).toBeTruthy();
  expect(updated).toHaveBeenCalledExactlyOnceWith({
    externalId: user.externalId,
    subjectType: 'user',
    folderId: null,
    connectionId: connection.id,
    permissions: ['read', 'edit'],
    validFrom: null,
    validUntil: null,
  });
  expect(fetchAdmin.mock.calls.some(([path]) => path === adminPaths.catalog)).toBe(false);
});
