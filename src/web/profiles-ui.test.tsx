import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from '@shared/ipc/workspace';
import { i18n } from '@renderer/i18n';
import './messages';
import { BrowserLibrary, librarySnapshot } from './BrowserLibrary';
import { ConnectionDialog } from './ConnectionDialog';
import { connect, fingerprint } from './api';
import { knownHosts } from './knownHosts';
import { createWebProfile } from './profiles';
import type { Preferences } from './storage';
import type { Desktop } from './useDesktop';

vi.mock('./api', () => ({
  fingerprint: vi.fn(async () => 'SHA256:example'),
  connect: vi.fn(async () => ({ sessionId: 'test-session' })),
  disconnect: vi.fn(),
  errorMessage: (error: Error) => error.message,
}));

vi.mock('./knownHosts', () => ({
  knownHosts: { get: vi.fn(), trust: vi.fn() },
}));

const fill = (field: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>('input[name="' + field + '"]');
  if (!input) throw new Error('Missing field ' + field);
  fireEvent.change(input, { target: { value } });
  return input;
};

const button = (name: string) => screen.getByRole('button', { name: i18n.t(name) });
const ssh = { host: 'files.example.test', username: 'reader', port: 22 };
const s3 = { region: 'us-east-1', accessKeyId: 'reader', forcePathStyle: false };
const libraryProps = () => {
  const desktop: Desktop = {
    source: undefined,
    data: undefined,
    connected: false,
    isSnapshot: false,
    busy: false,
    error: '',
    refresh: vi.fn(),
    disconnect: vi.fn(),
  };
  const settings: Preferences = { language: 'en', appearance: defaultAppearance, profiles: [] };
  return {
    desktop,
    settings,
    snapshot: librarySnapshot(settings, [], 'Browser'),
    allProfiles: [],
    update: vi.fn(),
    onOpen: vi.fn(),
    onConnect: vi.fn(),
    onClose: vi.fn(),
    applyImport: vi.fn(() => 'Import complete'),
    onImportError: vi.fn(),
  };
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(knownHosts.get).mockReset().mockResolvedValue(undefined);
  vi.mocked(knownHosts.trust)
    .mockReset()
    .mockImplementation(async (_host, _port, key) => {
      vi.mocked(knownHosts.get).mockResolvedValue(key);
      return 'trusted';
    });
  await i18n.changeLanguage('en');
});

