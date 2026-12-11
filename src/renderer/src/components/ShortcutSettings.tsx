import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatShortcut,
  keyboardShortcutSchema,
  sameShortcut,
  shortcutFromKeyboardEvent,
  type KeyboardShortcuts,
  type ShortcutAction,
} from '@shared/models/keyboard-shortcuts';

export const shortcutLabels: readonly (readonly [ShortcutAction, string])[] = [
  ['newWorkspace', 'tabs.add'],
  ['closeWorkspace', 'ui.closeConnection'],
  ['switchPanel', 'commander.switchPanel'],
  ['createDirectory', 'operations.mkdir'],
  ['copy', 'operations.copy'],
  ['refresh', 'commander.refresh'],
  ['rename', 'operations.rename'],
  ['delete', 'operations.delete'],
  ['edit', 'operations.edit'],
  ['parentDirectory', 'commander.up'],
];

export const ShortcutSettings = ({
  labels,
  value,
  update,
  reset,
  disabled = false,
}: {
  readonly labels: typeof shortcutLabels;
  readonly value: KeyboardShortcuts;
  readonly update: (value: KeyboardShortcuts) => void;
  readonly reset: KeyboardShortcuts;
  readonly disabled?: boolean;
}) => {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<ShortcutAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isMac = /Mac/iu.test(navigator.platform);

  return (
    <>
      <p className="muted">{t('shortcuts.hint')}</p>
      <dl className="shortcut-list">
        {labels.map(([action, label]) => (
          <div key={action}>
            <dt>{t(label)}</dt>
            <dd>
              <button
                className="shortcut-capture"
                disabled={disabled}
                type="button"
                onClick={() => {
                  setError(null);
                  setEditing(action);
                }}
                onKeyDown={(event) => {
                  if (editing !== action) return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === 'Escape') {
                    setEditing(null);
                    setError(null);
                    return;
                  }
                  const parsed = keyboardShortcutSchema.safeParse(shortcutFromKeyboardEvent(event));
                  if (!parsed.success) {
                    setError('shortcuts.invalid');
                    return;
                  }
                  if (
                    labels.some(
                      ([candidate]) =>
                        candidate !== action && sameShortcut(value[candidate], parsed.data),
                    )
                  ) {
                    setError('shortcuts.duplicate');
                    return;
                  }
                  setEditing(null);
                  setError(null);
                  update({ ...value, [action]: parsed.data });
                }}
              >
                <kbd>
                  {editing === action ? t('shortcuts.press') : formatShortcut(value[action], isMac)}
                </kbd>
              </button>
            </dd>
          </div>
        ))}
      </dl>
      <button
        disabled={disabled}
        type="button"
        onClick={() => {
          setEditing(null);
          setError(null);
          update(reset);
        }}
      >
        {t('shortcuts.reset')}
      </button>
      {error && (
        <p role="alert" className="inline-error">
          {t(error)}
        </p>
      )}
    </>
  );
};
