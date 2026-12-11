import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@renderer/i18n';
import { knownHosts } from './knownHosts';
import { TrustedHostsSettings } from './TrustedHostsSettings';

const first = { host: 'files.test', port: 22, fingerprint: 'SHA256:' + 'A'.repeat(43) };
const second = { ...first, port: 2222, fingerprint: 'SHA256:' + 'B'.repeat(43) };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('trusted SSH server settings', () => {
  it('requires confirmation and revokes only the displayed fingerprint and port', async () => {
    await i18n.changeLanguage('en');
    vi.spyOn(knownHosts, 'list').mockResolvedValueOnce([first, second]).mockResolvedValue([first]);
    const forget = vi.spyOn(knownHosts, 'forget').mockResolvedValue(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    render(<TrustedHostsSettings />);
    const row = await screen.findByRole('group', { name: 'files.test:2222' });
    const revoke = within(row).getByRole('button', { name: 'Revoke trust' });
    fireEvent.click(revoke);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(second.fingerprint));
    expect(forget).not.toHaveBeenCalled();
    fireEvent.click(revoke);
    expect(forget).toHaveBeenCalledWith(second.host, second.port, second.fingerprint);
    await screen.findByRole('button', { name: 'Revoke trust' });
    expect(screen.queryByText(second.fingerprint)).toBeNull();
    expect(screen.getByText(first.fingerprint)).toBeTruthy();
  });

  it('reports an intervening key change and shows the new key without deleting it', async () => {
    await i18n.changeLanguage('ru');
    vi.spyOn(knownHosts, 'list')
      .mockResolvedValueOnce([first])
      .mockResolvedValue([{ ...first, fingerprint: second.fingerprint }]);
    const forget = vi.spyOn(knownHosts, 'forget').mockResolvedValue(false);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<TrustedHostsSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Отозвать доверие' }));
    await screen.findByText(second.fingerprint);
    expect(screen.getByRole('alert').textContent).toBe(i18n.t('trustedHosts.changed'));
    expect(forget).toHaveBeenCalledOnce();
  });

  it('offers retry for unavailable storage instead of reporting an empty list', async () => {
    await i18n.changeLanguage('en');
    vi.spyOn(knownHosts, 'list').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    render(<TrustedHostsSettings />);
    await screen.findByRole('alert');
    expect(screen.queryByText(i18n.t('trustedHosts.empty'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('toolbar.refresh') }));
    await screen.findByText(i18n.t('trustedHosts.empty'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
