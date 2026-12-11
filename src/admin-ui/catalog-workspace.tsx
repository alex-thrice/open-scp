import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { Icon } from '../renderer/src/components/Icon';
import { adminPaths, catalogSchema } from './api-contract';
import { CatalogAccessPanel, type CatalogSelection } from './catalog-access-panel';
import { CatalogView } from './catalog';
import { call, RequestError } from './request';

type Catalog = z.infer<typeof catalogSchema>;
type WorkspaceMode = 'tree' | 'credentials' | 'hidden';

interface CatalogWorkspaceProps {
  mode: WorkspaceMode;
  version: string;
  canManage: boolean;
  canAssign: boolean;
  canCheck: boolean;
  onSessionExpired: () => void;
}

const emptyCatalog: Catalog = { folders: [], connections: [] };
const compactWorkspace = '(max-width: 720px)';

export function CatalogWorkspace({
  mode,
  version,
  canManage,
  canAssign,
  canCheck,
  onSessionExpired,
}: CatalogWorkspaceProps) {
  const [data, setData] = useState<{ catalog: Catalog; targets: Catalog }>();
  const [revision, setRevision] = useState(0);
  const [credentialRevision, setCredentialRevision] = useState(0);
  const [failure, setFailure] = useState('');
  const [selection, setSelection] = useState<CatalogSelection>();
  const [rightsPreference, setRightsPreference] = useState<boolean>();
  const [compact, setCompact] = useState(() => matchMedia(compactWorkspace).matches);
  const [rightsPending, setRightsPending] = useState(false);
  const rightsVisible = canAssign && (rightsPreference ?? !compact);
  const treeVisible = mode === 'tree';
  const toggle = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const refreshCredentials = useCallback(() => {
    setCredentialRevision((value) => value + 1);
    refresh();
  }, [refresh]);

  useEffect(() => {
    const media = matchMedia(compactWorkspace);
    const update = () => setCompact(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!treeVisible) return;
    const controller = new AbortController();
    const options = { version, signal: controller.signal };
    void Promise.all([
      canManage ? call(adminPaths.catalog, catalogSchema, options) : emptyCatalog,
      canAssign ? call(adminPaths.accessTargets, catalogSchema, options) : emptyCatalog,
    ]).then(
      ([catalog, targets]) => {
        if (controller.signal.aborted) return;
        // Для выдачи прав доступны все ресурсы. Параметры подключения видны в пределах каталога пользователя.
        setData({ catalog, targets });
        setFailure('');
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof RequestError && error.status === 401) onSessionExpired();
        else setFailure('Не удалось загрузить каталог. Повторите попытку.');
      },
    );
    return () => controller.abort();
  }, [canAssign, canManage, onSessionExpired, revision, treeVisible, version]);

  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (rightsVisible && compact ? back : toggle).current?.focus();
  }, [compact, rightsVisible]);

  const catalog = data?.catalog ?? emptyCatalog;
  const targets = data?.targets ?? emptyCatalog;
  const editableConnections = new Map(catalog.connections.map((item) => [item.id, item]));
  const treeCatalog =
    canAssign && data
      ? {
          folders: targets.folders,
          connections: targets.connections.map((item) => {
            const details = editableConnections.get(item.id);
            return details ? { ...details, folderId: item.folderId } : item;
          }),
        }
      : catalog;
  const manageableIds =
    canAssign && canManage
      ? new Set([...catalog.folders, ...catalog.connections].map((item) => item.id))
      : undefined;
  const resource =
    selection?.kind === 'folder'
      ? treeCatalog.folders.find((item) => item.id === selection.id)
      : (treeCatalog.connections.find((item) => item.id === selection?.id) ??
        treeCatalog.folders.find((item) => item.id === selection?.id));
  const selected = resource ?? treeCatalog.folders[0] ?? treeCatalog.connections[0];
  let current: CatalogSelection | undefined;
  if (selected) {
    if ('folderId' in selected) {
      const folderName = treeCatalog.folders.find((item) => item.id === selected.folderId)?.name;
      current = {
        kind: 'connection',
        id: selected.id,
        name: selected.name,
        folderId: selected.folderId,
        ...(folderName === undefined ? {} : { folderName }),
        ...(selected.inheritPermissions === undefined
          ? {}
          : { canInherit: selected.inheritPermissions }),
      };
    } else {
      current = { kind: 'folder', id: selected.id, name: selected.name };
    }
  }
  const toggleRights = () => {
    moveFocus.current = true;
    setRightsPreference(!rightsVisible);
  };
  const toggleLabel = rightsVisible ? 'Скрыть панель прав' : 'Показать панель прав';

  return (
    <>
      <div hidden={!treeVisible}>
        {failure && (
          <div className="warning" role="alert">
            {failure}{' '}
            <button type="button" className="secondary" onClick={refresh}>
              Повторить
            </button>
          </div>
        )}
        {!data && !failure && <p role="status">Загружаем каталог…</p>}
        {data && (
          <div className="admin-workspace" data-rights={rightsVisible}>
            <div className="admin-workspace-tree">
              <CatalogView
                version={version}
                request={call}
                view="tree"
                catalog={treeCatalog}
                canManageCatalog={canManage}
                {...(manageableIds ? { manageableIds } : {})}
                canCheck={canManage && canCheck}
                credentialRefresh={credentialRevision}
                {...(current ? { selection: current } : {})}
                onSelectionChange={setSelection}
                showRights={rightsVisible}
                rightsToggle={
                  canAssign && (
                    <button
                      ref={toggle}
                      className="secondary catalog-rights-toggle"
                      type="button"
                      aria-expanded={rightsVisible}
                      aria-controls="catalog-access-panel"
                      aria-label={toggleLabel}
                      title={
                        rightsPending
                          ? `${toggleLabel} · Есть несохранённые изменения`
                          : toggleLabel
                      }
                      data-pending={rightsPending}
                      onClick={toggleRights}
                    >
                      <Icon name="PanelsTopLeft" />
                      Права
                    </button>
                  )
                }
                onCatalogChanged={refresh}
                onSessionExpired={onSessionExpired}
              />
            </div>
            {canAssign && (
              <CatalogAccessPanel
                version={version}
                request={call}
                selection={current}
                active={treeVisible && rightsVisible}
                onSelectFolder={(id) => {
                  const folder = treeCatalog.folders.find((item) => item.id === id);
                  if (folder) setSelection({ kind: 'folder', ...folder });
                }}
                onSessionExpired={onSessionExpired}
                onPendingChange={setRightsPending}
              >
                <button
                  type="button"
                  className="admin-icon-button admin-rights-back"
                  aria-label="К каталогу"
                  title="К каталогу"
                  ref={back}
                  onClick={toggleRights}
                >
                  <Icon name="ChevronDown" />
                </button>
              </CatalogAccessPanel>
            )}
          </div>
        )}
      </div>
      {mode === 'credentials' && (
        <CatalogView
          version={version}
          request={call}
          view="credentials"
          catalog={catalog}
          canCheck={false}
          credentialRefresh={credentialRevision}
          onCredentialsChanged={refreshCredentials}
          onCatalogChanged={refresh}
          onSessionExpired={onSessionExpired}
        />
      )}
    </>
  );
}
