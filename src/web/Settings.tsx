import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AppearanceFields,
  SettingsDialogLayout,
  SettingsNavigation,
  SettingsSection,
} from '@renderer/components/SettingsDialogLayout';
import { ShortcutSettings, shortcutLabels } from '@renderer/components/ShortcutSettings';
import { TransferSettingsFields } from '@renderer/components/TransferSettingsFields';
import { VaultSettings } from './VaultSettings';
import { TrustedHostsSettings } from './TrustedHostsSettings';
import { defaultTransferSettings, transferSettingsSchema } from '@shared/models/transfer-settings';
import { webDefaultShortcuts, type ConflictPolicy, type Preferences } from './storage';
import type { Desktop } from './useDesktop';

type SettingsPage =
  'appearance' | 'workspace' | 'shortcuts' | 'transfers' | 'vault' | 'trustedHosts';

const webShortcuts = shortcutLabels.flatMap(([action, label]) => {
  if (action === 'edit') return [];
  return [[action, action === 'closeWorkspace' ? 'web.closeTab' : label] as const];
});
const conflictPolicies = ['ask', 'skip', 'rename', 'overwrite'] as const;

export const Settings = ({
  desktop,
  settings,
  update,
  close,
}: {
  desktop: Desktop;
  settings: Preferences;
  update: (preference: Preferences) => void;
  close: () => void;
}) => {
  const { t } = useTranslation();
  const [page, setPage] = useState<SettingsPage>('appearance');
  const [draft, setDraft] = useState({
    ...settings,
    useDesktopAppearance: settings.useDesktopAppearance !== false,
    useDesktopLanguage: settings.useDesktopLanguage ?? settings.useDesktopAppearance !== false,
  });
  const patch = (change: Partial<Preferences>) =>
    setDraft((current) => ({ ...current, ...change }));
  const linkedAppearance = draft.useDesktopAppearance ? desktop.data?.appearance : undefined;
  const linkedLanguage = draft.useDesktopLanguage ? desktop.data?.language : undefined;
  const transfers = draft.transferSettings ?? defaultTransferSettings;
  const validTransfers = transferSettingsSchema.safeParse(transfers).success;
  const title =
    page === 'workspace'
      ? 'web.workspaceSettings'
      : page === 'vault'
        ? 'vault.title'
        : page === 'trustedHosts'
          ? 'trustedHosts.title'
          : 'ui.' + page;
  return (
    <SettingsDialogLayout
      canConfirm={validTransfers}
      onClose={(result) => {
        if (result === 'ok') {
          if (!validTransfers) return;
          update(draft);
        }
        close();
      }}
    >
      <div className="settings-layout">
        <SettingsNavigation
          page={page}
          select={setPage}
          sections={[
            { id: 'appearance', label: 'ui.appearance', icon: 'SlidersHorizontal' },
            { id: 'workspace', label: 'web.workspaceSettings', icon: 'Folder' },
            { id: 'shortcuts', label: 'ui.shortcuts', icon: 'Keyboard' },
            { id: 'transfers', label: 'ui.transfers', icon: 'Settings' },
            { id: 'vault', label: 'vault.title', icon: 'ShieldCheck' },
            { id: 'trustedHosts', label: 'trustedHosts.title', icon: 'ShieldCheck' },
          ]}
        />
        <SettingsSection title={t(title)}>
          {page === 'appearance' && (
            <>
              {desktop.connected && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.useDesktopAppearance}
                    onChange={(event) =>
                      patch({ useDesktopAppearance: event.currentTarget.checked })
                    }
                  />
                  <span>{t('web.useDesktopAppearance')}</span>
                </label>
              )}
              <AppearanceFields
                draft={linkedAppearance ?? draft.appearance}
                update={(changes) => patch({ appearance: { ...draft.appearance, ...changes } })}
                language={linkedLanguage ?? draft.language}
                setLanguage={(language) => patch({ language })}
                disabled={!!linkedAppearance}
                languageDisabled={!!linkedLanguage}
              >
                {desktop.data?.language && (
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={draft.useDesktopLanguage}
                      onChange={(event) =>
                        patch({ useDesktopLanguage: event.currentTarget.checked })
                      }
                    />
                    <span>{t('web.useDesktopLanguage')}</span>
                  </label>
                )}
              </AppearanceFields>
            </>
          )}
          {page === 'workspace' && (
            <>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={draft.rememberPaths !== false}
                  onChange={(event) => patch({ rememberPaths: event.currentTarget.checked })}
                />
                <span>
                  {t('web.rememberWorkspace')}
                  <small>{t('web.rememberPathsHint')}</small>
                </span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={draft.confirmTabClose === true}
                  onChange={(event) => patch({ confirmTabClose: event.currentTarget.checked })}
                />
                <span>
                  {t('tabs.confirmSetting')}
                  <small>{t('tabs.confirmSettingHint')}</small>
                </span>
              </label>
            </>
          )}
          {page === 'shortcuts' && (
            <>
              <p className="muted">{t('web.shortcutsHint')}</p>
              <ShortcutSettings
                labels={webShortcuts}
                value={draft.keyboardShortcuts ?? webDefaultShortcuts}
                update={(keyboardShortcuts) => patch({ keyboardShortcuts })}
                reset={webDefaultShortcuts}
              />
            </>
          )}
          {page === 'transfers' && (
            <>
              <label>
                {t('web.conflictPolicy')}
                <select
                  value={draft.conflictPolicy ?? 'ask'}
                  onChange={(event) =>
                    patch({ conflictPolicy: event.currentTarget.value as ConflictPolicy })
                  }
                >
                  {conflictPolicies.map((policy) => (
                    <option key={policy} value={policy}>
                      {t(policy === 'ask' ? 'web.conflictAsk' : 'transfers.policies.' + policy)}
                    </option>
                  ))}
                </select>
              </label>
              <TransferSettingsFields
                value={transfers}
                update={(transferSettings) => patch({ transferSettings })}
                hint="web.transferReconnect"
              />
              {!validTransfers && (
                <p role="alert" className="inline-error">
                  {t('web.transferRange')}
                </p>
              )}
              <button
                type="button"
                onClick={() =>
                  patch({ transferSettings: defaultTransferSettings, conflictPolicy: 'ask' })
                }
              >
                {t('ui.transferSettingsReset')}
              </button>
            </>
          )}
          {page === 'vault' && <VaultSettings />}
          {page === 'trustedHosts' && <TrustedHostsSettings />}
        </SettingsSection>
      </div>
    </SettingsDialogLayout>
  );
};
