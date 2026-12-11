import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandButtons, CommanderSurface, type FileCommand } from './CommanderSurface';

describe('CommanderSurface', () => {
  it('closes on an outside pointer press when the first folder action is disabled', () => {
    render(
      <>
        <CommanderSurface
          commands={[
            { id: 'preview', label: 'Open file', disabled: true, run: vi.fn() },
            { id: 'rename', label: 'Rename folder', run: vi.fn() },
          ]}
        >
          <div>Folder</div>
        </CommanderSurface>
        <div>Empty space</div>
      </>,
    );
    fireEvent.contextMenu(screen.getByText('Folder'));
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Rename folder' }));
    fireEvent.pointerDown(screen.getByRole('menu'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(screen.getByText('Empty space'));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('CommandButtons', () => {
  it('uses distinct icons for editing and renaming files', () => {
    const commands: FileCommand[] = [
      { id: 'edit', label: 'Edit', run: vi.fn() },
      { id: 'rename', label: 'Rename', run: vi.fn() },
    ];

    render(<CommandButtons commands={commands} />);

    expect(
      screen.getByRole('button', { name: 'Edit' }).querySelector('svg')?.getAttribute('data-icon'),
    ).toBe('Pencil');
    expect(
      screen
        .getByRole('button', { name: 'Rename' })
        .querySelector('svg')
        ?.getAttribute('data-icon'),
    ).toBe('TextCursorInput');
  });
});
