import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Appearance } from '@shared/ipc/workspace';
import { Dialog, type ModalResult } from './Dialog';
import { Icon, type IconName } from './Icon';

export const SettingsDialogLayout = ({
  busy = false,
  canConfirm = true,
  onClose,
  children,
}: {
  readonly busy?: boolean;
  readonly canConfirm?: boolean;
  readonly onClose: (result: ModalResult) => void;
  readonly children: ReactNode;
}) => {
  const { t } = useTranslation();
  return (
    <Dialog title={t('ui.settings')} onClose={onClose}>
      {children}
      <div className="dialog-actions dialog-footer">
        <button type="button" data-dialog-result="cancel" disabled={busy}>
          {t('connections.cancel')}
        </button>
        <button
          type="button"
          data-dialog-result="ok"
          className="primary"
          disabled={busy || !canConfirm}
        >
          {t('ui.done')}
        </button>
      </div>
    </Dialog>
  );
};

export const SettingsSection = ({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) => (
  <section className="settings-content">
    <h3>{title}</h3>
    {children}
  </section>
);

export const AppearanceFields = ({
  draft,
  update,
  language,
  setLanguage,
  disabled,
  languageDisabled = disabled,
  children,
}: {
  readonly draft: Appearance;
  readonly update: (changes: Partial<Appearance>) => void;
  readonly language: 'en' | 'ru';
  readonly setLanguage: (language: 'en' | 'ru') => void;
  readonly disabled: boolean;
  readonly languageDisabled?: boolean;
  readonly children?: ReactNode;
}) => {
  const { t } = useTranslation();
  return (
    <>
      <p className="muted">{t('ui.themeHint')}</p>
      <div className="theme-options" role="group" aria-label={t('ui.appearance')}>
        {(['light', 'dark', 'system'] as const).map((theme) => (
          <button
            key={theme}
            className="theme-option"
            aria-pressed={draft.theme === theme}
            disabled={disabled}
            onClick={() => update({ theme })}
          >
            <span className="theme-preview" data-theme-preview={theme}>
              <span />
              <span />
            </span>
            <span>
              <Icon name={theme === 'light' ? 'Sun' : theme === 'dark' ? 'Moon' : 'Monitor'} />
              {t(`ui.${theme}`)}
            </span>
          </button>
        ))}
      </div>
      <label>
        {t('ui.density')}
        <select
          aria-label={t('ui.density')}
          disabled={disabled}
          value={draft.density}
          onChange={(event) =>
            update({ density: event.currentTarget.value as Appearance['density'] })
          }
        >
          <option value="comfortable">{t('ui.comfortable')}</option>
          <option value="compact">{t('ui.compact')}</option>
        </select>
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={draft.showHidden}
          disabled={disabled}
          onChange={(event) => update({ showHidden: event.currentTarget.checked })}
        />
        <span>
          {t('ui.hidden')}
          <small>{t('ui.hiddenHint')}</small>
        </span>
      </label>
      {children}
      <label>
        {t('language.label')}
        <select
          aria-label={t('language.label')}
          disabled={languageDisabled}
          value={language}
          onChange={(event) => {
            setLanguage(event.currentTarget.value as 'en' | 'ru');
          }}
        >
          <option value="ru">{t('language.russian')}</option>
          <option value="en">{t('language.english')}</option>
        </select>
      </label>
    </>
  );
};

export const SettingsNavigation = <Page extends string>({
  page,
  sections,
  select,
}: {
  readonly page: Page;
  readonly sections: readonly {
    readonly id: Page;
    readonly label: string;
    readonly icon: IconName;
  }[];
  readonly select: (page: Page) => void;
}) => {
  const { t } = useTranslation();
  return (
    <nav className="settings-nav" aria-label={t('ui.settings')}>
      {sections.map(({ id, label, icon }) => (
        <button
          key={id}
          type="button"
          aria-current={page === id ? 'page' : undefined}
          onClick={() => select(id)}
        >
          <Icon name={icon} />
          {t(label)}
        </button>
      ))}
    </nav>
  );
};
