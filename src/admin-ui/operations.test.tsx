import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { defaultFileAuditPolicy } from '../shared/enterprise-operations';
import { adminPaths } from './api-contract';
import { AuditView } from './audit';
import { AuditPolicyView } from './audit-policy';
import { RequestError, type AdminRequest } from './request';
import { SessionsView } from './sessions';

const id = '00000000-0000-4000-8000-000000000001';
const connectionId = '00000000-0000-4000-8000-000000000002';
const eventId = '00000000-0000-4000-8000-000000000003';
const operationId = '00000000-0000-4000-8000-000000000004';
const issuer = 'https://login.example.test/realms/example';
const active = {
  id,
  issuer,
  subject: 'user-1',
  connectionId,
  startedAt: new Date().toISOString(),
  checkedAt: new Date().toISOString(),
  leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  closedAt: null,
  closeRequestedAt: null,
  closeReason: null,
  terminalOpen: true,
  transferCount: 2,
  fileAuditRevision: 4,
  fileAuditAvailable: false,
  fileAuditLost: 2,
};

const observe = (handle: AdminRequest) => {
  const request =
    vi.fn<(path: string, schema: unknown, options: Parameters<AdminRequest>[2]) => void>();
  const observed: AdminRequest = (path, schema, options) => {
    request(path, schema, options);
    return handle(path, schema, options);
  };
  return { request, props: { version: 'session', request: observed, onSessionExpired: vi.fn() } };
};

const submit = (name: string) => {
  const button = screen.getByRole('button', { name });
  const form = button.closest('form');
  if (!form) throw new Error('Missing form');
  fireEvent.submit(form);
};

describe('Admin sessions and audit', () => {
  it('distinguishes an acknowledged command from a confirmed close', async () => {
    let list: unknown[] = [active];
    const { request, props } = observe(async (_path, schema, options) =>
      schema.parse(options?.method === 'POST' ? { requested: true } : { items: list }),
    );
    render(<SessionsView {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Завершить сеанс ' + id }));
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить завершение' }));
    expect(
      await screen.findByText('Запрошено завершение. Ожидаем подтверждение шлюза.'),
    ).toBeTruthy();
    expect(screen.queryByText('Завершён администратором')).toBeNull();
    expect(request).toHaveBeenCalledWith(
      adminPaths.sessions + '/' + id + '/terminate',
      expect.anything(),
      { version: 'session', method: 'POST' },
    );

    list = [{ ...active, closedAt: new Date().toISOString(), closeReason: 'manual' }];
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByText('Завершён администратором')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Завершить сеанс ' + id })).toBeNull();
  });

  it('shows only corporate file fields and submits the selected audit filters', async () => {
    const event = {
      eventId,
      operationId,
      connectionId,
      sessionId: id,
      policyRevision: 4,
      occurredAt: active.startedAt,
      user: { iss: issuer, sub: active.subject },
      action: 'copy',
      side: 'source',
      sourcePath: '/corporate/report.csv',
      sizeBytes: 16,
      outcome: 'success',
      errorCode: null,
    };
    const { request, props } = observe(async (_path, schema) => schema.parse({ items: [event] }));
    render(<AuditView {...props} scope="file" />);
    expect(await screen.findByText(event.sourcePath)).toBeTruthy();
    expect(screen.getByText(/Копирование/u, { selector: 'td' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('ID операции'), { target: { value: operationId } });
    fireEvent.change(screen.getByLabelText('Действие'), { target: { value: 'copy' } });
    submit('Показать записи');
    await waitFor(() => {
      const path = String(request.mock.lastCall?.[0]);
      const url = new URL(path, 'https://admin.example.test');
      expect(url.pathname).toBe(adminPaths.fileAudit);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        operationId,
        action: 'copy',
        limit: '50',
      });
    });
  });

  it('keeps audit off by default, submits a revision and reports conflicts and Web errors', async () => {
    let conflict = true;
    const { props, request } = observe(async (path, schema, options) => {
      if (path === adminPaths.sessions) return schema.parse({ items: [active] });
      if (options?.method === 'PUT') {
        if (conflict) throw new RequestError(409);
        return schema.parse({
          revision: 5,
          fileAudit: { ...defaultFileAuditPolicy, enabled: true },
        });
      }
      return schema.parse({ revision: 4, fileAudit: defaultFileAuditPolicy });
    });
    render(<AuditPolicyView {...props} />);
    const enabled = await screen.findByRole<HTMLInputElement>('checkbox', {
      name: 'Аудит файловых операций включён',
    });
    expect(enabled.checked).toBe(false);
    expect(await screen.findByText('Шлюз сообщил об ошибке аудита.')).toBeTruthy();
    expect(screen.getByText('Потеряно событий: 2')).toBeTruthy();

    fireEvent.click(enabled);
    submit('Сохранить политику');
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('Политику уже изменили'),
    );
    expect(request).toHaveBeenCalledWith(adminPaths.auditPolicy, expect.anything(), {
      version: 'session',
      method: 'PUT',
      body: { revision: 4, fileAudit: { ...defaultFileAuditPolicy, enabled: true } },
    });

    conflict = false;
    submit('Сохранить политику');
    expect(await screen.findByText('Политика сохранена.')).toBeTruthy();
    expect(screen.getByText('Ожидаем применения ревизии 5.')).toBeTruthy();
  });
});
