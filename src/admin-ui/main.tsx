import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { z } from 'zod';
import {
  adminIdentitySchema,
  adminPaths,
  catalogSchema,
  configurationSchema,
  logoutSchema,
  sessionSchema,
  type AdminRole,
} from './api-contract';
import { AuditView } from './audit';
import { AuditPolicyView } from './audit-policy';
import { SessionsView } from './sessions';
import { AccessView } from './access';
import { CatalogView } from './catalog';
import { DirectoryView } from './directory';
import { call, RequestError } from './request';
import './style.css';

type Identity = z.infer<typeof adminIdentitySchema>;
type Catalog = z.infer<typeof catalogSchema>;
type Configuration = z.infer<typeof configurationSchema>;
type LoadedPage = 'catalog' | 'configuration';
type Page =
  | LoadedPage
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

type PageData = { page: 'catalog'; data: Catalog } | { page: 'configuration'; data: Configuration };

const roleLabel: Record<AdminRole, string> = {
  'catalog-admin': 'Управление каталогом',
  'catalog-checker': 'Проверка подключений',
  'access-admin': 'Выдача прав',
  'audit-reader': 'Чтение аудита',
};

const sections: readonly { page: Page; label: string; role?: AdminRole }[] = [
  { page: 'overview', label: 'Обзор доступа' },
  { page: 'catalog', label: 'Каталог', role: 'catalog-admin' },
  { page: 'assignments', label: 'Назначения', role: 'access-admin' },
  { page: 'directory', label: 'Пользователи и группы', role: 'access-admin' },
  { page: 'sessions', label: 'Сеансы', role: 'access-admin' },
  { page: 'access-audit', label: 'Журнал доступа', role: 'audit-reader' },
  { page: 'file-audit', label: 'Журнал файловых операций', role: 'audit-reader' },
  { page: 'audit-policy', label: 'Настройка файлового аудита', role: 'access-admin' },
  { page: 'configuration', label: 'Конфигурация', role: 'catalog-admin' },
];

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

const loadPage = async (
  page: LoadedPage,
  version: string,
  signal: AbortSignal,
): Promise<PageData> => {
  if (page === 'catalog') {
    return { page, data: await call(adminPaths.catalog, catalogSchema, { version, signal }) };
  }
  return {
    page,
    data: await call(adminPaths.configuration, configurationSchema, { version, signal }),
  };
};

function Brand() {
  return (
    <div className="brand">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
        <path d="M8 13h8m-3-3 3 3-3 3" />
      </svg>
      <span>OpenSCP Admin</span>
    </div>
  );
}

function App() {
  const [access, setAccess] = useState<Access>({ kind: 'loading' });
  const [page, setPage] = useState<Page>('overview');
  const [data, setData] = useState<PageData>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const refreshCatalog = useCallback(() => setCatalogRevision((value) => value + 1), []);
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const readyVersion = access.kind === 'ready' ? access.version : undefined;
  const endSession = useCallback(() => {
    setData(undefined);
    setAccess({ kind: 'signed-out' });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void initial(controller.signal).then((result) => {
      if (!controller.signal.aborted) setAccess(result);
    });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    if ((page !== 'catalog' && page !== 'configuration') || !readyVersion) return;
    const controller = new AbortController();
    void loadPage(page, readyVersion, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) {
          setData(result);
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
  }, [catalogRevision, endSession, page, readyVersion, reload]);

  const recheck = () => {
    setData(undefined);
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
        setData(undefined);
        setAccess({ kind: 'signed-out' });
      } else {
        setLogoutError(true);
      }
    } finally {
      setSigningOut(false);
    }
  };

  const version = 'version' in access ? access.version : undefined;
  const currentRoles = access.kind === 'ready' ? access.identity.roles : [];
  const visible = sections.filter(({ role }) => !role || currentRoles.includes(role));
  const title = sections.find((section) => section.page === page)?.label ?? '';

  return (
    <>
      <header className="top">
        <Brand />
        {version && (
          <button className="secondary" disabled={signingOut} onClick={() => void signOut(version)}>
            Выйти
          </button>
        )}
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
                <a className="primary" href="/auth/login">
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
        <div className="layout">
          <nav aria-label="Администрирование">
            {visible.map((section) => (
              <button
                key={section.page}
                aria-current={page === section.page ? 'page' : undefined}
                onClick={() => {
                  if (page === section.page) return;
                  setData(undefined);
                  setLoadError('');
                  setPage(section.page);
                }}
              >
                {section.label}
              </button>
            ))}
          </nav>
          <main className="content">
            <h1>{title}</h1>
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
            {(page === 'catalog' || page === 'configuration') && !data && !loadError && (
              <p role="status">Загружаем данные…</p>
            )}
            {page === 'directory' && currentRoles.includes('access-admin') && (
              <DirectoryView
                version={access.version}
                request={call}
                onSessionExpired={endSession}
              />
            )}
            {loadError && (
              <p className="warning" role="alert">
                {loadError}{' '}
                <button className="secondary" onClick={recheck}>
                  Обновить доступ
                </button>
              </p>
            )}
            {page === 'catalog' && data?.page === 'catalog' && (
              <CatalogView
                version={access.version}
                request={call}
                catalog={data.data}
                canCheck={currentRoles.includes('catalog-checker')}
                onCatalogChanged={refreshCatalog}
                onSessionExpired={endSession}
              />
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
            {page === 'configuration' && data?.page === 'configuration' && (
              <section className="panel">
                <h2>Настройки Admin API</h2>
                <dl>
                  <dt>Ревизия</dt>
                  <dd>{data.data.revision}</dd>
                </dl>
              </section>
            )}
          </main>
        </div>
      )}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