describe('Web profile library', () => {
  it('closes only the nested Desktop picker on Escape and keeps the library open after a snapshot', async () => {
    const props = libraryProps();
    vi.mocked(props.desktop.refresh).mockResolvedValue(true);
    render(<BrowserLibrary {...props} />);
    fireEvent.click(button('web.connectDesktop'));
    const nested = screen.getByRole('dialog', { name: 'Connect Desktop' });
    fireEvent(nested, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Connect Desktop' })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(button('web.connectDesktop'));
    const input = document.querySelector('input[accept=".sqlite,.sqlite3,.db"]');
    if (!input) throw new Error('Missing snapshot picker');
    const file = new File(['snapshot'], 'settings.sqlite');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Connect Desktop' })).toBeNull(),
    );
    expect(props.desktop.refresh).toHaveBeenCalledWith(true, file);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('distinguishes the selected session from the read-only Desktop source', () => {
    const props = libraryProps();
    const activeSession = {
      name: 'Reports',
      side: 'left' as const,
      busy: false,
      disconnect: vi.fn(),
    };
    const desktop = { ...props.desktop, connected: true, isSnapshot: true };
    const { rerender } = render(
      <BrowserLibrary
        {...props}
        activeSession={{ ...activeSession, busy: true }}
        desktop={desktop}
      />,
    );
    expect(button('connections.disconnect').hasAttribute('disabled')).toBe(true);
    rerender(<BrowserLibrary {...props} activeSession={activeSession} desktop={desktop} />);
    expect(button('web.refreshSnapshot')).toBeTruthy();
    fireEvent.click(button('connections.disconnect'));
    expect(activeSession.disconnect).toHaveBeenCalledOnce();
    expect(desktop.disconnect).not.toHaveBeenCalled();
    fireEvent.click(button('web.disconnectDesktop'));
    expect(desktop.disconnect).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('imports JSON inside the open library and keeps the paste form available', async () => {
    const props = libraryProps();
    render(<BrowserLibrary {...props} />);
    const input = document.querySelector('input[accept=".json,application/json"]');
    if (!input) throw new Error('Missing JSON picker');
    const file = { size: 27, text: async () => JSON.stringify({ version: 1, profiles: [] }) };
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText('Import complete')).toBeTruthy();
    expect(props.applyImport).toHaveBeenCalledWith(expect.objectContaining({ profiles: [] }));
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(button('webProfiles.paste'));
    expect(screen.getByLabelText(i18n.t('library.content'))).toBeTruthy();
    expect(document.querySelectorAll('input[accept=".json,application/json"]')).toHaveLength(1);
  });

  it.each([
    { kind: 'sftp', fields: ssh },
    { kind: 'scp', fields: ssh },
    { kind: 'ftp', fields: { ...ssh, port: 21 } },
    { kind: 'webdav', fields: { url: 'https://example.test/dav/', username: 'reader' } },
    { kind: 's3', fields: s3 },
  ])('saves $kind connection fields without asking for credentials', ({ kind, fields }) => {
    const props = libraryProps();
    const { settings, update } = props;
    render(<BrowserLibrary {...props} />);
    fireEvent.click(button('ui.newConnection'));
    fill('name', 'My files');
    const selector = screen.getByLabelText<HTMLSelectElement>(i18n.t('ui.profileType'));
    expect([...selector.options].map((option) => option.value)).toEqual([
      'sftp',
      'scp',
      'ftp',
      'webdav',
      's3',
    ]);
    fireEvent.change(selector, { target: { value: kind } });
    for (const [field, value] of Object.entries(fields)) {
      if (typeof value === 'string') fill(field, value);
    }
    expect(document.querySelector('input[type="password"]')).toBeNull();
    fireEvent.click(button('connections.save'));
    expect(update).toHaveBeenCalledWith({
      ...settings,
      profiles: [expect.objectContaining({ name: 'My files', kind, ...fields })],
    });
    expect(connect).not.toHaveBeenCalled();
    expect(fingerprint).not.toHaveBeenCalled();
  });
});

describe('Web session credentials', () => {
  it.each(['sftp', 'scp'])(
    'requires confirmation of the %s fingerprint and retries on the same profile',
    async (kind) => {
      const profile = createWebProfile({ ...ssh, kind, name: 'Reports' }, 'Work');
      if (!profile) throw new Error('Invalid SSH fixture');
      const transferSettings =
        kind === 'sftp' ? { sftpUploadConcurrency: 3, sftpDownloadConcurrency: 7 } : undefined;
      const onConnected = vi.fn();
      vi.mocked(connect).mockRejectedValueOnce(new Error('Login failed'));
      render(
        <ConnectionDialog
          profile={profile}
          transferSettings={transferSettings}
          outdated={false}
          onClose={vi.fn()}
          onConnected={onConnected}
        />,
      );
      expect(await screen.findByText('SHA256:example')).toBeTruthy();
      expect(fingerprint).toHaveBeenCalledWith(ssh.host, ssh.port, expect.any(AbortSignal), kind);
      expect(screen.queryByRole('checkbox')).toBeNull();
      const password = fill('password', 'first-attempt');
      expect(connect).not.toHaveBeenCalled();
      fireEvent.click(button('connections.trust'));
      expect(await screen.findByText('Login failed')).toBeTruthy();
      expect(password.value).toBe('');
      expect(knownHosts.trust).toHaveBeenCalledOnce();
      expect(knownHosts.trust).toHaveBeenCalledWith(ssh.host, ssh.port, 'SHA256:example');
      fill('password', 'second-attempt');
      fireEvent.click(button('connections.submitPassword'));
      await waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
      expect(connect).toHaveBeenLastCalledWith(
        profile,
        { password: 'second-attempt' },
        'SHA256:example',
        expect.any(AbortSignal),
        transferSettings,
      );
    },
  );

  it('blocks a changed trusted key before showing credentials', async () => {
    const profile = createWebProfile({ ...ssh, kind: 'sftp', name: 'Reports' }, '');
    if (!profile) throw new Error('Invalid SSH fixture');
    vi.mocked(knownHosts.get).mockResolvedValue('SHA256:old');
    render(
      <ConnectionDialog
        profile={profile}
        outdated={false}
        onClose={vi.fn()}
        onConnected={vi.fn()}
      />,
    );
    expect(await screen.findByText(i18n.t('web.hostKeyChanged'))).toBeTruthy();
    expect(screen.getByText('SHA256:old')).toBeTruthy();
    expect(screen.getByText('SHA256:example')).toBeTruthy();
    expect(document.querySelector('input[name=password]')).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('connections.submitPassword') })).toBeNull();
    expect(knownHosts.trust).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'ftp', fields: { ...ssh, port: 21 }, notice: 'ftp.insecureWarning' },
    {
      kind: 'webdav',
      fields: { url: 'https://example.test/dav/', username: 'reader' },
      notice: 'webProfiles.webdav',
    },
  ])(
    'shows the $kind login warning before submitting credentials',
    async ({ kind, fields, notice }) => {
      const profile = createWebProfile({ ...fields, kind, name: 'Reports' }, '');
      if (!profile) throw new Error('Invalid login fixture');
      const onConnected = vi.fn();
      render(
        <ConnectionDialog
          profile={profile}
          outdated={false}
          onClose={vi.fn()}
          onConnected={onConnected}
        />,
      );
      expect(await screen.findByText(i18n.t(notice))).toBeTruthy();
      expect(connect).not.toHaveBeenCalled();
      const password = fill('password', 'session-password');
      fireEvent.click(button('connections.submitPassword'));
      await waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
      expect(fingerprint).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledWith(
        profile,
        { password: 'session-password' },
        undefined,
        expect.any(AbortSignal),
        undefined,
      );
      expect(password.value).toBe('');
    },
  );

  it('uses S3 credentials only for the current session and clears the secret inputs', async () => {
    const profile = createWebProfile({ ...s3, kind: 's3', name: 'Objects' }, '');
    if (!profile) throw new Error('Invalid S3 fixture');
    const onConnected = vi.fn();
    render(
      <ConnectionDialog
        profile={profile}
        outdated={false}
        onClose={vi.fn()}
        onConnected={onConnected}
      />,
    );
    await screen.findByLabelText(i18n.t('s3.accessKeyId'));
    const identifier = fill('accessKeyId', 'updated-reader');
    const key = fill('secretAccessKey', 'session-secret');
    const token = fill('sessionToken', 'session-token');
    fireEvent.click(button('connections.submitPassword'));
    await waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
    expect(fingerprint).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith(
      profile,
      {
        accessKeyId: 'updated-reader',
        secretAccessKey: 'session-secret',
        sessionToken: 'session-token',
      },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    expect(key.value).toBe('');
    expect(token.value).toBe('');
    expect(identifier.value).toBe('updated-reader');
    expect(profile).toHaveProperty('accessKeyId', 'reader');
    expect(profile).not.toHaveProperty('secretAccessKey');
    expect(profile).not.toHaveProperty('sessionToken');
  });
});
