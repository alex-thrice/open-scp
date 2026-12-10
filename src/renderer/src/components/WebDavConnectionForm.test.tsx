import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceResult } from '@shared/ipc/workspace';
import type { WorkspaceRunner } from './useWorkspaceService';
import { WebDavConnectionForm } from './WebDavConnectionForm';

const profileId = 'c0d0e24c-40ea-474a-a4e8-a3a1a4703eb8';
const serverUrl = 'https://cloud.example.org/office';
const url = serverUrl + '/remote.php/dav/files/u1042/';
const username = 'employee@example.org';
const credentialId = '32e426db-e82b-4c75-81c6-b05bfd37d8be';
const result: WorkspaceResult = {
  snapshot: { profiles: [], sessions: [], transfers: [], language: null },
  privateKeyPath: null,
  listing: null,
};
const browser = () => {
  fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'browser' } });
  fireEvent.change(screen.getByLabelText('Nextcloud URL'), { target: { value: serverUrl } });
  fireEvent.click(screen.getByRole('button', { name: 'Open browser' }));
};
const renderForm = (runLogin: WorkspaceRunner) => {
  const run = vi.fn<WorkspaceRunner>().mockResolvedValue({ ...result, savedProfileId: profileId });
  render(
    <WebDavConnectionForm
      profile={undefined}
      profileId={profileId}
      run={run}
      runLogin={runLogin}
      errorKey={null}
      initialName="Company storage"
      onClose={vi.fn()}
    />,
  );
  return run;
};
describe('WebDAV connection editor', () => {
  it.each([url, serverUrl])('saves %s and credentials in password mode', async (address) => {
    const authorize = vi.fn<WorkspaceRunner>();
    const run = renderForm(authorize);
    fireEvent.change(screen.getByLabelText('WebDAV URL'), { target: { value: address } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: username } });
    const password = screen.getByLabelText<HTMLInputElement>('Password');
    fireEvent.change(password, { target: { value: 'test-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        action: 'save-webdav-profile',
        password: 'test-password',
        profile: {
          id: profileId,
          name: 'Company storage',
          authMode: 'password',
          url: address,
          username,
          initialDirectory: '/',
          timeout: 20000,
        },
      }),
    );
    expect(password.value).toBe('');
    expect(authorize).not.toHaveBeenCalled();
  });

  it('uses the DAV URL and temporary credential returned by browser sign-in once', async () => {
    const authorize = vi
      .fn<WorkspaceRunner>()
      .mockResolvedValue({ ...result, webdavLogin: { url, username, credentialId } });
    const run = renderForm(authorize);
    browser();
    expect(await screen.findByText('Account: ' + username)).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(authorize).toHaveBeenCalledWith({
      action: 'webdav-login',
      profileId,
      requestId: expect.any(String),
      serverUrl,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    const profile = {
      id: profileId,
      name: 'Company storage',
      authMode: 'browser',
      serverUrl,
      url,
      username,
      initialDirectory: '/',
      timeout: 20000,
    };
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        action: 'save-webdav-profile',
        profile,
        webdavCredentialId: credentialId,
      }),
    );
    await waitFor(() => expect(run).toHaveBeenCalledWith({ action: 'test-profile', profileId }));
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({ action: 'save-webdav-profile', profile }),
    );
  });

  it('cancels the pending login when switching modes and ignores its late response', async () => {
    let finishLogin!: (value: WorkspaceResult) => void;
    const pending = new Promise<WorkspaceResult>((resolve) => {
      finishLogin = resolve;
    });
    const authorize = vi.fn<WorkspaceRunner>(async (request) =>
      request.action === 'webdav-login' ? pending : result,
    );
    renderForm(authorize);
    browser();
    const request = authorize.mock.calls[0]?.[0];
    if (request?.action !== 'webdav-login') throw new Error('Expected browser sign-in');
    fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'password' } });
    expect(authorize).toHaveBeenCalledWith({
      action: 'webdav-login-cancel',
      requestId: request.requestId,
    });
    await act(async () => finishLogin({ ...result, webdavLogin: { url, username, credentialId } }));
    fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'browser' } });
    expect(screen.queryByText('Account: ' + username)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save profile' }).disabled).toBe(
      true,
    );
  });
});
