import { googleDisplayPath } from '@shared/models/google-path';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TransferSnapshot } from '@shared/models/transfer-snapshot';
import type { WorkspaceRunner } from './useWorkspaceService';
import { formatSize } from '../i18n/format';

export interface TransferDetails {
  readonly current?: { path: string; bytes: bigint; size: bigint } | undefined;
  readonly error?: string | undefined;
  readonly canOverwrite?: boolean | undefined;
}

export const TransferQueue = ({
  transfers,
  run,
  details,
}: {
  readonly transfers: readonly TransferSnapshot[];
  readonly run: WorkspaceRunner;
  readonly details?: Readonly<Record<string, TransferDetails>>;
}) => {
  const { t, i18n } = useTranslation();
  const [applyToAll, setApplyToAll] = useState<Record<string, boolean>>({});
  const [targets, setTargets] = useState<Record<string, string>>({});
  const display = (path: string) => (path.startsWith('gdrive:/') ? googleDisplayPath(path) : path);
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 });
  return (
    <section className="transfer-queue">
      <h2>{t('queue.title')}</h2>
      {transfers.some((item) => ['completed', 'cancelled', 'failed'].includes(item.state)) ? (
        <button
          className="queue-clear"
          onClick={() => void run({ action: 'clear-transfer-history' })}
        >
          {t('queue.clearHistory')}
        </button>
      ) : null}
      {transfers.length === 0 ? (
        <span>{t('queue.empty')}</span>
      ) : (
        <div className="transfer-items">
          {transfers.map((item) => {
            const detail = details?.[item.id];
            return (
              <div
                className="transfer-item"
                key={item.id}
                data-testid={details ? 'web-transfer-row' : undefined}
                data-state={details && (item.state === 'queued' ? 'pending' : item.state)}
              >
                <div
                  title={`${item.sourcePath} → ${item.destinationPath}`}
                  className="transfer-item__path"
                >
                  {display(item.sourcePath)} → {display(item.destinationPath)}
                </div>
                <progress
                  aria-label={t('transfers.progress')}
                  max={100}
                  value={
                    item.state === 'completed'
                      ? 100
                      : item.totalBytes > 0n
                        ? Number((item.transferredBytes * 100n) / item.totalBytes)
                        : 0
                  }
                />
                <span>
                  {t(`transfers.states.${item.state}`)} ·{' '}
                  {t('formats.metrics', {
                    bytes: formatSize(item.transferredBytes, i18n.language),
                    total: formatSize(item.totalBytes, i18n.language),
                    speed: t('formats.speed', { size: formatSize(item.speed, i18n.language) }),
                    elapsed: number.format(item.elapsed),
                    remaining:
                      item.remaining === null
                        ? t('common.notAvailable')
                        : number.format(item.remaining),
                  })}
                </span>
                {detail?.current && item.state === 'running' && (
                  <div className="transfer-item__path">
                    {detail.current.path} · {formatSize(detail.current.bytes, i18n.language)} /{' '}
                    {formatSize(detail.current.size, i18n.language)}
                  </div>
                )}
                {detail?.error && <span role="alert">{detail.error}</span>}
                {item.errorKey ? <span role="alert">{t(item.errorKey)}</span> : null}
                {item.reviewReason ? (
                  <span role="status">{t(`recovery.${item.reviewReason}`)}</span>
                ) : null}
                {['running', 'queued'].includes(item.state) ? (
                  <button
                    data-testid={details ? 'web-transfer-cancel' : undefined}
                    onClick={() => void run({ action: 'cancel-transfer', id: item.id })}
                  >
                    {t('transfers.cancel')}
                  </button>
                ) : null}
                {['failed', 'cancelled'].includes(item.state) || item.reviewReason ? (
                  <>
                    {!item.reviewReason && !details ? (
                      <button
                        onClick={() =>
                          void run({ action: 'retry-transfer', id: item.id, resume: true })
                        }
                      >
                        {t('transfers.resume')}
                      </button>
                    ) : null}
                    <button
                      data-testid={details ? 'web-transfer-retry' : undefined}
                      onClick={() =>
                        void run({ action: 'retry-transfer', id: item.id, resume: false })
                      }
                    >
                      {t('transfers.restart')}
                    </button>
                  </>
                ) : null}
                {item.state === 'requiring-review' && item.conflictPath ? (
                  <div
                    className="transfer-conflict"
                    role="alertdialog"
                    aria-label={t('transfers.conflictTitle')}
                    data-testid={details ? 'web-conflict' : undefined}
                  >
                    <strong>{t('transfers.conflictTitle')}</strong>
                    <span>
                      {t('transfers.conflictSource', {
                        path: display(item.conflictSourcePath ?? item.sourcePath),
                      })}
                    </span>
                    <span>
                      {t('transfers.conflictDestination', { path: display(item.conflictPath) })}
                    </span>
                    {item.conflictCandidates?.length ? (
                      <label>
                        {t('google.chooseTarget')}
                        <select
                          value={targets[item.id] ?? ''}
                          onChange={(event) =>
                            setTargets((current) => ({ ...current, [item.id]: event.target.value }))
                          }
                        >
                          <option value="" disabled>
                            —
                          </option>
                          {item.conflictCandidates.map((candidate) => (
                            <option
                              key={candidate.path}
                              value={candidate.path}
                              disabled={!candidate.writable}
                            >
                              {candidate.name} · ID:{' '}
                              {candidate.path.split('/').at(-1)?.split('~')[0]}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        data-testid={details ? 'web-conflict-all' : undefined}
                        checked={applyToAll[item.id] ?? false}
                        onChange={(event) =>
                          setApplyToAll((current) => ({
                            ...current,
                            [item.id]: event.currentTarget.checked,
                          }))
                        }
                      />
                      <span>{t('transfers.applyToAll')}</span>
                    </label>
                    {(['overwrite', 'skip', 'rename'] as const).map((policy) => (
                      <button
                        key={policy}
                        data-testid={
                          details
                            ? 'web-conflict-' + (policy === 'overwrite' ? 'replace' : policy)
                            : undefined
                        }
                        disabled={
                          policy === 'overwrite' &&
                          (detail?.canOverwrite === false ||
                            (!!item.conflictCandidates?.length &&
                              !item.conflictCandidates.some(
                                (candidate) =>
                                  candidate.path === targets[item.id] && candidate.writable,
                              )))
                        }
                        onClick={() =>
                          void run({
                            action: 'resolve-conflict',
                            id: item.id,
                            policy,
                            applyToAll: applyToAll[item.id] ?? false,
                            ...(policy === 'overwrite' && item.conflictCandidates?.length
                              ? { targetPath: targets[item.id] }
                              : {}),
                          })
                        }
                      >
                        {t(`transfers.policies.${policy}`)}
                      </button>
                    ))}
                    <button
                      data-testid={details ? 'web-transfer-cancel' : undefined}
                      onClick={() => void run({ action: 'cancel-transfer', id: item.id })}
                    >
                      {t('transfers.cancel')}
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
