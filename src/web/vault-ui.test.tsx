import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@renderer/i18n';
import { ConnectionDialog } from './ConnectionDialog';
import { vault } from './VaultSettings';
import { createWebProfile } from './profiles';
import { connect } from './api';
import { knownHosts } from './knownHosts';
import './messages';

vi.mock('./vaultStore', () => {
  let record: string | undefined;
  return {
    browserVaultStore: {
      read: async () => record,
      replace: async (previous: string | undefined, next: string | undefined) => {
        if (record !== previous) return false;
        record = next;
        return true;
      },
    },
  };
});
vi.mock('./api', () => ({
  fingerprint: vi.fn(async () => 'SHA256:fixture'),
  connect: vi.fn(),
  disconnect: vi.fn(),
  errorMessage: () => 'Connection failed',
}));
vi.mock('./knownHosts', () => ({
  knownHosts: { get: vi.fn(async () => 'SHA256:fixture'), trust: vi.fn() },
}));

const master = 'test passphrase for the browser';
const ssh = { host: 'files.example.test', port: 22, username: 'reader' };

beforeAll(async () => {
  // jsdom supplies getRandomValues but no SubtleCrypto. Use real Web Crypto for this fixture.
  const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
  vi.stubGlobal('crypto', webcrypto);
  await i18n.changeLanguage('en');
  await vault.refresh();
  await vault.create(master);
  vault.lock();
});
afterEach(() => {
  vault.lock();
  vi.clearAllMocks();
});
afterAll(() => vi.unstubAllGlobals());

describe('automatic master password prompt', () => {
  it.each([
    { kind: 'sftp', fields: ssh },
    { kind: 'scp', fields: ssh },
    { kind: 'ftp', fields: { ...ssh, port: 21 } },
    { kind: 'webdav', fields: { url: 'https://example.test/dav/', username: 'reader' } },
    { kind: 's3', fields: { region: 'eu-west-1', accessKeyId: 'reader', forcePathStyle: false } },
  ])(
    'resumes a $kind login without a stored secret and prompts only once',
    async ({ kind, fields }) => {
      const profile = createWebProfile({ kind, ...fields, name: 'Work' }, '');
      if (!profile) throw new Error('Invalid fixture');
      const dialog = (
        <ConnectionDialog
          profile={profile}
          vaultScope="browser"
          outdated={false}
          onClose={vi.fn()}
          onConnected={vi.fn()}
        />
      );
      const initial = render(dialog);
      const input = await screen.findByLabelText<HTMLInputElement>('Master password');
      await waitFor(() => expect(input.disabled).toBe(false));
      const credentialLabel = i18n.t(kind === 's3' ? 's3.secretAccessKey' : 'connections.password');
      expect(screen.queryByLabelText(credentialLabel)).toBeNull();
      fireEvent.change(input, { target: { value: master } });
      fireEvent.click(screen.getByRole('button', { name: 'Unlock passwords' }));
      const secret = await screen.findByLabelText<HTMLInputElement>(credentialLabel);
      expect(secret.value).toBe('');
      expect(screen.queryByLabelText('Master password')).toBeNull();
      initial.unmount();
      render(dialog);
      await screen.findByLabelText(credentialLabel);
      expect(screen.queryByLabelText('Master password')).toBeNull();
      expect(connect).not.toHaveBeenCalled();
      expect(knownHosts.trust).not.toHaveBeenCalled();
    },
  );

  it('blocks a changed SSH key before asking for either password', async () => {
    const profile = createWebProfile({ ...ssh, kind: 'sftp', name: 'Work' }, '');
    if (!profile) throw new Error('Invalid fixture');
    vi.mocked(knownHosts.get).mockResolvedValueOnce('SHA256:previous');
    render(
      <ConnectionDialog
        profile={profile}
        vaultScope="desktop"
        outdated={false}
        onClose={vi.fn()}
        onConnected={vi.fn()}
      />,
    );
    await screen.findByText(i18n.t('web.hostKeyChanged'));
    expect(document.querySelector('input[type=password]')).toBeNull();
    expect(connect).not.toHaveBeenCalled();
    expect(vault.snapshot().phase).toBe('locked');
  });
});
