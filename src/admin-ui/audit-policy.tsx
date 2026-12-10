import { useState, type FormEvent } from 'react';
import {
  enterpriseSessionListSchema,
  fileAuditActionSchema,
  fileAuditConfigurationSchema,
  fileAuditOutcomeSchema,
  updateFileAuditPolicySchema,
  type FileAuditConfiguration,
} from '../shared/enterprise-operations';
import { adminPaths } from './api-contract';
import { fileActionLabels, outcomeLabels } from './audit';
import { operationError, useOperationData, type OperationViewProps } from './operation-data';
import { RequestError } from './request';
import { WebAuditStatus } from './sessions';

function FileAuditPolicyForm({
  props,
  value,
  refresh,
  onSaved,
}: {
  props: OperationViewProps;
  value: FileAuditConfiguration;
  refresh: () => void;
  onSaved: (value: FileAuditConfiguration) => void;
}) {
  const { request, version, onSessionExpired } = props;
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const parsed = updateFileAuditPolicySchema.safeParse({
      revision: value.revision,
      fileAudit: {
        enabled: form.has('enabled'),
        actions: form.getAll('actions'),
        outcomes: form.getAll('outcomes'),
        retentionDays: Number(form.get('retentionDays')),
      },
    });
    if (!parsed.success) {
      setProblem(
        'Укажите срок от 1 до 3650 дней. Для включённого аудита выберите хотя бы одно действие и результат.',
      );
      return;
    }
    setProblem('');
    setSaving(true);
    try {
      onSaved(
        await request(adminPaths.auditPolicy, fileAuditConfigurationSchema, {
          version,
          method: 'PUT',
          body: parsed.data,
        }),
      );
    } catch (error) {
      setProblem(
        error instanceof RequestError && error.status === 409
          ? 'Политику уже изменили. Обновите данные и повторите изменение.'
          : operationError(error, 'Не удалось сохранить политику аудита.', onSessionExpired),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="catalog-form" onSubmit={(event) => void save(event)}>
      <fieldset disabled={saving}>
        <p>
          Ревизия политики <strong>{value.revision}</strong>
        </p>
        <label className="catalog-option">
          <input type="checkbox" name="enabled" defaultChecked={value.fileAudit.enabled} />
          Аудит файловых операций включён
        </label>
        <div className="operation-policy-options" role="group" aria-labelledby="file-audit-actions">
          <strong id="file-audit-actions">Действия</strong>
          {fileAuditActionSchema.options.map((action) => (
            <label key={action} className="catalog-option">
              <input
                type="checkbox"
                name="actions"
                value={action}
                defaultChecked={value.fileAudit.actions.includes(action)}
              />
              {fileActionLabels[action]}
            </label>
          ))}
        </div>
        <div
          className="operation-policy-options"
          role="group"
          aria-labelledby="file-audit-outcomes"
        >
          <strong id="file-audit-outcomes">Исходы</strong>
          {fileAuditOutcomeSchema.options.map((outcome) => (
            <label key={outcome} className="catalog-option">
              <input
                type="checkbox"
                name="outcomes"
                value={outcome}
                defaultChecked={value.fileAudit.outcomes.includes(outcome)}
              />
              {outcomeLabels[outcome]}
            </label>
          ))}
        </div>
        <label className="catalog-field">
          Срок хранения в днях
          <input
            type="number"
            name="retentionDays"
            min={1}
            max={3650}
            step={1}
            required
            defaultValue={value.fileAudit.retentionDays}
          />
        </label>
        {problem && (
          <p className="warning" role="alert">
            {problem}
          </p>
        )}
        <div className="catalog-actions">
          <button type="submit" className="primary">
            Сохранить политику
          </button>
          <button type="button" className="secondary" onClick={refresh}>
            Обновить политику
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function PolicyDelivery({ props, revision }: { props: OperationViewProps; revision: number }) {
  const { result } = useOperationData(
    props,
    adminPaths.sessions,
    enterpriseSessionListSchema,
    10_000,
  );
  const items =
    result.kind === 'ready'
      ? result.value.items.filter(
          (item) => !item.closedAt && Date.parse(item.leaseUntil) > Date.now(),
        )
      : [];
  return (
    <section className="panel" aria-labelledby="policy-application">
      <h2 id="policy-application">Применение в Web</h2>
      {result.kind === 'loading' && <p role="status">Проверяем состояние шлюза…</p>}
      {result.kind === 'error' && (
        <p className="warning" role="alert">
          {result.message}
        </p>
      )}
      {result.kind === 'ready' && !items.length && (
        <p className="empty">Нет активных корпоративных сеансов для проверки.</p>
      )}
      {!!items.length && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Сеанс</th>
                <th>Применённая политика</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td>
                    <code>{item.id}</code>
                  </td>
                  <td>
                    <WebAuditStatus session={item} />
                    {item.fileAuditRevision !== undefined && item.fileAuditRevision < revision && (
                      <div>Ожидаем применения ревизии {revision}.</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AuditPolicyView(props: OperationViewProps) {
  const [notice, setNotice] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const { result, refresh, replace } = useOperationData(
    props,
    adminPaths.auditPolicy,
    fileAuditConfigurationSchema,
  );
  return (
    <>
      <section className="panel" aria-labelledby="audit-policy">
        <h2 id="audit-policy">Политика файлового аудита</h2>
        <p>Настройки применяются к корпоративным файловым операциям.</p>
        {result.kind === 'loading' && <p role="status">Загружаем политику…</p>}
        {result.kind === 'error' && (
          <p className="warning" role="alert">
            {result.message}{' '}
            <button className="secondary" type="button" onClick={refresh}>
              Повторить
            </button>
          </p>
        )}
        {result.kind === 'ready' && (
          <FileAuditPolicyForm
            key={result.value.revision + ':' + editorRevision}
            props={props}
            value={result.value}
            refresh={() => {
              setNotice(false);
              setEditorRevision((value) => value + 1);
              refresh();
            }}
            onSaved={(value) => {
              replace(value);
              setNotice(true);
            }}
          />
        )}
        {notice && <p role="status">Политика сохранена.</p>}
      </section>
      {result.kind === 'ready' && <PolicyDelivery props={props} revision={result.value.revision} />}
    </>
  );
}
