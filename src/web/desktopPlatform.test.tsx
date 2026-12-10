import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@renderer/i18n';
import { desktopPlatform } from './desktopPlatform';
import { DesktopButtons } from './ImportButtons';
import type { Desktop } from './useDesktop';
import './messages';

describe('Desktop client platform', () => {
  it.each([
    [{ platform: 'Linux x86_64', userAgentData: { platform: 'Windows' } }, 'windows'],
    [{ platform: 'Win32' }, 'windows'],
    [{ platform: 'MacIntel' }, 'macos'],
    [{ platform: 'Darwin' }, 'macos'],
    [{ platform: 'Linux x86_64' }, 'linux'],
    [{ platform: 'Linux armv8l', userAgent: 'Android 14' }, ''],
    [{ platform: 'Linux x86_64', userAgentData: { platform: 'Chrome OS' } }, ''],
    [{ platform: 'MacIntel', maxTouchPoints: 5 }, ''],
    [{ platform: 'Unknown' }, ''],
    [{}, ''],
  ] as const)('selects guidance for %j', (client, expected) => {
    expect(desktopPlatform(client)).toBe(expected);
  });
});

describe('Desktop import picker', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => vi.unstubAllGlobals());

  const open = () => {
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
    render(<DesktopButtons desktop={desktop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect Desktop' }));
    return desktop;
  };

  it('copies a Finder folder and Windows file path, and handles a rejected clipboard write', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText } });
    const desktop = open();
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Operating system' });
    expect(select.value).toBe('macos');
    expect(screen.getByText(/Cmd\+Shift\+G/u)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy folder path' }));
    await screen.findByRole('button', { name: 'Path copied' });
    expect(writeText).toHaveBeenCalledWith('~/Library/Application Support/OpenSCP');
    fireEvent.change(select, { target: { value: 'windows' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    await screen.findByRole('button', { name: 'Path copied' });
    expect(writeText).toHaveBeenCalledWith('%APPDATA%\\OpenSCP\\settings.sqlite');
    fireEvent.change(select, { target: { value: 'linux' } });
    writeText.mockRejectedValueOnce(new Error('Denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    await screen.findByRole('button', { name: 'Select and copy the path manually' });
    expect(writeText).toHaveBeenCalledWith('~/.config/OpenSCP/settings.sqlite');
    expect(screen.getByText(/XDG_CONFIG_HOME/u)).toBeTruthy();
    expect(desktop.refresh).not.toHaveBeenCalled();
  });

  it('offers a snapshot and JSON instructions when the operating system is unknown', () => {
    vi.stubGlobal('navigator', { platform: '' });
    const desktop = open();
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('');
    expect(screen.queryByRole('code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open SQLite snapshot' })).toBeTruthy();
    expect(screen.getByText(/Import from JSON/u)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'linux' } });
    expect(screen.getByText('~/.config/OpenSCP/settings.sqlite')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull();
    expect(desktop.refresh).not.toHaveBeenCalled();
  });
});
