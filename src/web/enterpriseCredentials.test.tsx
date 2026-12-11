import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@renderer/i18n';
import type { EnterpriseCredentialPrompt } from '@shared/enterprise-catalog';
import { EnterpriseCredentialDialog } from './EnterpriseCredentialDialog';
import type { RemoteSession } from './api';
import { connectEnterprise, EnterpriseConnectionError } from './enterprise';
import { corporateVaultItem } from './vault';
import { vault } from './VaultSettings';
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
vi.mock('./enterprise', async (original) => ({
  ...(await original<typeof import('./enterprise')>()),
  connectEnterprise: vi.fn(),
}));

const id = '00000000-0000-4000-8000-000000000033';
const name = 'Office';
const master = 'fixture master passphrase';
const passwordOnly = { mode: 'password', scope: 'a'.repeat(43) } as const;
const both = { mode: 'username-password', scope: 'b'.repeat(43) } as const;
const session: RemoteSession = {
  sessionId: 'session',
  endpoint: 'enterprise:' + id,
  kind: 'sftp',
  path: '/',
  capabilities: {} as RemoteSession['capabilities'],
};
const fixture = (initial: EnterpriseCredentialPrompt) => {
  const onClose = vi.fn();
  const onDenied = vi.fn();
  const onConnected = vi.fn();
  return {
    ...render(
      <EnterpriseCredentialDialog
        connectionId={id}
        name={name}
        initial={initial}
        onClose={onClose}
        onDenied={onDenied}
        onConnected={onConnected}
      />,
    ),
    onClose,
    onDenied,
    onConnected,
  };
};
const connect = () => fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
const enter = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
const openVault = async (label: 'Create master password' | 'Unlock passwords') => {
  fireEvent.click(await screen.findByRole('button', { name: label }));
  const dialog = within(screen.getByRole('dialog', { name: label }));
  fireEvent.change(dialog.getByLabelText('Master password', { exact: true }), {
    target: { value: master },
  });
  if (label === 'Create master password') {
    fireEvent.change(dialog.getByLabelText('Repeat master password'), {
      target: { value: master },
    });
  }
  fireEvent.click(dialog.getByRole('button', { name: label }));
};

beforeAll(async () => {
  const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
  vi.stubGlobal('crypto', webcrypto);
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vault.lock();
  vi.mocked(connectEnterprise).mockReset();
});
afterAll(() => vi.unstubAllGlobals());

describe('corporate credential dialog', () => {
  it('shows only password for a fixed login and retries an authentication rejection', async () => {
    vi.mocked(connectEnterprise)
      .mockRejectedValueOnce(new EnterpriseConnectionError(422, undefined, 'authentication_failed'))
      .mockResolvedValueOnce(session);
    const { onConnected } = fixture(passwordOnly);
    expect(screen.queryByLabelText('Username')).toBeNull();
    expect(screen.queryByLabelText(/host|port|fingerprint/iu)).toBeNull();
    enter('Password', 'bad-fixture');
    connect();
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('server rejected'),
    );
    expect(screen.getByLabelText<HTMLInputElement>('Password', { exact: true }).value).toBe('');
    expect(connectEnterprise).toHaveBeenNthCalledWith(1, id, expect.any(AbortSignal), {
      scope: passwordOnly.scope,
      password: 'bad-fixture',
    });
    enter('Password', 'good-fixture');
    connect();
    await waitFor(() => expect(onConnected).toHaveBeenCalledExactlyOnceWith(session, false));
  });

  it('offers master password setup, saves only after success and reuses after unlocking', async () => {
    await vault.reset();
    vi.mocked(connectEnterprise)
      .mockRejectedValueOnce(new EnterpriseConnectionError(422, undefined, 'authentication_failed'))
      .mockResolvedValue(session);
    const first = fixture(both);
    await openVault('Create master password');
    const save = await screen.findByRole('checkbox', { name: 'Save password in this browser' });
    const saveItem = corporateVaultItem(id, both, name);
    enter('Username', 'operator');
    enter('Password', 'invalid');
    fireEvent.click(save);
    connect();
    await screen.findByText(/server rejected/iu);
    await expect(vault.corporateCredentials(saveItem.id)).rejects.toThrow('vault.changed');

    enter('Username', 'operator');
    enter('Password', 'valid');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Save password in this browser' }));
    connect();
    await waitFor(() => expect(first.onConnected).toHaveBeenCalledExactlyOnceWith(session, false));
    await expect(vault.corporateCredentials(saveItem.id)).resolves.toEqual({
      username: 'operator',
      password: 'valid',
    });
    first.unmount();
    vault.lock();

    const second = fixture(both);
    await openVault('Unlock passwords');
    await screen.findByText('Use the credentials saved for this profile?');
    expect(screen.queryByLabelText('Password', { exact: true })).toBeNull();
    connect();
    await waitFor(() => expect(second.onConnected).toHaveBeenCalledExactlyOnceWith(session, false));
    expect(connectEnterprise).toHaveBeenLastCalledWith(id, expect.any(AbortSignal), {
      scope: both.scope,
      username: 'operator',
      password: 'valid',
    });
  });

  it('waits for new entry after a scope change and falls back to ID-only if now managed', async () => {
    vi.mocked(connectEnterprise)
      .mockRejectedValueOnce(new EnterpriseConnectionError(409, both))
      .mockRejectedValueOnce(
        new EnterpriseConnectionError(409, undefined, 'credentials_not_expected'),
      )
      .mockResolvedValueOnce(session);
    const { onConnected } = fixture(passwordOnly);
    enter('Password', 'old');
    connect();
    expect(await screen.findByText(/settings changed/iu)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Password', { exact: true }).value).toBe('');
    expect(screen.getByLabelText<HTMLInputElement>('Username', { exact: true }).value).toBe('');
    expect(connectEnterprise).toHaveBeenCalledTimes(1);

    enter('Username', 'operator');
    enter('Password', 'new');
    connect();
    await waitFor(() => expect(onConnected).toHaveBeenCalledExactlyOnceWith(session, false));
    expect(connectEnterprise).toHaveBeenNthCalledWith(2, id, expect.any(AbortSignal), {
      scope: both.scope,
      username: 'operator',
      password: 'new',
    });
    expect(connectEnterprise).toHaveBeenNthCalledWith(3, id, expect.any(AbortSignal));
  });
});
