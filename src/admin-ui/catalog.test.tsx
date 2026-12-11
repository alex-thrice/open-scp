import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogConnection, CatalogCredential } from '../shared/admin-catalog';
import { CatalogView } from './catalog';
import { RequestError, type AdminRequest } from './request';

const prefix = '/api/v1/admin/catalog/';
const folder = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Проекты',
  parentId: null,
};
const credential = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Оператор',
  kind: 'password',
  version: 3,
} satisfies CatalogCredential;
const id = '00000000-0000-4000-8000-000000000003';
const oldFingerprint = 'SHA256:' + 'A'.repeat(43);
const newFingerprint = 'SHA256:' + 'B'.repeat(42) + 'E';
const profile: CatalogConnection = {
  id,
  name: 'Сервер',
  folderId: null,
  credentialId: credential.id,
  enabled: true,
  target: { protocol: 'sftp', host: 'server.example.test', port: 22, fingerprint: oldFingerprint },
};

const fixture = (
  report: AdminRequest,
  record = profile,
  canCheck = true,
  view: 'tree' | 'credentials' = 'tree',
) => {
  const request =
    vi.fn<(path: string, schema: unknown, options: Parameters<AdminRequest>[2]) => void>();
  const observed: AdminRequest = (path, schema, options) => {
    request(path, schema, options);
    return report(path, schema, options);
  };
  const onCatalogChanged = vi.fn();
  const onSessionExpired = vi.fn();
  render(
    <CatalogView
      catalog={{
        folders: [folder],
        connections: [
          {
            id: record.id,
            name: record.name,
            folderId: record.folderId,
            enabled: record.enabled,
            protocol: record.target.protocol,
            ...(record.userCredentials ? { requiresUserCredentials: true } : {}),
          },
        ],
      }}
      canCheck={canCheck}
      view={view}
      version="session"
      request={observed}
      onCatalogChanged={onCatalogChanged}
      onSessionExpired={onSessionExpired}
    />,
  );
  return { request, onCatalogChanged, onSessionExpired };
};

const submit = (name: string) => {
  const button = screen.getByRole('button', { name });
  const form = button.closest('form');
  if (!form) throw new Error('Missing editor form');
  fireEvent.submit(form);
};

