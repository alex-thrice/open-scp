import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { z } from 'zod';
import { Icon, type IconName } from '../renderer/src/components/Icon';
import {
  adminIdentitySchema,
  adminPaths,
  configurationSchema,
  logoutSchema,
  sessionSchema,
  type AdminRole,
} from './api-contract';
import { AuditView } from './audit';
import { AuditPolicyView } from './audit-policy';
import { SessionsView } from './sessions';
import { AccessView } from './access';
import { CatalogWorkspace } from './catalog-workspace';
import { DirectoryView } from './directory';
import { adminUiPath, call, RequestError } from './request';
import './style.css';

type Identity = z.infer<typeof adminIdentitySchema>;
type Configuration = z.infer<typeof configurationSchema>;
type Page =
  | 'catalog'
  | 'credentials'
  | 'configuration'
  | 'overview'
  | 'assignments'
  | 'directory'
  | 'sessions'
  | 'access-audit'
  | 'file-audit'
  | 'audit-policy';

type Access =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'denied'; version: string }
  | { kind: 'ready'; version: string; identity: Identity }
  | { kind: 'unavailable'; version?: string };

const roleLabel: Record<AdminRole, string> = {
  'catalog-admin': 'Управление каталогом',
  'catalog-checker': 'Проверка подключений',
  'access-admin': 'Выдача прав',
  'audit-reader': 'Чтение аудита',
};

const sections: Record<Page, { label: string; icon: IconName; roles?: readonly AdminRole[] }> = {
  catalog: { label: 'Каталог и доступ', icon: 'Folder', roles: ['catalog-admin', 'access-admin'] },
  directory: { label: 'Пользователи и группы', icon: 'ListChecks', roles: ['access-admin'] },
  sessions: { label: 'Сеансы', icon: 'Monitor', roles: ['access-admin'] },
  'access-audit': { label: 'Журнал доступа', icon: 'FileText', roles: ['audit-reader'] },
  'file-audit': { label: 'Журнал файловых операций', icon: 'FileArchive', roles: ['audit-reader'] },
  'audit-policy': {
    label: 'Настройка файлового аудита',
    icon: 'SlidersHorizontal',
    roles: ['access-admin'],
  },
  credentials: { label: 'Учётные данные', icon: 'LockKeyhole', roles: ['catalog-admin'] },
  assignments: { label: 'Назначения', icon: 'ListChecks', roles: ['access-admin'] },
  overview: { label: 'Мой доступ', icon: 'ShieldCheck' },
  configuration: { label: 'Конфигурация', icon: 'Settings', roles: ['catalog-admin'] },
};

const isVisible = (page: Page, roles: readonly AdminRole[]) =>
  sections[page].roles?.some((role) => roles.includes(role)) ?? true;

const initial = async (signal: AbortSignal): Promise<Access> => {
  let version: string | undefined;
  try {
    version = (await call('/auth/me', sessionSchema, { signal })).sessionVersion;
    const identity = await call(adminPaths.identity, adminIdentitySchema, { signal, version });
    return { kind: 'ready', version, identity };
  } catch (failure) {
    if (failure instanceof RequestError && failure.status === 401) return { kind: 'signed-out' };
    if (version && failure instanceof RequestError && failure.status === 403) {
      return { kind: 'denied', version };
    }
    return { kind: 'unavailable', ...(version ? { version } : {}) };
  }
};

function Brand() {
  return (
    <div className="brand">
      <span className="brand-icon">
        <Icon name="FolderSync" />
      </span>
      <span>
        OpenSCP <span className="brand-edition">Admin</span>
      </span>
    </div>
  );
}

function SectionMenu({
  label,
  icon,
  compact,
  active,
  children,
}: {
  label: string;
  icon: IconName;
  compact?: boolean;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <details
      className="admin-menu"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button')) {
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}
    >
      <summary aria-label={label} title={compact ? label : undefined} data-active={active}>
        <Icon name={icon} />
        {!compact && (
          <>
            {label}
            <Icon name="ChevronDown" />
          </>
        )}
      </summary>
      <div className="admin-menu-items">{children}</div>
    </details>
  );
}

