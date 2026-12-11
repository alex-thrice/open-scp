import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from '@shared/ipc/workspace';
import { i18n } from '@renderer/i18n';
import './messages';
import { Settings } from './Settings';
import type { Desktop } from './useDesktop';
import type { Preferences } from './storage';

const settings: Preferences = {
  language: 'en',
  appearance: defaultAppearance,
  profiles: [
    {
      id: 'browser-profile',
      kind: 'sftp',
      name: 'Reports',
      host: 'files.example.test',
      port: 22,
      username: 'reader',
      group: 'Work',
      initialDirectory: '/',
      timeout: 20000,
      keepalive: 10000,
    },
  ],
};

const desktopSnapshot = (): Desktop => ({
  connected: true,
  isSnapshot: true,
  data: {
    language: 'ru',
    appearance: { theme: 'dark', density: 'compact', showHidden: false },
    profiles: [],
    skipped: 0,
    passwordRequired: 0,
  },
  source: undefined,
  busy: false,
  error: '',
  refresh: vi.fn(),
  disconnect: vi.fn(),
});

describe('browser settings', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('keeps Desktop values read-only and saves local preferences only on confirmation', () => {
    const update = vi.fn();
    const close = vi.fn();
    render(
      <Settings desktop={desktopSnapshot()} settings={settings} update={update} close={close} />,
    );
    const dark = screen.getByRole<HTMLButtonElement>('button', { name: 'Dark' });
    const language = screen.getByLabelText<HTMLSelectElement>('Language');
    const density = screen.getByLabelText<HTMLSelectElement>('List density');
    const hidden = screen.getByRole<HTMLInputElement>('checkbox', { name: /Hidden files/ });
    expect(dark.disabled).toBe(true);
    expect(dark.getAttribute('aria-pressed')).toBe('true');
    expect(language.disabled).toBe(true);
    expect(language.value).toBe('ru');
    expect(density.disabled).toBe(true);
    expect(hidden.disabled).toBe(true);
    expect(screen.getByRole('navigation', { name: 'Settings' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Use Desktop language'));
    expect(language.value).toBe('en');
    expect(language.disabled).toBe(false);
    expect(dark.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Use Desktop appearance'));
    expect(dark.disabled).toBe(false);
    expect(hidden.checked).toBe(true);
    fireEvent.click(dark);
    fireEvent.change(language, { target: { value: 'ru' } });
    fireEvent.change(density, { target: { value: 'compact' } });
    fireEvent.click(hidden);
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(update).toHaveBeenCalledWith({
      ...settings,
      useDesktopAppearance: false,
      useDesktopLanguage: false,
      language: 'ru',
      appearance: { theme: 'dark', density: 'compact', showHidden: false },
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps source management in Connections and discards pending edits on Escape', () => {
    const desktop = desktopSnapshot();
    const update = vi.fn();
    const close = vi.fn();
    const { rerender } = render(
      <Settings desktop={desktop} settings={settings} update={update} close={close} />,
    );
    expect(screen.queryByRole('button', { name: 'Disconnect Desktop' })).toBeNull();
    expect(close).not.toHaveBeenCalled();
    rerender(
      <Settings
        desktop={{ ...desktop, connected: false, isSnapshot: false, data: undefined }}
        settings={settings}
        update={update}
        close={close}
      />,
    );
    expect(screen.queryByText('Disconnect Desktop')).toBeNull();
    expect(screen.getByLabelText<HTMLSelectElement>('Language').value).toBe('en');
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(update).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('saves workspace, shortcuts and transfer options and rejects invalid SFTP limits', () => {
    const update = vi.fn();
    render(
      <Settings desktop={desktopSnapshot()} settings={settings} update={update} close={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Remember tabs and paths/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Confirm/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const copy = screen.getByRole('button', { name: 'F5' });
    fireEvent.click(copy);
    fireEvent.keyDown(copy, { key: 'F6' });
    expect(screen.getByRole('alert').textContent).toContain('already assigned');
    fireEvent.keyDown(copy, { key: 'F9' });
    fireEvent.click(screen.getByRole('button', { name: 'Transfers' }));
    const upload = screen.getByRole('spinbutton', { name: /Upload: concurrent blocks/ });
    fireEvent.change(upload, { target: { value: '129' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Done' }).disabled).toBe(true);
    fireEvent.change(upload, { target: { value: '7' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'When an item already exists' }), {
      target: { value: 'rename' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        rememberPaths: false,
        confirmTabClose: true,
        transferSettings: { sftpUploadConcurrency: 7, sftpDownloadConcurrency: 32 },
        conflictPolicy: 'rename',
        keyboardShortcuts: expect.objectContaining({
          copy: expect.objectContaining({ key: 'F9' }),
        }),
      }),
    );
  });
});