describe('Admin catalog', () => {
  it('creates a flat folder through the catalog and refreshes the overview', async () => {
    const { request, onCatalogChanged } = fixture(async (path, schema) =>
      schema.parse(path.endsWith('/credentials') ? { items: [credential] } : folder),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Создать$/u }));
    fireEvent.click(screen.getByRole('button', { name: 'Новая папка' }));
    fireEvent.change(screen.getByLabelText('Название папки'), { target: { value: folder.name } });
    submit('Создать папку');
    expect(await screen.findByText('Папка создана.')).toBeTruthy();
    expect(onCatalogChanged).toHaveBeenCalledOnce();
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'folders',
      expect.anything(),
      expect.objectContaining({
        version: 'session',
        method: 'POST',
        body: { name: folder.name },
      }),
    );
  });

  it.each([
    { from: null, to: folder.id, warning: /наследовать права выбранной папки/u },
    { from: folder.id, to: null, warning: /наследование прав папки прекратится/u },
  ])(
    'warns about moving the profile from $from to $to and confirms a changed pin',
    async ({ from, to, warning }) => {
      const current = { ...profile, folderId: from };
      const { request } = fixture(
        async (path, schema) =>
          schema.parse(path.endsWith('/credentials') ? { items: [credential] } : current),
        current,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Изменить подключение Сервер' }));
      await screen.findByRole('heading', { name: 'Настройка подключения' });
      fireEvent.change(screen.getByLabelText('Папка'), { target: { value: to ?? '' } });
      expect(screen.getByText(warning)).toBeTruthy();

      fireEvent.change(screen.getByLabelText(/^Отпечаток SSH/u), {
        target: { value: newFingerprint },
      });
      submit('Сохранить подключение');
      expect(request).toHaveBeenCalledTimes(2);
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'Подтверждаю смену доверенного отпечатка SSH' }),
      );
      submit('Сохранить подключение');
      expect(await screen.findByText('Подключение сохранено.')).toBeTruthy();
      expect(request).toHaveBeenLastCalledWith(
        prefix + 'connections/' + id,
        expect.anything(),
        expect.objectContaining({
          method: 'PATCH',
          body: {
            name: profile.name,
            credentialId: profile.credentialId,
            enabled: profile.enabled,
            inheritPermissions: true,
            folderId: to,
            target: { ...profile.target, fingerprint: newFingerprint },
            confirmFingerprintChange: true,
          },
        }),
      );
    },
  );

  it('requires a separate pin confirmation when moving a configured WebDAV profile to SSH', async () => {
    const current: CatalogConnection = {
      ...profile,
      target: { protocol: 'webdav', url: 'https://dav.example.test/' },
    };
    const { request } = fixture(
      async (path, schema) =>
        schema.parse(path.endsWith('/credentials') ? { items: [credential] } : current),
      current,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить подключение Сервер' }));
    await screen.findByRole('heading', { name: 'Настройка подключения' });
    fireEvent.change(screen.getByLabelText('Протокол'), { target: { value: 'sftp' } });
    fireEvent.change(screen.getByLabelText('Хост SSH'), { target: { value: 'ssh.example.test' } });
    fireEvent.change(screen.getByLabelText(/^Отпечаток SSH/u), {
      target: { value: newFingerprint },
    });
    submit('Сохранить подключение');
    expect(request).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Подтверждаю доверенный отпечаток SSH' }));
    submit('Сохранить подключение');
    await waitFor(() => {
      expect(request).toHaveBeenLastCalledWith(
        prefix + 'connections/' + id,
        expect.anything(),
        expect.objectContaining({
          method: 'PATCH',
          body: expect.objectContaining({ confirmFingerprintChange: true }),
        }),
      );
    });
  });

  it('disables folder inheritance explicitly when editing a profile', async () => {
    const { request } = fixture(async (path, schema) =>
      schema.parse(path.endsWith('/credentials') ? { items: [credential] } : profile),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить подключение Сервер' }));
    const inherit = await screen.findByRole<HTMLInputElement>('checkbox', {
      name: 'Наследовать права папки',
    });
    expect(inherit.checked).toBe(true);
    fireEvent.click(inherit);
    fireEvent.change(screen.getByLabelText('Папка'), { target: { value: folder.id } });
    expect(screen.getByText(/Наследование отключено/u)).toBeTruthy();
    submit('Сохранить подключение');
    await waitFor(() => {
      expect(request).toHaveBeenLastCalledWith(
        prefix + 'connections/' + id,
        expect.anything(),
        expect.objectContaining({
          method: 'PATCH',
          body: expect.objectContaining({ inheritPermissions: false, folderId: folder.id }),
        }),
      );
    });
  });

  it('does not copy a profile before credentials are explicitly selected', async () => {
    const { request } = fixture(async (path, schema) =>
      schema.parse(path.endsWith('/credentials') ? { items: [credential] } : profile),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Копировать подключение Сервер' }));
    fireEvent.change(screen.getByLabelText('Название копии'), { target: { value: 'Копия' } });
    submit('Создать копию');
    expect(request).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Учётные данные'), { target: { value: credential.id } });
    submit('Создать копию');
    expect(await screen.findByText('Копия подключения создана.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'connections/' + id + '/copy',
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: { name: 'Копия', folderId: null, credentialId: credential.id },
      }),
    );
  });

  it.each([
    { username: '', mode: { mode: 'username-password' } },
    { username: ' fixed-user ', mode: { mode: 'password', username: 'fixed-user' } },
  ] as const)(
    'creates a profile that asks the user for missing credentials ($username)',
    async ({ username, mode }) => {
      const { request } = fixture(async (path, schema) =>
        schema.parse(
          path.endsWith('/credentials')
            ? { items: [] }
            : { ...profile, credentialId: null, userCredentials: mode },
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: /^Создать$/u }));
      const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Новое подключение' });
      await waitFor(() => expect(create.disabled).toBe(false));
      fireEvent.click(create);
      fireEvent.change(screen.getByLabelText('Название подключения'), {
        target: { value: profile.name },
      });
      fireEvent.change(screen.getByLabelText('Хост SSH'), {
        target: { value: 'server.example.test' },
      });
      fireEvent.change(screen.getByLabelText(/^Отпечаток SSH/u), {
        target: { value: oldFingerprint },
      });
      fireEvent.change(screen.getByLabelText('Способ ввода учётных данных'), {
        target: { value: 'user' },
      });
      expect(screen.queryByRole('combobox', { name: /^Учётные данные/u })).toBeNull();
      fireEvent.change(screen.getByLabelText(/^Имя пользователя \(необязательно\)/u), {
        target: { value: username },
      });
      submit('Создать подключение');
      expect(await screen.findByText('Подключение создано.')).toBeTruthy();
      expect(request).toHaveBeenLastCalledWith(
        prefix + 'connections',
        expect.anything(),
        expect.objectContaining({
          method: 'POST',
          body: expect.objectContaining({
            credentialId: null,
            userCredentials: mode,
            target: profile.target,
          }),
        }),
      );
    },
  );

  it('reopens the fixed username and clears the prompt when selecting managed credentials', async () => {
    const current: CatalogConnection = {
      ...profile,
      credentialId: null,
      userCredentials: { mode: 'password', username: 'fixed-user' },
    };
    const { request } = fixture(
      async (path, schema, options) =>
        schema.parse(
          path.endsWith('/credentials')
            ? { items: [credential] }
            : options?.method === 'PATCH'
              ? profile
              : current,
        ),
      current,
    );
    expect(screen.queryByRole('button', { name: 'Проверить подключение Сервер' })).toBeNull();
    expect(
      screen.getByText('Подключение проверяется, когда пользователь вводит свои учётные данные.'),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить подключение Сервер' }));
    expect(
      (await screen.findByLabelText<HTMLInputElement>(/^Имя пользователя \(необязательно\)/u))
        .value,
    ).toBe('fixed-user');
    fireEvent.change(screen.getByLabelText('Способ ввода учётных данных'), {
      target: { value: 'managed' },
    });
    fireEvent.change(screen.getByLabelText('Учётные данные'), { target: { value: credential.id } });
    submit('Сохранить подключение');
    expect(await screen.findByText('Подключение сохранено.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'connections/' + id,
      expect.anything(),
      expect.objectContaining({
        method: 'PATCH',
        body: expect.objectContaining({ credentialId: credential.id, userCredentials: null }),
      }),
    );
  });

  it('lets a copy ask for both credentials without including connection target fields', async () => {
    const { request } = fixture(async (path, schema) =>
      schema.parse(path.endsWith('/credentials') ? { items: [credential] } : profile),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Копировать подключение Сервер' }));
    fireEvent.change(screen.getByLabelText('Название копии'), { target: { value: 'Копия' } });
    fireEvent.change(screen.getByLabelText('Способ ввода учётных данных'), {
      target: { value: 'user' },
    });
    submit('Создать копию');
    expect(await screen.findByText('Копия подключения создана.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'connections/' + id + '/copy',
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: {
          name: 'Копия',
          folderId: null,
          credentialId: null,
          userCredentials: { mode: 'username-password' },
        },
      }),
    );
  });

  it('requires a managed S3 credential after switching away from a user prompt', async () => {
    const s3Credential = {
      ...credential,
      id: '00000000-0000-4000-8000-000000000004',
      name: 'S3 account',
      kind: 's3',
    } satisfies CatalogCredential;
    const { request } = fixture(async (path, schema) =>
      schema.parse(path.endsWith('/credentials') ? { items: [credential, s3Credential] } : profile),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Создать$/u }));
    const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Новое подключение' });
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    fireEvent.change(screen.getByLabelText('Название подключения'), {
      target: { value: 'S3 profile' },
    });
    fireEvent.change(screen.getByLabelText('Способ ввода учётных данных'), {
      target: { value: 'user' },
    });
    fireEvent.change(screen.getByLabelText(/^Имя пользователя \(необязательно\)/u), {
      target: { value: 'other-user' },
    });
    fireEvent.change(screen.getByLabelText('Протокол'), { target: { value: 's3' } });
    expect(screen.queryByLabelText('Способ ввода учётных данных')).toBeNull();
    expect(screen.queryByLabelText(/^Имя пользователя \(необязательно\)/u)).toBeNull();
    expect(screen.queryByRole('option', { name: credential.name })).toBeNull();
    fireEvent.change(screen.getByLabelText('Бакет S3'), { target: { value: 'fixture-bucket' } });
    submit('Создать подключение');
    expect(request).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Учётные данные'), {
      target: { value: s3Credential.id },
    });
    submit('Создать подключение');
    expect(await screen.findByText('Подключение создано.')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'connections',
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: {
          name: 'S3 profile',
          folderId: null,
          credentialId: s3Credential.id,
          enabled: true,
          inheritPermissions: true,
          target: {
            protocol: 's3',
            region: 'us-east-1',
            bucket: 'fixture-bucket',
            forcePathStyle: false,
          },
        },
      }),
    );
  });

  it('starts secret rotation with empty fields and clears the submitted value on failure', async () => {
    const { request } = fixture(
      async (path, schema, options) => {
        if (options?.method === 'PATCH') throw new RequestError(503, 'secret_unavailable');
        if (path.endsWith('/credentials')) return schema.parse({ items: [credential] });
        throw new Error('Unexpected request');
      },
      profile,
      true,
      'credentials',
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Изменить учётные данные Оператор' }),
    );
    expect(screen.queryByLabelText('Пароль')).toBeNull();
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Заменить секрет и создать новую версию' }),
    );
    const username = screen.getByLabelText<HTMLInputElement>('Имя пользователя');
    const password = screen.getByLabelText<HTMLInputElement>('Пароль');
    expect(username.value).toBe('');
    expect(password.value).toBe('');
    fireEvent.change(username, { target: { value: 'rotation-fixture' } });
    fireEvent.change(password, { target: { value: 'write-only-fixture' } });
    submit('Сохранить учётные данные');
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Не удалось получить доступ к защищённому хранилищу учётных данных.',
    );
    expect(username.value).toBe('');
    expect(password.value).toBe('');
    expect(request).toHaveBeenLastCalledWith(
      prefix + 'credentials/' + credential.id,
      expect.anything(),
      expect.objectContaining({
        method: 'PATCH',
        body: {
          name: credential.name,
          secret: {
            kind: 'password',
            username: 'rotation-fixture',
            password: 'write-only-fixture',
          },
        },
      }),
    );
  });

  it('explains why a stale catalog entry cannot run the administrator connection check', async () => {
    fixture(async (path, schema) => {
      if (path.endsWith('/credentials')) return schema.parse({ items: [credential] });
      throw new RequestError(409, 'user_credentials_required');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить подключение Сервер' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Подключение проверяется, когда пользователь вводит свои учётные данные.',
    );
  });

  it('shows only the safe result from a connection check', async () => {
    fixture(async (path, schema) =>
      schema.parse(
        path.endsWith('/credentials')
          ? { items: [credential] }
          : { ok: false, code: 'tls_validation_failed', diagnostics: 'private-test-detail' },
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Проверить подключение Сервер' }));
    expect(await screen.findByText('Проверка TLS не пройдена.')).toBeTruthy();
    expect(screen.queryByText('private-test-detail')).toBeNull();
  });
});
