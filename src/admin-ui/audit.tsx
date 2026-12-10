import { useState, type FormEvent } from 'react';
import {
  accessAuditActionSchema,
  accessAuditListSchema,
  auditFilterSchema,
  fileAuditActionSchema,
  fileAuditListSchema,
  fileAuditOutcomeSchema,
  type AccessAuditEvent,
  type FileAuditAction,
  type FileAuditEvent,
} from '../shared/enterprise-operations';
import { adminPaths } from './api-contract';
import { date, useOperationData, type OperationViewProps } from './operation-data';

export const fileActionLabels: Record<FileAuditAction, string> = {
  upload: 'Загрузка на сервер',
  download: 'Скачивание',
  rename: 'Переименование',
  move: 'Перемещение',
  copy: 'Копирование',
  delete: 'Удаление',
  mkdir: 'Создание папки',
  overwrite: 'Перезапись',
  list: 'Просмотр списка',
};
const accessActionLabels = {
  login: 'Вход',
  logout: 'Выход',
  connect: 'Подключение',
  disconnect: 'Закрытие подключения',
  access_denied: 'Отказ в доступе',
  catalog_change: 'Изменение каталога',
  assignment_change: 'Изменение назначения',
  policy_change: 'Изменение политики',
  terminate_session: 'Запрос завершения сеанса',
  audit_read: 'Чтение журнала',
  directory_change: 'Изменение каталога пользователей',
} satisfies Record<AccessAuditEvent['action'], string>;

export const outcomeLabels = {
  success: 'Успех',
  denied: 'Отказ',
  error: 'Ошибка',
  cancelled: 'Отмена',
};
const sideLabels = { both: 'Обе стороны', source: 'Источник', destination: 'Назначение' };
const field = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const timeFilter = (value: string) => {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
};

interface AuditRecords {
  items: (AccessAuditEvent | FileAuditEvent)[];
}
type AuditScope = 'access' | 'file';

function AuditRow({ item }: { item: AccessAuditEvent | FileAuditEvent }) {
  if ('eventId' in item) {
    return (
      <tr>
        <td>
          {date(item.occurredAt)}
          <br />
          <small>Ревизия {item.policyRevision}</small>
        </td>
        <td>
          <code>{item.user.sub}</code>
          <br />
          <small>{item.user.iss}</small>
        </td>
        <td>
          {fileActionLabels[item.action]}
          <br />
          {sideLabels[item.side]}
        </td>
        <td>
          <code>{item.connectionId}</code>
          <br />
          <small>
            Сеанс <code>{item.sessionId}</code>
          </small>
        </td>
        <td className="audit-event-path">
          {item.sourcePath !== undefined && (
            <div>
              Из <code>{item.sourcePath}</code>
            </div>
          )}
          {item.targetPath !== undefined && (
            <div>
              В <code>{item.targetPath}</code>
            </div>
          )}
          {item.sourcePath === undefined && item.targetPath === undefined && '—'}
        </td>
        <td>
          {item.sizeBytes === null
            ? '—'
            : new Intl.NumberFormat('ru-RU').format(item.sizeBytes) + ' Б'}
        </td>
        <td>
          {outcomeLabels[item.outcome]}
          {item.errorCode && (
            <>
              <br />
              <code>{item.errorCode}</code>
            </>
          )}
        </td>
        <td>
          <div>
            Операция <code>{item.operationId}</code>
          </div>
          <div>
            Событие <code>{item.eventId}</code>
          </div>
        </td>
      </tr>
    );
  }
  return (
    <tr>
      <td>{date(item.occurredAt)}</td>
      <td>
        <code>{item.subject ?? '—'}</code>
        <br />
        <small>{item.issuer}</small>
      </td>
      <td>{accessActionLabels[item.action]}</td>
      <td>
        <code>{item.targetId ?? '—'}</code>
      </td>
      <td>
        {outcomeLabels[item.outcome]}
        {item.reason && (
          <>
            <br />
            <code>{item.reason}</code>
          </>
        )}
      </td>
      <td>
        <code>{item.requestId}</code>
      </td>
    </tr>
  );
}

