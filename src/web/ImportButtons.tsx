import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '@renderer/components/Dialog';
import { Icon } from '@renderer/components/Icon';
import { chooseLocalRoot, supportsLocalFolders } from './local';
import { pickDesktopFile } from './desktopSource';
import { browserSession } from './browserSession';
import { desktopLocations, desktopPlatform } from './desktopPlatform';
import { parseDesktopProfiles, parseDesktopSettings } from './profiles';
import type { Preferences } from './storage';
import type { Desktop, DesktopPicker } from './useDesktop';

export interface ImportData {
  language?: Preferences['language'] | undefined;
  appearance?: Preferences['appearance'] | undefined;
  profiles?: Preferences['profiles'];
  folders?: readonly string[];
  skipped?: number;
  passwordRequired?: number;
}

const DesktopLocation = () => {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState(() => desktopPlatform(navigator));
  const [copyStatus, setCopyStatus] = useState('');
  const location = desktopLocations.find((item) => item.id === platform);
  const folderOnly = platform === 'macos';
  const path = folderOnly ? location?.path.slice(0, -'/settings.sqlite'.length) : location?.path;
  return (
    <>
      <label>
        {t('web.desktopPlatform')}
        <select
          value={platform}
          onChange={(event) => {
            const id = event.currentTarget.value;
            setPlatform(desktopLocations.find((item) => item.id === id)?.id ?? '');
            setCopyStatus('');
          }}
        >
          {!location && <option value="">{t('web.chooseDesktopPlatform')}</option>}
          {desktopLocations.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {path && (
        <div>
          <div className="web-line web-desktop-path">
            <span dir="ltr">
              <code>{path}</code>
              {folderOnly && '/settings.sqlite'}
            </span>
            {navigator.clipboard?.writeText && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(path);
                    setCopyStatus('web.pathCopied');
                  } catch {
                    setCopyStatus('web.copyManually');
                  }
                }}
              >
                {t(copyStatus || (folderOnly ? 'web.copyDesktopFolder' : 'web.copyDesktopPath'))}
              </button>
            )}
          </div>
          <p>{t('web.desktopLocation.' + platform)}</p>
        </div>
      )}
    </>
  );
};

export const readImportFile = async (file: File): Promise<ImportData> => {
  if (file.size > 4 * 1024 * 1024) throw new Error();
  const text = await file.text();
  return JSON.parse(text.trimStart())?.format === 'openscp-web-settings'
    ? parseDesktopSettings(text)
    : parseDesktopProfiles(text);
};

export const DesktopButtons = ({ desktop }: { desktop: Desktop }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const sqliteInput = useRef<HTMLInputElement>(null);
  const canPickFile =
    'showOpenFilePicker' in window && typeof window.showOpenFilePicker === 'function';
  const canPickFolder = supportsLocalFolders();
  const unavailable = desktop.busy;

  const connectDesktop = async (pick?: DesktopPicker | File) => {
    if (!pick && desktop.isSnapshot) {
      sqliteInput.current?.click();
      return;
    }
    if (!pick && !desktop.source) {
      setOpen(true);
      return;
    }
    const ok = await desktop.refresh(true, pick);
    if (ok !== undefined) setOpen(!ok);
  };

  const picker = (
    <input
      hidden
      type="file"
      ref={sqliteInput}
      accept=".sqlite,.sqlite3,.db"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void connectDesktop(file);
      }}
    />
  );
  return (
    <>
      <div className="web-library-source">
        <span>
          <Icon name="Database" />
          {desktop.data
            ? t(desktop.isSnapshot ? 'web.snapshotStatus' : 'web.desktopStatus', {
                count: desktop.data.profiles.length,
                skipped: desktop.data.skipped,
              })
            : 'OpenSCP Desktop'}
        </span>
        <div className="button-group">
          <button
            disabled={unavailable}
            title={desktop.source ? t(desktop.error || 'web.desktopHint') : t('web.snapshotHint')}
            onClick={() => void connectDesktop()}
          >
            {t(
              desktop.isSnapshot
                ? 'web.refreshSnapshot'
                : !desktop.source
                  ? 'web.connectDesktop'
                  : desktop.error
                    ? 'web.retryDesktop'
                    : 'web.refreshDesktop',
            )}
          </button>
          {desktop.connected && (
            <button disabled={unavailable} onClick={() => void desktop.disconnect()}>
              {t('web.disconnectDesktop')}
            </button>
          )}
        </div>
      </div>
      {!open && desktop.source && desktop.error && (
        <p role="alert" className="inline-error">
          {t(desktop.error)}
        </p>
      )}
      {open ? (
        <Dialog
          title={t('web.connectDesktop')}
          onClose={() => {
            if (!desktop.busy) setOpen(false);
          }}
          notice={desktop.error && <p role="alert">{t(desktop.error)}</p>}
          footer={
            <button
              className="primary"
              disabled={unavailable}
              onClick={() => sqliteInput.current?.click()}
            >
              {t('web.openSnapshot')}
            </button>
          }
        >
          <div className="web-form">
            {picker}
            <p>{t('web.snapshotHint')}</p>
            <DesktopLocation />
            <div className="muted">
              <p>{t('web.snapshotStorage')}</p>
              <p>{t('web.snapshotJson')}</p>
            </div>
            {(canPickFile || canPickFolder) && (
              <details className="web-auto-link">
                <summary>{t('web.autoLink')}</summary>
                <p>{t('web.desktopHint')}</p>
                {browserSession() && <p>{t('web.localSourceSession')}</p>}
                <div className="web-line">
                  {canPickFile && (
                    <button
                      disabled={unavailable}
                      onClick={() => void connectDesktop(pickDesktopFile)}
                    >
                      {t('web.pickDatabase')}
                    </button>
                  )}
                  {canPickFolder && (
                    <button
                      disabled={unavailable}
                      onClick={() => void connectDesktop(() => chooseLocalRoot('read'))}
                    >
                      {t('web.pickFolder')}
                    </button>
                  )}
                </div>
              </details>
            )}
            {desktop.busy && <progress aria-label={t('ui.working')} />}
          </div>
        </Dialog>
      ) : (
        picker
      )}
    </>
  );
};
