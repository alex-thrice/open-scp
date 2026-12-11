import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { EnterpriseCatalog } from '@shared/enterprise-catalog';
import { Icon } from '@renderer/components/Icon';
import { protocolIcon, protocolName } from '@renderer/components/workspace-layout';
import type { CatalogStatus } from './enterprise';

export interface EnterpriseLibraryControls {
  status: CatalogStatus;
  connecting: boolean;
  problem: string;
  onConnect: (id: string, name: string) => void;
  onRefresh: () => void;
}

type CorporateProfile = EnterpriseCatalog['connections'][number];

function CorporateProfiles({
  catalog,
  search,
  connecting,
  onConnect,
}: {
  catalog: EnterpriseCatalog;
  search: string;
  connecting: boolean;
  onConnect: EnterpriseLibraryControls['onConnect'];
}) {
  const { t } = useTranslation();
  const groups = new Map(
    catalog.folders.map((folder) => [folder.id, { folder, items: [] as CorporateProfile[] }]),
  );
  const root: CorporateProfile[] = [];
  for (const profile of catalog.connections) {
    const group = profile.folderId ? groups.get(profile.folderId) : undefined;
    if (
      search &&
      ![profile.name, group?.folder.name].some((text) => text?.toLocaleLowerCase().includes(search))
    )
      continue;
    (group?.items ?? root).push(profile);
  }
  const visible = [...groups.values()].filter(
    ({ folder, items }) =>
      !search || items.length || folder.name.toLocaleLowerCase().includes(search),
  );
  const rows = (items: readonly CorporateProfile[]) =>
    items.map((item) => (
      <div className="profile-row" key={item.id}>
        <span className="source-icon" data-kind={item.kind}>
          <Icon name={protocolIcon(item.kind)} />
        </span>
        <span className="profile-name">
          <strong>{item.name}</strong>
        </span>
        <span className="protocol-label">{protocolName(item.kind)}</span>
        <button
          className="profile-connect"
          disabled={connecting}
          onClick={() => onConnect(item.id, item.name)}
          aria-label={t('web.enterpriseConnect', { name: item.name })}
        >
          <Icon name="Plug" />
          {t('connections.submitPassword')}
        </button>
      </div>
    ));
  return (
    <div className="web-enterprise-profiles">
      {visible.map(({ folder, items }) => (
        <details className="profile-group" open key={folder.id}>
          <summary>
            <Icon name="Folder" />
            <span>{folder.name}</span>
            <small>{items.length}</small>
          </summary>
          {items.length ? rows(items) : <p className="muted">{t('ui.emptyFolder')}</p>}
        </details>
      ))}
      {rows(root)}
      {!visible.length && !root.length && (
        <p role="status">{t(search ? 'ui.noResults' : 'web.enterpriseEmpty')}</p>
      )}
    </div>
  );
}

export function CorporateConnections({
  corporate,
  search,
  disabled = false,
  showRefresh = true,
}: {
  corporate: EnterpriseLibraryControls;
  search: string;
  disabled?: boolean;
  showRefresh?: boolean;
}) {
  const { t } = useTranslation();
  const title = useId();
  return (
    <section className="web-enterprise-root" aria-labelledby={title}>
      <div className="web-enterprise-heading">
        <h3 id={title}>{t('web.enterpriseRoot')}</h3>
        {(showRefresh || corporate.status.kind === 'unavailable') && (
          <button
            type="button"
            disabled={disabled || corporate.status.kind === 'loading' || corporate.connecting}
            onClick={corporate.onRefresh}
          >
            <Icon name="RefreshCw" />
            {t('web.enterpriseRefresh')}
          </button>
        )}
      </div>
      {corporate.status.kind === 'loading' && <p role="status">{t('web.enterpriseLoading')}</p>}
      {corporate.status.kind === 'unavailable' && (
        <p className="inline-error" role="alert">
          {t('web.enterpriseUnavailable')}
        </p>
      )}
      {corporate.problem && (
        <p className="inline-error" role="alert">
          {t(corporate.problem)}
        </p>
      )}
      {corporate.connecting && <p role="status">{t('web.enterpriseConnecting')}</p>}
      {corporate.status.kind === 'ready' && (
        <CorporateProfiles
          catalog={corporate.status.catalog}
          search={search.trim().toLocaleLowerCase()}
          connecting={disabled || corporate.connecting}
          onConnect={corporate.onConnect}
        />
      )}
    </section>
  );
}
