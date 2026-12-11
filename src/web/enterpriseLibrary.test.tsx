import { fireEvent, render, screen, within } from '@testing-library/react';
import { i18n } from '@renderer/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnterpriseCatalog } from '@shared/enterprise-catalog';
import { BrowserLibrary, librarySnapshot } from './BrowserLibrary';
import type { CatalogStatus } from './enterprise';
import type { WebProfile } from './profiles';
import { defaults } from './storage';
import './messages';

const folder = { id: '00000000-0000-4000-8000-000000000001', parentId: null, name: 'Reports' };
const root = {
  id: '00000000-0000-4000-8000-000000000002',
  folderId: null,
  name: 'Office',
  kind: 'sftp',
} as const;
const child = {
  ...root,
  id: '00000000-0000-4000-8000-000000000003',
  folderId: folder.id,
  name: 'Finance',
};
const catalog: EnterpriseCatalog = { revision: 1, folders: [folder], connections: [root, child] };
const local: WebProfile = {
  id: root.id,
  group: '',
  kind: 'sftp',
  name: 'My server',
  host: 'personal.example.test',
  port: 22,
  username: 'operator',
  initialDirectory: '/',
  timeout: 20_000,
  keepalive: 10_000,
};
const fromDesktop = { ...local, id: 'desktop-1', name: 'Desktop server' };

const fixture = (status?: CatalogStatus) => {
  const update = vi.fn();
  const onOpen = vi.fn();
  const onConnect = vi.fn();
  const onRefresh = vi.fn();
  const settings = { ...defaults, profiles: [local] };
  return {
    ...render(
      <BrowserLibrary
        snapshot={librarySnapshot(settings, [fromDesktop], status ? '' : 'In this browser')}
        settings={settings}
        update={update}
        onClose={vi.fn()}
        onOpen={onOpen}
        onConnect={vi.fn()}
        allProfiles={[local, fromDesktop]}
        desktop={{
          source: undefined,
          data: {
            profiles: [fromDesktop],
            skipped: 0,
            passwordRequired: 0,
            language: undefined,
            appearance: undefined,
          },
          busy: false,
          error: '',
          refresh: vi.fn(),
          disconnect: vi.fn(),
          isSnapshot: true,
          connected: true,
        }}
        applyImport={vi.fn()}
        onImportError={vi.fn()}
        {...(status && {
          enterprise: { status, connecting: false, problem: '', onConnect, onRefresh },
        })}
      />,
    ),
    update,
    onOpen,
    onConnect,
    onRefresh,
  };
};

describe('enterprise Web library', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('keeps corporate rows read-only and uses separate connect actions even for the same ID', () => {
    const { onConnect, onOpen, update } = fixture({ kind: 'ready', catalog });
    const corporate = within(screen.getByRole('region', { name: 'Corporate connections' }));
    const personal = within(screen.getByRole('region', { name: 'Local connections' }));
    expect(corporate.getByText(root.name).closest('details')).toBeNull();
    expect(corporate.getByText(child.name).closest('details')?.textContent).toContain(folder.name);
    expect(
      personal
        .getByRole('button', { name: 'My server' })
        .closest('details')
        ?.querySelector('summary')?.textContent,
    ).not.toContain('In this browser');
    expect(personal.getByText('Desktop server')).toBeTruthy();
    expect(
      corporate.queryByRole('button', { name: /edit|copy|delete|export|import/iu }),
    ).toBeNull();
    expect(personal.queryByRole('button', { name: /Edit: Desktop server/u })).toBeNull();
    expect(
      personal.getByRole('button', { name: 'Duplicate profile: Desktop server' }),
    ).toBeTruthy();

    fireEvent.contextMenu(corporate.getByText(root.name));
    fireEvent.click(corporate.getByRole('button', { name: 'Connect Office' }));
    expect(onConnect).toHaveBeenCalledExactlyOnceWith(root.id, root.name);
    expect(onOpen).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(personal.getByRole('button', { name: 'Connect: My server' }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(local.id);
  });

  it('keeps local editing available when the corporate catalog fails and retries on request', () => {
    const { onRefresh } = fixture({ kind: 'unavailable' });
    const corporate = within(screen.getByRole('region', { name: 'Corporate connections' }));
    const personal = within(screen.getByRole('region', { name: 'Local connections' }));
    expect(corporate.getByRole('alert').textContent).toContain('catalog is unavailable');
    fireEvent.click(corporate.getByRole('button', { name: 'Refresh catalog' }));
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(personal.getByRole('button', { name: 'Import from JSON' })).toBeTruthy();
    expect(personal.getByRole('button', { name: 'Update snapshot' })).toBeTruthy();
    fireEvent.click(personal.getByRole('button', { name: 'Edit: My server' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByDisplayValue('personal.example.test')).toBeTruthy();
  });

  it('keeps the original standalone library when enterprise is disabled', () => {
    fixture();
    expect(screen.queryByRole('region', { name: 'Corporate connections' })).toBeNull();
    expect(screen.getByText('In this browser', { selector: 'summary span' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect: My server' })).toBeTruthy();
  });
});
