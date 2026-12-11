import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@renderer/components/Icon';
import { ProfileGroups, type LibrarySnapshot } from '@renderer/components/ProfileLibraryDialog';
import { CorporateConnections, type EnterpriseLibraryControls } from './CorporateConnections';
import { supportsLocalFolders } from './local';
import type { Pane } from './pane';

type LocationMode = 'computer' | 'connections';

export function BrowserLocationPicker({
  pane,
  library,
  corporate,
  onConnect,
  onOpenProfile,
  enterpriseConnecting,
}: {
  pane: Pick<Pane, 'side' | 'pending' | 'busy' | 'error' | 'choose'>;
  library: LibrarySnapshot;
  corporate?: EnterpriseLibraryControls;
  onConnect: () => void;
  onOpenProfile: (id: string) => void;
  enterpriseConnecting: boolean;
}) {
  const { t } = useTranslation();
  const { busy, pending } = pane;
  const [mode, setMode] = useState<LocationMode>();
  const [query, setQuery] = useState('');
  const currentMode = mode ?? (pending || pane.side === 'left' ? 'computer' : 'connections');
  const hasProfiles = Boolean(corporate || library.profiles.length);

  return (
    <>
      <div className="panel__header">
        <div className="web-source-switch" role="group" aria-label={t('web.paneSource')}>
          <button
            type="button"
            aria-pressed={currentMode === 'computer'}
            disabled={busy}
            onClick={() => setMode('computer')}
          >
            <Icon name="HardDrive" />
            {t('ui.computer')}
          </button>
          <button
            type="button"
            aria-pressed={currentMode === 'connections'}
            disabled={busy}
            onClick={() => setMode('connections')}
          >
            <Icon name="Plug" />
            {t('ui.connections')}
          </button>
        </div>
      </div>
      {pane.error && (
        <div role="alert" className="inline-error">
          {pane.error}
        </div>
      )}
      {busy ? (
        <div className="panel-state">
          <progress aria-label={t('ui.working')} />
        </div>
      ) : currentMode === 'computer' ? (
        <div className="panel-state web-empty">
          <Icon name="Folder" />
          <p>{t('web.localHint')}</p>
          {pending && (
            <button type="button" className="primary" onClick={() => void pane.choose(pending)}>
              <Icon name="Folder" />
              {t('web.restore', { name: pending.root.name })}
            </button>
          )}
          {supportsLocalFolders() ? (
            <button
              type="button"
              className={pending ? undefined : 'primary'}
              onClick={() => void pane.choose()}
            >
              <Icon name="Folder" />
              {t(pending ? 'web.chooseOther' : 'web.choose')}
            </button>
          ) : (
            <p>{t('web.noPicker')}</p>
          )}
        </div>
      ) : hasProfiles ? (
        <section className="profile-library web-profile-picker">
          <label className="search-field">
            <Icon name="Search" />
            <input
              type="search"
              aria-label={t('library.search')}
              placeholder={t('ui.sourceSearch')}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <div className="web-profile-picker-list">
            {corporate && (
              <CorporateConnections
                corporate={corporate}
                search={query}
                disabled={enterpriseConnecting}
                showRefresh={false}
              />
            )}
            {library.profiles.length > 0 && (
              <>
                {corporate && <h3>{t('web.localRoot')}</h3>}
                <ProfileGroups
                  snapshot={library}
                  search={query}
                  busy={false}
                  onOpen={onOpenProfile}
                  showConnect
                />
              </>
            )}
          </div>
        </section>
      ) : (
        <div className="panel-state web-empty">
          <Icon name="Plug" />
          <p>{t('ui.emptyProfiles')}</p>
          <button type="button" className="primary" onClick={onConnect}>
            <Icon name="Plug" />
            {t('web.connected')}
          </button>
        </div>
      )}
    </>
  );
}
