import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@renderer/components/Icon';
import { Dialog } from '@renderer/components/Dialog';
import { matchesShortcut } from '@shared/models/keyboard-shortcuts';
import type { ImportData } from './ImportButtons';
import { TransferQueue } from '@renderer/components/TransferQueue';
import { i18n } from '@renderer/i18n';
import type { LocalDirectoryEntry } from '@shared/ipc/contracts';
import { BrowserPane } from './BrowserPane';
import type { EnterpriseCredentialPrompt } from '@shared/enterprise-catalog';
import { disconnect } from './api';
import { connectEnterprise, EnterpriseConnectionError, useEnterpriseCatalog } from './enterprise';
import { ConnectionDialog } from './ConnectionDialog';
import type { EnterpriseLibraryControls } from './CorporateConnections';
import { EnterpriseCredentialDialog } from './EnterpriseCredentialDialog';
import { Settings } from './Settings';
import { CopyBatch } from './copy';
import { useTransfers } from './useTransfers';
import { vaultScopeFor } from './vault';
import { vault } from './VaultSettings';
import { signOutBrowser, startBrowserSession } from './browserSession';
import { usePane, type Pane, type Source } from './pane';
import { useDesktop } from './useDesktop';
import type { DesktopData } from './desktopSource';
import { mergeWebProfiles, profileKey, type WebProfile } from './profiles';
import { BrowserLibrary, librarySnapshot } from './BrowserLibrary';
import { webPath } from './webPath';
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
  signOut,
  enterprise = false,
}: {
  initial: Preferences;
  source: DesktopSource | undefined;
  snapshot: DesktopData | undefined;
  signOut?: () => void;
  enterprise?: boolean;
}) => {
  const { t } = useTranslation();
  const [settings, setSettings] = useState(initial);
  const enterpriseCatalog = useEnterpriseCatalog(enterprise);
  const enterpriseRequest = useRef<AbortController | null>(null);
  const [enterpriseConnecting, setEnterpriseConnecting] = useState(false);
  const [enterpriseProblem, setEnterpriseProblem] = useState<{
    side: Pane['side'];
    message: string;
  }>();
  const [enterprisePrompt, setEnterprisePrompt] = useState<{
    id: string;
    name: string;
    side: 'left' | 'right';
    reconnectId: string | undefined;
    challenge: EnterpriseCredentialPrompt;
  }>();
  useEffect(() => () => enterpriseRequest.current?.abort(), []);
  const [dialog, setDialog] = useState<'settings' | 'connections'>();
  const [targetSide, setTargetSide] = useState<'left' | 'right'>('right');
  const [active, activate] = useState<'left' | 'right'>('right');
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [terminal, setTerminal] = useState<{ id: string; name: string; directory: string }>();
  const storageError = () => setFailure(t('web.storage'));
  const shortcuts = settings.keyboardShortcuts ?? webDefaultShortcuts;
  const rememberPaths = settings.rememberPaths !== false;
  const left = usePane('left', storageError, rememberPaths, enterprise);
  const right = usePane('right', storageError, rememberPaths, enterprise);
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
  const snapshot = librarySnapshot(
    settings,
    desktopProfiles,
    enterprise ? '' : t('web.browserProfiles'),
  );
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
    setEnterpriseProblem(undefined);
    setDialog('connections');
  };
  const denyEnterprise = (pane: Pane, id: string, reconnectId?: string) => {
    if (reconnectId) {
      pane.forgetPausedEnterprise(reconnectId, id);
      setFailure(t('web.enterpriseDenied'));
    }
    setEnterpriseProblem({ side: pane.side, message: 'web.enterpriseDenied' });
    void enterpriseCatalog.refresh();
  };
  const openEnterprise = async (
    pane: Pane,
    id: string,
    chosenName?: string,
    reconnectId?: string,
  ) => {
    if (!enterprise || enterpriseRequest.current || enterprisePrompt) return;
    const controller = new AbortController();
    enterpriseRequest.current = controller;
    setEnterpriseConnecting(true);
    setEnterpriseProblem(undefined);
    setFailure('');
    setNotice('');
    const catalog =
      enterpriseCatalog.status.kind === 'ready' ? enterpriseCatalog.status.catalog : undefined;
    const previous = pane.listing?.source;
    const name =
      chosenName ??
      catalog?.connections.find((item) => item.id === id)?.name ??
      (previous?.kind === 'remote' ? previous.name : t('web.enterpriseConnection'));
    try {
      const session = await connectEnterprise(id, controller.signal);
      if (controller.signal.aborted) {
        void disconnect(session.sessionId).catch(() => undefined);
        return;
      }
      pane.attachEnterprise(session, id, name, reconnectId);
      activate(pane.side);
      if (!reconnectId) setDialog(undefined);
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error instanceof EnterpriseConnectionError ? error.status : 0;
      if (error instanceof EnterpriseConnectionError && error.challenge) {
        setEnterprisePrompt({ id, name, side: pane.side, reconnectId, challenge: error.challenge });
        return;
      }
      if (status === 403 || status === 404) {
        denyEnterprise(pane, id, reconnectId);
        return;
      }
      const message =
        status === 503 ? 'web.enterpriseUnavailable' : 'web.enterpriseConnectionFailed';
      setEnterpriseProblem({ side: pane.side, message });
      if (reconnectId) setFailure(t(message));
    } finally {
      if (enterpriseRequest.current === controller) {
        enterpriseRequest.current = null;
        if (!controller.signal.aborted) setEnterpriseConnecting(false);
      }
    }
  };
  const corporateControls = (pane: Pane): EnterpriseLibraryControls => ({
    status: enterpriseCatalog.status,
    connecting: enterpriseConnecting,
    problem: enterpriseProblem?.side === pane.side ? enterpriseProblem.message : '',
    onConnect: (id, name) => void openEnterprise(pane, id, name),
    onRefresh: () => {
      setEnterpriseProblem(undefined);
      void enterpriseCatalog.refresh();
    },
  });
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
          {signOut && (
            <button type="button" onClick={signOut}>
              {t('web.authSignOut')}
            </button>
          )}
        </div>
      </header>
      <section className="workspace">
        <div
          className="panels"
          onKeyDown={(event) => {
            if (
              dialog ||
              connection ||
              enterprisePrompt ||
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
                enterpriseConnecting={enterpriseConnecting || !!enterprisePrompt}
                onReconnect={(id, source) => {
                  if (source.kind === 'enterprise') {
                    void openEnterprise(pane, source.connectionId, undefined, id);
                    return;
                  }
                  const profile = source.profile;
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
                  });
                }}
                onClose={(id, source) => closeTab(pane, id, source)}
                onTerminal={(session) => setTerminal(session)}
                onConnect={() => showConnections(pane.side)}
                library={snapshot}
                {...(enterprise && { corporate: corporateControls(pane) })}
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
          {...(enterprise && { enterprise: corporateControls(target) })}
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
      {enterprisePrompt && (
        <EnterpriseCredentialDialog
          key={enterprisePrompt.id}
          connectionId={enterprisePrompt.id}
          name={enterprisePrompt.name}
          initial={enterprisePrompt.challenge}
          onClose={() => setEnterprisePrompt(undefined)}
          onDenied={() => {
            setEnterprisePrompt(undefined);
            denyEnterprise(
              enterprisePrompt.side === 'left' ? left : right,
              enterprisePrompt.id,
              enterprisePrompt.reconnectId,
            );
          }}
          onConnected={(session, saveFailed) => {
            const pane = enterprisePrompt.side === 'left' ? left : right;
            pane.attachEnterprise(
              session,
              enterprisePrompt.id,
              enterprisePrompt.name,
              enterprisePrompt.reconnectId,
            );
            activate(enterprisePrompt.side);
            setEnterprisePrompt(undefined);
            if (!enterprisePrompt.reconnectId) setDialog(undefined);
            if (saveFailed) setFailure(t('vault.saveFailed'));
          }}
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

const SessionNotice = ({
  message,
  signIn,
  retry,
}: {
  message: string;
  signIn?: boolean;
  retry?: () => void;
}) => {
  const { t } = useTranslation();
  return (
    <main className="app-shell web-shell">
      <section className="web-session-notice">
        <h1>OpenSCP</h1>
        <p role="status">{t(message)}</p>
        {signIn && <a href={webPath('/auth/login')}>{t('web.authSignIn')}</a>}
        {retry && <button onClick={retry}>{t('toolbar.retry')}</button>}
      </section>
    </main>
  );
};

const start = async () => {
  const node = document.getElementById('root');
  if (!node) return;
  const root = createRoot(node);
  const signedOut = () => root.render(<SessionNotice message="web.authNeeded" signIn />);
  const reload = () => window.location.reload();

  const startup = await startBrowserSession().catch(() => undefined);
  if (!startup) {
    root.render(<SessionNotice message="web.authUnavailable" retry={reload} />);
    return;
  }
  if (startup.kind === 'signedOut') {
    signedOut();
    return;
  }

  const session = startup.kind === 'authenticated' ? startup.session : undefined;
  if (session) {
    session.signal.addEventListener(
      'abort',
      () => {
        vault.lock();
        flushSync(signedOut);
      },
      { once: true },
    );
    session.watch();
  }
  const signOut = session
    ? function logout() {
        const finish = signOutBrowser(session);
        root.render(<SessionNotice message="web.authSigningOut" />);
        void finish.then(signedOut, () => {
          root.render(<SessionNotice message="web.authLogoutUnavailable" retry={logout} />);
        });
      }
    : undefined;

  const read = <Value,>(promise: Promise<Value>): Promise<Value | undefined> =>
    session ? promise : promise.catch(() => undefined);
  try {
    const [saved, source, snapshot] = await Promise.all([
      read(restore('preferences')),
      read(restore('desktopDatabase')),
      read(restore('desktopSnapshot')),
    ]);
    if (session?.signal.aborted) return;
    const initial = saved ?? defaults;
    await i18n.changeLanguage(initial.language);
    if (!session?.signal.aborted)
      root.render(
        <BrowserApp
          initial={initial}
          source={source}
          snapshot={snapshot}
          enterprise={session?.enterprise ?? false}
          {...(signOut ? { signOut } : {})}
        />,
      );
  } catch {
    if (!session?.signal.aborted) {
      session?.end(false);
      root.render(<SessionNotice message="web.storage" retry={reload} />);
    }
  }
};
void start();
