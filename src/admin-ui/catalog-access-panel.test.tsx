import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { CatalogAssignment } from '../shared/admin-access';
import { adminPaths } from './api-contract';
import { CatalogAccessPanel, type CatalogSelection } from './catalog-access-panel';
import { RequestError, type AdminRequest } from './request';

const folderId = '00000000-0000-4000-8000-000000000001';
const connection: CatalogSelection = {
  kind: 'connection',
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Сервер',
  folderId,
  folderName: 'Проекты',
  canInherit: true,
};
const grant: CatalogAssignment = {
  id: '00000000-0000-4000-8000-000000000003',
  issuer: 'https://login.example.test/realms/example',
  externalId: 'operators',
  subjectType: 'group',
  folderId,
  connectionId: null,
  permissions: ['read'],
  validFrom: null,
  validUntil: null,
};

it('shows confirmed inherited grants without editing them on the connection', async () => {
  const request: AdminRequest = async (path, schema) => {
    if (path === adminPaths.assignments) return schema.parse({ items: [grant] });
    throw new RequestError(404);
  };
  const onSessionExpired = vi.fn();
  const onSelectFolder = vi.fn();
  const panel = (selection: CatalogSelection) => (
    <CatalogAccessPanel
      active
      version="session"
      selection={selection}
      request={request}
      onSessionExpired={onSessionExpired}
      onSelectFolder={onSelectFolder}
    />
  );
  const { rerender } = render(panel(connection));
  const access = within(await screen.findByRole('region', { name: 'Права выбранного субъекта' }));
  const read = access.getByRole<HTMLInputElement>('checkbox', { name: 'Чтение' });
  expect(read.checked).toBe(true);
  expect(read.disabled).toBe(true);
  expect(access.queryByRole('button', { name: 'Отозвать доступ' })).toBeNull();
  fireEvent.click(access.getByRole('button', { name: 'Проекты' }));
  expect(onSelectFolder).toHaveBeenCalledExactlyOnceWith(folderId);

  rerender(panel({ ...connection, canInherit: false }));
  expect(screen.queryByRole('checkbox', { name: 'Чтение' })).toBeNull();
  expect(screen.getByText('Назначений доступа пока нет.')).toBeTruthy();
  expect(onSessionExpired).not.toHaveBeenCalled();
});
