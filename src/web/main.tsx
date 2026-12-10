import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';
import { Icon } from '@renderer/components/Icon';
import { Dialog } from '@renderer/components/Dialog';
import { matchesShortcut } from '@shared/models/keyboard-shortcuts';
import type { ImportData } from './ImportButtons';
import { TransferQueue } from '@renderer/components/TransferQueue';
import { i18n } from '@renderer/i18n';
import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { BrowserPane } from './BrowserPane';
import { ConnectionDialog } from './ConnectionDialog';
import { Settings } from './Settings';
import { CopyBatch } from './copy';
import { useTransfers } from './useTransfers';
import { vaultScopeFor } from './vault';
import { usePane, type Pane, type Source } from './pane';
import { useDesktop } from './useDesktop';
import type { DesktopData } from './desktopSource';
import { mergeWebProfiles, profileKey, type WebProfile } from './profiles';
import { BrowserLibrary, librarySnapshot } from './BrowserLibrary';
import {
  defaults,
  restore,
  save,
  webDefaultShortcuts,
  type DesktopSource,
  type Preferences,
} from './storage';
import './messages';
import '@renderer/styles.css';
import './web.css';

const TerminalDialog = lazy(() => import('./TerminalDialog'));

const BrowserApp = ({
  initial,
  source,
  snapshot: desktopSnapshot,
}: {
  initial: Preferences;
  source: DesktopSource | undefined;
  snapshot: DesktopData | undefined;
}) => {
  const { t } = useTranslation();
  const [settings, setSettings] = useState(initial);
  const [dialog, setDialog] = useState<'settings' | 'connections'>();
  const [targetSide, setTargetSide] = useState<'left' | 'right'>('right');
  const [active, activate] = useState<'left' | 'right'>('right');
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [terminal, setTerminal] = useState<{ id: string; name: string; directory: string }>();
  const storageError = () => setFailure(t('web.storage'));
  const shortcuts = settings.keyboardShortcuts ?? webDefaultShortcuts;
  const rememberPaths = settings.rememberPaths !== false;
  const left = usePane('left', storageError, rememberPaths);
  const right = usePane('right', storageError, rememberPaths);
  const transfers = useTransfers(settings.conflictPolicy ?? 'ask', (batch, count) => {
    if (count !== undefined) setNotice(t('web.copied', { count }));
    for (const pane of [left, right]) {
      pane.refreshSource(batch.to.source);
      if (batch.move) pane.refreshSource(batch.from.source);
    }
  });
  const drag = useRef<{ from: Pane; entries: LocalDirectoryEntry[] } | null>(null);
  const target = targetSide === 'left' ? left : right;
  const desktop = useDesktop(source, desktopSnapshot, storageError);
  const useDesktopAppearance = settings.useDesktopAppearance !== false;
  const useDesktopLanguage = settings.useDesktopLanguage ?? useDesktopAppearance;
  const appearance =
    (useDesktopAppearance ? desktop.data?.appearance : undefined) ?? settings.appearance;
  const language = (useDesktopLanguage ? desktop.data?.language : undefined) ?? settings.language;
  const { profiles } = settings;
  const desktopProfiles = desktop.data?.profiles ?? [];
  const allProfiles = [...profiles, ...desktopProfiles];
  const snapshot = librarySnapshot(settings, desktopProfiles, t('web.browserProfiles'));
  const [connection, setConnection] = useState<{
    profile: WebProfile;
    existing: boolean;
    side: 'left' | 'right';
    reconnectId?: string;
  }>();
  const openProfile = (id: string, side = targetSide) => {
    const profile = allProfiles.find((item) => item.id === id);
    if (profile) setConnection({ profile, existing: true, side });
  };
  const showConnections = (side: 'left' | 'right') => {
    setTargetSide(side);
    setDialog('connections');
  };
  const closeTab = (pane: Pane, id: string, source: Source | undefined) => {
    if (source && transfers.isUsing(source)) {
      if (window.confirm(t('web.closeInUse')))
        void transfers.cancelFor(source).then(() => pane.close(id));
      return;
    }
    if (!source || !settings.confirmTabClose || window.confirm(t('web.confirmClose')))
      pane.close(id);
  };

  const update = (next: Preferences) => {
    if (rememberPaths && next.rememberPaths === false) {
      left.resetSavedPath();
      right.resetSavedPath();
    }
    setSettings(next);
    void save('preferences', next).catch(storageError);
  };

  useEffect(() => {
    document.documentElement.lang = language;
    void i18n.changeLanguage(language);
  }, [language]);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme =
        appearance.theme === 'system' ? (media.matches ? 'dark' : 'light') : appearance.theme;
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [appearance.theme]);

  const applyImport = (data: ImportData) => {
    setFailure('');
    const hasSettings = !!(data.language || data.appearance);
    const lng = hasSettings ? (data.language ?? settings.language) : language;
    const merged = mergeWebProfiles(profiles, data.profiles ?? []);
    const messages = [];
    if (hasSettings) messages.push(t('web.settingsImported', { lng }));
    if (data.profiles) {
      messages.push(
        t('web.imported', { lng, count: merged.length - profiles.length, skipped: data.skipped }),
      );
      if (data.passwordRequired) messages.push(t('web.passwordOnly', { lng }));
    }
    update({
      ...settings,
      ...(hasSettings &&
        desktop.connected && {
          useDesktopAppearance: data.appearance ? false : useDesktopAppearance,
          useDesktopLanguage: data.language ? false : useDesktopLanguage,
        }),
      language: data.language ?? settings.language,
      appearance: data.appearance ?? settings.appearance,
      profiles: merged,
      ...(data.folders && {
        folders: [...new Set([...(settings.folders ?? []), ...data.folders])],
      }),
    });
    const summary = messages.join(' ');
    setNotice(summary);
    return summary;
  };

  const copy = (from: Pane, to: Pane, entries: LocalDirectoryEntry[], move = false) => {
    if (!from.listing || !to.listing || !entries.length) return;
    setFailure('');
    setNotice('');
    transfers.enqueue(new CopyBatch(from.listing, to.listing, entries, move));
  };

  return (
    <main className="app-shell web-shell" data-density={appearance.density}>
      <header className="toolbar">
        <div className="brand">
          <span className="brand-icon">
            <Icon name="FolderSync" />
          </span>
          <h1>OpenSCP</h1>
        </div>
        <div className="toolbar__actions">
          <button onClick={() => showConnections(active)}>
            <Icon name="Plug" />
            {t('ui.connections')}
          </button>
          <button
            className="icon-button"
            title={t('ui.settings')}
            aria-label={t('ui.settings')}
            onClick={() => setDialog('settings')}
          >
            <Icon name="Settings" />
          </button>
        </div>
      </header>
      <section className="workspace">
        <div
          className="panels"
          onKeyDown={(event) => {
            if (
              dialog ||
              connection ||
              (event.target as HTMLElement).closest('input, select, textarea')
            )
              return;
            const pane = active === 'left' ? left : right;
            if (matchesShortcut(event, shortcuts.newWorkspace)) {
              event.preventDefault();
              pane.newTab();
            } else if (matchesShortcut(event, shortcuts.closeWorkspace)) {
              event.preventDefault();
              if (!pane.busy) closeTab(pane, pane.id, pane.listing?.source);
            } else if (matchesShortcut(event, shortcuts.switchPanel)) {
              event.preventDefault();
              const other = active === 'left' ? 'right' : 'left';
              event.currentTarget
                .querySelector<HTMLElement>(
                  '[data-testid="' + other + '-panel"] .commander-surface',
                )
                ?.focus();
            }
          }}
        >
          {[left, right].map((pane) => {
            const other = pane === left ? right : left;
            return (
              <BrowserPane
                key={pane.side}
                pane={pane}
                active={active === pane.side}
                onActivate={() => activate(pane.side)}
                appearance={appearance}
                shortcuts={shortcuts}
                ready={
                  !!other.listing &&
                  !other.busy &&
                  (other.listing.source.kind === 'local' || other.listing.source.capabilities.write)
                }
                isUsing={transfers.isUsing}
                onReconnect={(id, profile) =>
                  setConnection({
                    profile:
                      profiles.find(
                        (candidate) =>
                          candidate.id === profile.id &&
                          profileKey(candidate) === profileKey(profile),
                      ) ??
                      desktopProfiles.find(
                        (candidate) => profileKey(candidate) === profileKey(profile),
                      ) ??
                      profile,
                    existing: false,
                    side: pane.side,
                    reconnectId: id,
                  })
                }
                onClose={(id, source) => closeTab(pane, id, source)}
                onTerminal={(session) => setTerminal(session)}
                onConnect={() => showConnections(pane.side)}
                library={snapshot}
                onOpenProfile={(id) => openProfile(id, pane.side)}
                onCopy={(entries, move) => copy(pane, other, entries, move)}
                onDrag={(entries) => {
                  drag.current = { from: pane, entries };
                }}
                onDragEnd={() => {
                  drag.current = null;
                }}
                onDrop={() => {
                  const picked = drag.current;
                  drag.current = null;
                  if (picked && picked.from.side !== pane.side)
                    copy(picked.from, pane, picked.entries);
                }}
              />
            );
          })}
        </div>
      </section>
      <TransferQueue
        transfers={transfers.snapshots}
        run={transfers.run}
        details={transfers.details}
      />
      <footer className="web-status">
        {failure ? (
          <span role="alert">{failure}</span>
        ) : (
          <span role="status">
            {notice ||
              (desktop.source && desktop.error
                ? t(desktop.error)
                : desktop.data
                  ? t(desktop.isSnapshot ? 'web.snapshotStatus' : 'web.desktopStatus', {
                      count: desktop.data.profiles.length,
                      skipped: desktop.data.skipped,
                    })
                  : '')}
          </span>
        )}
        {(notice || failure) && (
          <button
            className="icon-button"
            title={t('library.close')}
            aria-label={t('library.close')}
            onClick={() => {
              setNotice('');
              setFailure('');
            }}
          >
            <Icon name="X" />
          </button>
        )}
      </footer>
      {dialog === 'settings' && (
        <Settings
          desktop={desktop}
          settings={settings}
          update={update}
          close={() => setDialog(undefined)}
        />
      )}
      {dialog === 'connections' && (
        <BrowserLibrary
          snapshot={snapshot}
          settings={settings}
          desktop={desktop}
          applyImport={applyImport}
          onImportError={setFailure}
          activeSession={
            target.listing?.source.kind === 'remote'
              ? {
                  name: target.listing.source.name,
                  side: target.side,
                  busy: target.busy,
                  disconnect: () => closeTab(target, target.id, target.listing?.source),
                }
              : undefined
          }
          update={update}
          allProfiles={allProfiles}
          onOpen={(id) => openProfile(id, target.side)}
          onConnect={(profile) => setConnection({ profile, existing: false, side: target.side })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {connection && (
        <ConnectionDialog
          profile={connection.profile}
          transferSettings={settings.transferSettings}
          vaultScope={vaultScopeFor(connection.profile, profiles, desktopProfiles)}
          onVaultError={setFailure}
          outdated={connection.existing && !allProfiles.includes(connection.profile)}
          onClose={() => setConnection(undefined)}
          onConnected={(session, profile) => {
            setConnection(undefined);
            setDialog(undefined);
            const pane = connection.side === 'left' ? left : right;
            pane.attach(session, profile, connection.reconnectId);
            activate(connection.side);
          }}
        />
      )}
      {terminal && (
        <Suspense
          fallback={
            <Dialog
              title={t('web.terminalTitle', { name: terminal.name })}
              onClose={() => setTerminal(undefined)}
            >
              <p role="status">{t('web.terminalOpening')}</p>
            </Dialog>
          }
        >
          <TerminalDialog
            session={terminal.id}
            name={terminal.name}
            directory={terminal.directory}
            onClose={() => setTerminal(undefined)}
          />
        </Suspense>
      )}
    </main>
  );
};

const start = async () => {
  const [saved, source, snapshot] = await Promise.all([
    restore('preferences').catch(() => undefined),
    restore('desktopDatabase').catch(() => undefined),
    restore('desktopSnapshot').catch(() => undefined),
  ]);
  const initial = saved ?? defaults;
  await i18n.changeLanguage(initial.language);
  const root = document.getElementById('root');
  if (root)
    createRoot(root).render(<BrowserApp initial={initial} source={source} snapshot={snapshot} />);
};
void start();