export function App() {
  const [access, setAccess] = useState<Access>({ kind: 'loading' });
  const [page, setPage] = useState<Page>('overview');
  const [configuration, setConfiguration] = useState<Configuration>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => {
    try {
      const saved = localStorage.getItem('openscp-admin-theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {
      // Тема доступна и без локального хранилища.
    }
    return 'system';
  });
  const [systemDark, setSystemDark] = useState(
    () => matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const dark = theme === 'system' ? systemDark : theme === 'dark';
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const readyVersion = access.kind === 'ready' ? access.version : undefined;
  const endSession = useCallback(() => {
    setConfiguration(undefined);
    setAccess({ kind: 'signed-out' });
  }, []);

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);

  useEffect(() => {
    const controller = new AbortController();
    void initial(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setAccess(result);
      if (result.kind === 'ready') {
        setPage(isVisible('catalog', result.identity.roles) ? 'catalog' : 'overview');
      }
    });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    if (page !== 'configuration' || !readyVersion) return;
    const controller = new AbortController();
    void call(adminPaths.configuration, configurationSchema, {
      version: readyVersion,
      signal: controller.signal,
    }).then(
      (result) => {
        if (!controller.signal.aborted) {
          setConfiguration(result);
          setLoadError('');
        }
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof RequestError && failure.status === 401) {
          endSession();
          return;
        }
        setLoadError(
          failure instanceof RequestError && failure.status === 403
            ? 'У вас нет права на просмотр этого раздела.'
            : 'Не удалось получить данные из Admin API.',
        );
      },
    );
    return () => controller.abort();
  }, [endSession, page, readyVersion, reload]);

  const recheck = () => {
    setConfiguration(undefined);
    setLoadError('');
    setPage('overview');
    setAccess({ kind: 'loading' });
    setReload((value) => value + 1);
  };

  const signOut = async (version: string) => {
    setSigningOut(true);
    setLogoutError(false);
    try {
      const result = await call('/auth/logout', logoutSchema, { version, method: 'POST' });
      const target = new URL(result.location, window.location.origin);
      if (target.protocol !== 'https:' || target.username || target.password) {
        throw new Error('Invalid logout location');
      }
      window.location.assign(target.href);
    } catch (failure) {
      if (failure instanceof RequestError && failure.status === 401) {
        endSession();
      } else {
        setLogoutError(true);
      }
    } finally {
      setSigningOut(false);
    }
  };

  const version = 'version' in access ? access.version : undefined;
  const currentRoles = access.kind === 'ready' ? access.identity.roles : [];
  const ready = access.kind === 'ready' && !signingOut;
  const canManage = currentRoles.includes('catalog-admin');
  const canAssign = currentRoles.includes('access-admin');
  const canCheck = currentRoles.includes('catalog-checker');
  const auditPages: Page[] = ['access-audit', 'file-audit', 'audit-policy'];
  const settingsPages: Page[] = ['credentials', 'assignments', 'overview', 'configuration'];
  const navButtons = (items: Page[]) =>
    items
      .filter((item) => isVisible(item, currentRoles))
      .map((item) => (
        <button
          key={item}
          type="button"
          aria-current={page === item ? 'page' : undefined}
          onClick={() => {
            if (page === item) return;
            setLoadError('');
            setPage(item);
          }}
        >
          <Icon name={sections[item].icon} />
          {sections[item].label}
        </button>
      ));

  const toggleTheme = () => {
    const next = dark ? 'light' : 'dark';
    setTheme(next);
    try {
      localStorage.setItem('openscp-admin-theme', next);
    } catch {
      // Тема действует до закрытия страницы.
    }
  };
  const themeLabel = dark ? 'Светлая тема' : 'Тёмная тема';

  return (
    <>
      <header className="top">
        {ready && (
          <div className="admin-mobile-navigation">
            <SectionMenu icon="PanelsTopLeft" label="Разделы" compact>
              {navButtons(['catalog', 'directory', 'sessions', ...auditPages, ...settingsPages])}
            </SectionMenu>
          </div>
        )}
        <Brand />
        {ready && (
          <nav className="admin-navigation" aria-label="Администрирование">
            {navButtons(['catalog', 'directory', 'sessions'])}
            {auditPages.some((item) => isVisible(item, currentRoles)) && (
              <SectionMenu icon="FileText" label="Аудит" active={auditPages.includes(page)}>
                {navButtons(auditPages)}
              </SectionMenu>
            )}
          </nav>
        )}
        <div className="admin-header-actions">
          {ready && (
            <SectionMenu
              icon="Settings"
              label="Настройки"
              compact
              active={settingsPages.includes(page)}
            >
              {navButtons(settingsPages)}
            </SectionMenu>
          )}
          <button
            className="admin-icon-button"
            type="button"
            aria-label={themeLabel}
            title={themeLabel}
            onClick={toggleTheme}
          >
            <Icon name={dark ? 'Sun' : 'Moon'} />
          </button>
          {version && (
            <button
              type="button"
              className="secondary"
              disabled={signingOut}
              onClick={() => void signOut(version)}
            >
              Выйти
            </button>
          )}
        </div>
      </header>
      {logoutError && (
        <p className="warning banner" role="alert">
          Не удалось завершить сеанс. Повторите выход.
        </p>
      )}
      {access.kind !== 'ready' || signingOut ? (
        <main className="gate">
          <article className="panel">
            <h1>
              {access.kind === 'denied'
                ? 'Доступ к администрированию ограничен'
                : 'Администрирование OpenSCP'}
            </h1>
            {signingOut || access.kind === 'loading' ? (
              <p role="status">{signingOut ? 'Завершаем сеанс…' : 'Проверяем доступ…'}</p>
            ) : null}
            {access.kind === 'signed-out' && (
              <>
                <p>Войдите с административной учётной записью, чтобы открыть консоль.</p>
                <a className="primary" href={adminUiPath('/auth/login')}>
                  Войти через Keycloak
                </a>
              </>
            )}
            {access.kind === 'denied' && (
              <p role="alert">У этой учётной записи нет административной роли в OpenSCP.</p>
            )}
            {access.kind === 'unavailable' && (
              <>
                <p role="alert">Проверить административный доступ не удалось.</p>
                <button className="primary" onClick={recheck}>
                  Повторить
                </button>
              </>
            )}
          </article>
        </main>
      ) : (
        <main className="content" data-page={page}>
          <h1 className={page === 'catalog' ? 'sr-only' : undefined}>{sections[page].label}</h1>
          {(canManage || canAssign) && (
            <CatalogWorkspace
              key={access.version}
              mode={page === 'catalog' ? 'tree' : page === 'credentials' ? 'credentials' : 'hidden'}
              version={access.version}
              canManage={canManage}
              canAssign={canAssign}
              canCheck={canCheck}
              onSessionExpired={endSession}
            />
          )}
          {page === 'overview' && (
            <section className="panel" aria-labelledby="assigned-roles">
              <h2 id="assigned-roles">Ваши полномочия</h2>
              <ul className="roles">
                {currentRoles.map((role) => (
                  <li key={role}>{roleLabel[role]}</li>
                ))}
              </ul>
              <dl>
                <dt>Пользователь Keycloak</dt>
                <dd>
                  <code>{access.identity.subject}</code>
                </dd>
                <dt>Издатель токена</dt>
                <dd>{access.identity.issuer}</dd>
              </dl>
            </section>
          )}
          {page === 'configuration' && !configuration && !loadError && (
            <p role="status">Загружаем данные…</p>
          )}
          {page === 'directory' && currentRoles.includes('access-admin') && (
            <DirectoryView version={access.version} request={call} onSessionExpired={endSession} />
          )}
          {loadError && (
            <p className="warning" role="alert">
              {loadError}{' '}
              <button className="secondary" onClick={recheck}>
                Обновить доступ
              </button>
            </p>
          )}
          {page === 'assignments' && currentRoles.includes('access-admin') && (
            <AccessView version={access.version} request={call} onSessionExpired={endSession} />
          )}
          {page === 'sessions' && currentRoles.includes('access-admin') && (
            <SessionsView version={access.version} request={call} onSessionExpired={endSession} />
          )}
          {(page === 'access-audit' || page === 'file-audit') &&
            currentRoles.includes('audit-reader') && (
              <AuditView
                key={page}
                scope={page === 'file-audit' ? 'file' : 'access'}
                version={access.version}
                request={call}
                onSessionExpired={endSession}
              />
            )}
          {page === 'audit-policy' && currentRoles.includes('access-admin') && (
            <AuditPolicyView
              version={access.version}
              request={call}
              onSessionExpired={endSession}
            />
          )}
          {page === 'configuration' && configuration && (
            <section className="panel">
              <h2>Настройки Admin API</h2>
              <dl>
                <dt>Ревизия</dt>
                <dd>{configuration.revision}</dd>
              </dl>
            </section>
          )}
        </main>
      )}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