export function AuditView({ scope, ...props }: OperationViewProps & { scope: AuditScope }) {
  const file = scope === 'file';
  const base = file ? adminPaths.fileAudit : adminPaths.accessAudit;
  const [query, setQuery] = useState('limit=50');
  const [problem, setProblem] = useState('');
  const { result, refresh } = useOperationData<AuditRecords>(
    props,
    base + '?' + query,
    file ? fileAuditListSchema : accessAuditListSchema,
  );
  const items = result.kind === 'ready' ? result.value.items : [];
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = auditFilterSchema.safeParse({
      from: timeFilter(field(form, 'from')),
      until: timeFilter(field(form, 'until')),
      subject: field(form, 'subject') || undefined,
      connectionId: field(form, 'connectionId') || undefined,
      action: field(form, 'action') || undefined,
      outcome: field(form, 'outcome') || undefined,
      operationId: field(form, 'operationId') || undefined,
      limit: Number(field(form, 'limit')),
    });
    if (!parsed.success) {
      setProblem('Проверьте даты, формат идентификаторов и число записей от 1 до 200.');
      return;
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) params.set(key, String(value));
    }
    setProblem('');
    if (params.toString() === query) refresh();
    else setQuery(params.toString());
  };

  return (
    <section className="panel" aria-labelledby="audit-history">
      <h2 id="audit-history">{file ? 'Файловые операции' : 'Входы, подключения и изменения'}</h2>
      <form className="operation-filters" onSubmit={submit}>
        <label className="catalog-field">
          Начало периода <input type="datetime-local" name="from" />
        </label>
        <label className="catalog-field">
          Конец периода <input type="datetime-local" name="until" />
        </label>
        <label className="catalog-field">
          ID пользователя <input name="subject" maxLength={512} />
        </label>
        <label className="catalog-field">
          {file ? 'ID подключения' : 'ID объекта'} <input name="connectionId" maxLength={36} />
        </label>
        <label className="catalog-field">
          Действие
          <select name="action">
            <option value="">Все действия</option>
            {file
              ? fileAuditActionSchema.options.map((action) => (
                  <option key={action} value={action}>
                    {fileActionLabels[action]}
                  </option>
                ))
              : accessAuditActionSchema.options.map((action) => (
                  <option key={action} value={action}>
                    {accessActionLabels[action]}
                  </option>
                ))}
          </select>
        </label>
        <label className="catalog-field">
          Результат
          <select name="outcome">
            <option value="">Все результаты</option>
            {(file
              ? fileAuditOutcomeSchema.options
              : (['success', 'denied', 'error'] as const)
            ).map((outcome) => (
              <option key={outcome} value={outcome}>
                {outcomeLabels[outcome]}
              </option>
            ))}
          </select>
        </label>
        {file && (
          <label className="catalog-field">
            ID операции <input name="operationId" maxLength={36} />
          </label>
        )}
        <label className="catalog-field">
          Число записей{' '}
          <input type="number" name="limit" min={1} max={200} required defaultValue={50} />
        </label>
        <div className="catalog-actions">
          <button type="submit" className="primary">
            Показать записи
          </button>
        </div>
      </form>
      {problem && (
        <p className="warning" role="alert">
          {problem}
        </p>
      )}
      {result.kind === 'loading' && <p role="status">Загружаем журнал…</p>}
      {result.kind === 'error' && (
        <p className="warning" role="alert">
          {result.message}
        </p>
      )}
      {result.kind === 'ready' && !items.length && (
        <p className="empty">Записей по этим условиям нет.</p>
      )}
      {!!items.length && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Время</th>
                <th>Пользователь</th>
                <th>Действие</th>
                <th>{file ? 'Подключение' : 'Объект'}</th>
                {file && (
                  <>
                    <th>Корпоративные пути</th>
                    <th>Размер</th>
                  </>
                )}
                <th>Результат</th>
                <th>{file ? 'Идентификаторы' : 'Запрос'}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <AuditRow key={'eventId' in item ? item.eventId : item.id} item={item} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
