import { useState } from 'react';
import { z } from 'zod';
import {
  enterpriseSessionListSchema,
  type SessionCloseReason,
} from '../shared/enterprise-operations';
import { adminPaths } from './api-contract';
import { date, operationError, useOperationData, type OperationViewProps } from './operation-data';
import { RequestError } from './request';

type Session = z.infer<typeof enterpriseSessionListSchema>['items'][number];
type Filter = 'active' | 'closed' | 'all';
const terminateAck = z.object({ requested: z.literal(true) });

const reasonLabel: Record<SessionCloseReason, string> = {
  closed: 'Сеанс закрыт',
  revoked: 'Доступ отозван',
  expired: 'Срок проверки истёк',
  logout: 'Выход пользователя',
  manual: 'Завершён администратором',
  lost: 'Связь со шлюзом потеряна',
};

export function WebAuditStatus({ session }: { session: Session }) {
  return (
    <>
      {session.fileAuditRevision !== undefined
        ? 'Применена ревизия ' + session.fileAuditRevision
        : 'Ревизия неизвестна'}
      {session.fileAuditAvailable === false && (
        <div className="warning">Шлюз сообщил об ошибке аудита.</div>
      )}
      {!!session.fileAuditLost && <div>Потеряно событий: {session.fileAuditLost}</div>}
    </>
  );
}

export function SessionsView(props: OperationViewProps) {
  const { request, version, onSessionExpired } = props;
  const { result, refresh } = useOperationData(
    props,
    adminPaths.sessions,
    enterpriseSessionListSchema,
    5_000,
  );
  const [filter, setFilter] = useState<Filter>('active');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Session>();
  const [submitting, setSubmitting] = useState(false);
  const [requested, setRequested] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const items =
    result.kind === 'ready'
      ? result.value.items.filter((item) => {
          const inactive = !!item.closedAt || Date.parse(item.leaseUntil) <= Date.now();
          const matchesStatus =
            filter === 'all' ||
            (filter === 'closed' ? inactive : !inactive || requested.has(item.id));
          return (
            matchesStatus &&
            [item.id, item.subject, item.connectionId].some((value) =>
              value.toLocaleLowerCase().includes(term),
            )
          );
        })
      : [];

  const terminate = async () => {
    if (!selected || submitting) return;
    setSubmitting(true);
    setProblem('');
    const { id } = selected;
    try {
      await request(
        adminPaths.sessions + '/' + encodeURIComponent(id) + '/terminate',
        terminateAck,
        {
          version,
          method: 'POST',
        },
      );
      setRequested((items) => new Set([...items, id]));
      setSelected(undefined);
      refresh();
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        setProblem('Сеанс уже недоступен. Список обновлён.');
        refresh();
      } else {
        setProblem(
          operationError(error, 'Не удалось запросить завершение сеанса.', onSessionExpired),
        );
      }
      setSelected(undefined);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="operational-sessions">
      <div className="catalog-actions catalog-toolbar">
        <h2 id="operational-sessions">Корпоративные сеансы</h2>
        <button className="secondary" type="button" onClick={refresh}>
          Обновить
        </button>
      </div>
      <div className="operation-filters">
        <label className="catalog-field">
          Показывать
          <select
            value={filter}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setFilter(value === 'closed' || value === 'all' ? value : 'active');
            }}
          >
            <option value="active">Активные</option>
            <option value="closed">Завершённые и истекшие</option>
            <option value="all">Все последние сеансы</option>
          </select>
        </label>
        <label className="catalog-field">
          Поиск по ID пользователя, подключения или сеанса
          <input value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
        </label>
      </div>
      {selected && (
        <div className="warning">
          <p>
            Завершить сеанс пользователя <code>{selected.subject}</code>? Открытый терминал и
            передачи этого сеанса будут остановлены.
          </p>
          <div className="catalog-actions">
            <button
              type="button"
              className="danger"
              disabled={submitting}
              onClick={() => void terminate()}
            >
              Подтвердить завершение
            </button>
            <button
              type="button"
              className="secondary"
              disabled={submitting}
              onClick={() => setSelected(undefined)}
            >
              Отмена
            </button>
          </div>
        </div>
      )}
      {problem && (
        <p role="alert" className="warning">
          {problem}
        </p>
      )}
      {result.kind === 'loading' && <p role="status">Загружаем сеансы…</p>}
      {result.kind === 'error' && (
        <p role="alert" className="warning">
          {result.message}
        </p>
      )}
      {result.kind === 'ready' && !items.length && (
        <p className="empty">Сеансов по этим условиям нет.</p>
      )}
      {!!items.length && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Пользователь и сеанс</th>
                <th>Подключение</th>
                <th>Начало</th>
                <th>Последняя проверка</th>
                <th>Терминал и передачи</th>
                <th>Аудит файлов</th>
                <th>Состояние</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const expired = Date.parse(item.leaseUntil) <= Date.now();
                const pending = item.closeRequestedAt !== null || requested.has(item.id);
                return (
                  <tr key={item.id}>
                    <td>
                      <code>{item.subject}</code>
                      <br />
                      <small>
                        <code>{item.id}</code>
                      </small>
                    </td>
                    <td>
                      <code>{item.connectionId}</code>
                    </td>
                    <td>{date(item.startedAt)}</td>
                    <td>{date(item.checkedAt)}</td>
                    <td>
                      {item.terminalOpen ? 'Терминал открыт' : 'Терминал закрыт'}
                      <br />
                      Передач: {item.transferCount}
                    </td>
                    <td>
                      <WebAuditStatus session={item} />
                    </td>
                    <td>
                      {item.closedAt ? (
                        <>
                          <strong>
                            {item.closeReason ? reasonLabel[item.closeReason] : 'Сеанс закрыт'}
                          </strong>
                          <br />
                          {date(item.closedAt)}
                        </>
                      ) : expired ? (
                        'Срок проверки истёк. Подтверждение закрытия ещё не получено.'
                      ) : pending ? (
                        <span role="status">
                          Запрошено завершение. Ожидаем подтверждение шлюза.
                        </span>
                      ) : (
                        <>
                          <span>Активен</span>
                          <br />
                          <button
                            type="button"
                            className="danger"
                            aria-label={'Завершить сеанс ' + item.id}
                            disabled={submitting}
                            onClick={() => {
                              setProblem('');
                              setSelected(item);
                            }}
                          >
                            Завершить
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
