import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from './Icon';
import {
  formatShortcut,
  matchesShortcut,
  type KeyboardShortcut,
} from '@shared/models/keyboard-shortcuts';

const commandIcons: Record<string, IconName> = {
  mkdir: 'FolderPlus',
  createFile: 'FileText',
  copy: 'Copy',
  move: 'ArrowUpRight',
  download: 'Copy',
  edit: 'Pencil',
  rename: 'TextCursorInput',
  delete: 'Trash2',
  terminal: 'SquareTerminal',
  preview: 'FileText',
  externalDrag: 'FileOutput',
};

export interface FileCommand {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: KeyboardShortcut;
  readonly disabled?: boolean;
  readonly run: () => void;
}

export const fileCommandShortcut = (command: FileCommand): string | undefined =>
  command.shortcut ? formatShortcut(command.shortcut, /Mac/iu.test(navigator.platform)) : undefined;

export const CommandButtons = ({ commands }: { readonly commands: readonly FileCommand[] }) => (
  <div className="remote-controls command-bar">
    {commands
      .filter((command) => !['refresh', 'up'].includes(command.id))
      .map((command) => (
        <button
          aria-label={command.label}
          key={command.id}
          disabled={command.disabled}
          onClick={command.run}
          title={
            fileCommandShortcut(command)
              ? `${command.label} (${fileCommandShortcut(command)})`
              : command.label
          }
          className={`icon-button command-${command.id}`}
        >
          <Icon name={commandIcons[command.id] ?? 'Copy'} />
        </button>
      ))}
  </div>
);

export const CommanderSurface = ({
  commands,
  children,
  onDrop,
}: {
  readonly commands: readonly FileCommand[];
  readonly children: ReactNode;
  readonly onDrop?: ((event: DragEvent<HTMLDivElement>) => void) | undefined;
}) => {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const firstEnabled = commands.findIndex(({ disabled }) => !disabled);

  useEffect(() => {
    if (!menu) return;
    if (firstEnabled < 0) menuRef.current?.focus();
    const dismissOutside = ({ target }: PointerEvent) => {
      if (!(target instanceof Node) || !menuRef.current?.contains(target)) setMenu(null);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [menu, firstEnabled]);
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('input, select, textarea, dialog, [role="dialog"]'))
      return;
    const command = commands.find((item) => item.shortcut && matchesShortcut(event, item.shortcut));
    if (command) {
      event.preventDefault();
      event.stopPropagation();
      if (!command.disabled) command.run();
    }
    if (event.key === 'Escape') setMenu(null);
  };
  return (
    <div
      className="commander-surface"
      tabIndex={-1}
      onKeyDown={keyDown}
      onContextMenu={(event) => {
        const target = event.target as Element;
        if (target.closest('input, textarea, dialog, [role="dialog"]')) return;
        event.preventDefault();
        setMenu({
          x: Math.min(event.clientX, window.innerWidth - 300),
          y: Math.min(event.clientY, window.innerHeight - 330),
        });
      }}
      onDragOver={
        onDrop
          ? (event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }
          : undefined
      }
      onDrop={onDrop}
    >
      {children}
      {menu ? (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          tabIndex={-1}
          aria-label={t('commander.menu')}
          style={{ left: menu.x, top: menu.y }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null);
          }}
          onKeyDown={(event) => {
            if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const buttons = [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
            ];
            if (!buttons.length) return;
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            buttons[
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
            ]?.focus();
          }}
        >
          {commands.map((command, index) => (
            <button
              autoFocus={index === firstEnabled}
              role="menuitem"
              key={command.id}
              title={command.label}
              disabled={command.disabled}
              onClick={() => {
                setMenu(null);
                command.run();
              }}
            >
              <span className="context-menu__label">{command.label}</span>
              {command.shortcut ? <kbd>{fileCommandShortcut(command)}</kbd> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
};
