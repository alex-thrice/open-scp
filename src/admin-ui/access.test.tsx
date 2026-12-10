import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogAssignment,
  CatalogAssignmentInput,
  CatalogEffective,
} from '../shared/admin-access';
import { AccessView } from './access';
import { adminPaths } from './api-contract';
import { RequestError, type AdminRequest } from './request';

const folder = { id: '00000000-0000-4000-8000-000000000001', name: 'Проекты', parentId: null };
const connection = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Сервер',
  folderId: folder.id,
  protocol: 'sftp',
  enabled: true,
};
const assigned: CatalogAssignment = {
  id: '00000000-0000-4000-8000-000000000003',
  issuer: 'https://login.example.test/realms/example',
  externalId: 'group-1',
  subjectType: 'group',
  folderId: folder.id,
  connectionId: null,
  permissions: ['read'],
  validFrom: null,
  validUntil: null,
};

const fixture = (report: AdminRequest) => {
  const request =
    vi.fn<(path: string, schema: unknown, options: Parameters<AdminRequest>[2]) => void>();
  const observed: AdminRequest = (path, schema, options) => {
    request(path, schema, options);
    if (path === adminPaths.accessTargets)
      return Promise.resolve(schema.parse({ folders: [folder], connections: [connection] }));
    return report(path, schema, options);
  };
  const onSessionExpired = vi.fn();
  render(<AccessView version="session" request={observed} onSessionExpired={onSessionExpired} />);
  return { request, onSessionExpired };
};

const submit = (name: string) => {
  const button = screen.getByRole('button', { name });
  const form = button.closest('form');
  if (!form) throw new Error('Missing access form');
  fireEvent.submit(form);
};
const change = (scope: ReturnType<typeof within>, name: string, value: string) =>
  fireEvent.change(scope.getByLabelText(name), { target: { value } });

describe('Admin access assignments', () => {
  it('creates a group assignment, validates the time interval and replaces or removes the row', async () => {
    const { request } = fixture(async (_path, schema, options) => {
      if (options?.method === 'DELETE') return schema.parse(undefined);
      if (options?.method)
        return schema.parse({ ...assigned, ...(options.body as CatalogAssignmentInput) });
      return schema.parse({ items: [] });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить назначение' }));
    const editor = within(screen.getByRole('region', { name: 'Новое назначение' }));
    change(editor, 'Тип субъекта', 'group');
    change(editor, 'Внешний ID', 'group-1');
    change(editor, 'Папка', folder.id);
    submit('Создать назначение');
    expect(screen.getByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('хотя бы одно право'),
    );
    expect(request).toHaveBeenCalledTimes(2);
    fireEvent.click(editor.getByRole('checkbox', { name: 'Чтение' }));
    change(editor, 'Начало действия', '2027-01-03T08:30');
    change(editor, 'Окончание действия', '2027-01-02T08:30');
    submit('Создать назначение');
    expect(request).toHaveBeenCalledTimes(2);

    change(editor, 'Окончание действия', '2027-01-04T08:30');
    submit('Создать назначение');
    expect(await screen.findByText('Назначение сохранено.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(adminPaths.assignments, expect.anything(), {
      version: 'session',
      method: 'POST',
      body: {
        subjectType: 'group',
        externalId: 'group-1',
        folderId: folder.id,
        connectionId: null,
        permissions: ['read'],
        validFrom: new Date('2027-01-03T08:30').toISOString(),
        validUntil: new Date('2027-01-04T08:30').toISOString(),
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    const update = within(screen.getByRole('region', { name: 'Редактирование назначения' }));
    expect(update.getByLabelText<HTMLInputElement>('Начало действия').value).toBe(
      '2027-01-03T08:30',
    );
    change(update, 'Тип ресурса', 'connection');
    change(update, 'Подключение', connection.id);
    fireEvent.click(update.getByRole('checkbox', { name: 'Удаление' }));
    submit('Сохранить назначение');
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Редактирование назначения' })).toBeNull();
    });
    expect(request).toHaveBeenLastCalledWith(
      adminPaths.assignments + '/' + assigned.id,
      expect.anything(),
      expect.objectContaining({
        method: 'PUT',
        body: expect.objectContaining({
          connectionId: connection.id,
          folderId: null,
          permissions: ['read', 'delete'],
        }),
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }));
    expect(screen.getByRole('heading', { name: 'Удалить назначение?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить назначение' }));
    expect(await screen.findByText('Назначение удалено.')).toBeTruthy();
    expect(screen.getByText('Назначений доступа пока нет.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      adminPaths.assignments + '/' + assigned.id,
      expect.anything(),
      {
        version: 'session',
        method: 'DELETE',
      },
    );
  });

  it('shows the source of inherited group rights and distinguishes denial from service error', async () => {
    const positive: CatalogEffective = {
      permissions: ['read'],
      sources: [
        {
          permission: 'read',
          assignmentId: assigned.id,
          subjectType: 'group',
          externalId: assigned.externalId,
          folderId: folder.id,
          validFrom: null,
          validUntil: '2027-01-04T08:30:00.000Z',
        },
      ],
    };
    let result: CatalogEffective | RequestError = positive;
    const { request } = fixture(async (path, schema, options) => {
      if (options?.method === 'DELETE') return schema.parse(undefined);
      if (path === adminPaths.effectiveAccess) {
        if (result instanceof RequestError) throw result;
        return schema.parse(result);
      }
      if (path === adminPaths.assignments) return schema.parse({ items: [assigned] });
      return schema.parse(undefined);
    });
    const effective = within(await screen.findByRole('region', { name: 'Эффективные права' }));
    change(effective, 'Внешний ID пользователя', 'user-1');
    change(effective, 'Тип ресурса', 'connection');
    change(effective, 'Подключение', connection.id);
    submit('Проверить права');
    expect(await effective.findByText('Наследование · Папка · Проекты')).toBeTruthy();
    expect(effective.getByText('group-1')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(adminPaths.effectiveAccess, expect.anything(), {
      version: 'session',
      method: 'POST',
      body: { subjectId: 'user-1', folderId: null, connectionId: connection.id },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить назначение' }));
    expect(await screen.findByText('Назначение удалено.')).toBeTruthy();
    expect(effective.queryByText('Наследование · Папка · Проекты')).toBeNull();

    result = { permissions: [], sources: [] };
    submit('Проверить права');
    expect(await effective.findByText('Действующих прав нет.')).toBeTruthy();

    result = new RequestError(503);
    submit('Проверить права');
    expect(await effective.findByRole('alert')).toBeTruthy();
    expect(effective.queryByText('Действующих прав нет.')).toBeNull();
  });

  it('closes the session when an assignment operation loses authentication', async () => {
    const { onSessionExpired } = fixture(async (_path, schema, options) => {
      if (options?.method === 'DELETE') throw new RequestError(401);
      return schema.parse({ items: [assigned] });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить' }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить назначение' }));
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
  });
});
