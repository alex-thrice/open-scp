import { useEffect, useState, type FormEvent } from 'react';
import { z } from 'zod';
import {
  catalogAssignmentInputSchema,
  catalogAssignmentSchema,
  catalogAssignmentsSchema,
  catalogEffectiveRequestSchema,
  catalogEffectiveSchema,
  type CatalogAssignment,
  type CatalogAssignmentInput,
  type CatalogEffective,
  type CatalogPermission,
  type CatalogTargetRef,
} from '../shared/admin-access';
import { adminPaths, catalogSchema } from './api-contract';
import { RequestError, type AdminRequest } from './request';

type Targets = z.infer<typeof catalogSchema>;
type TargetType = 'folder' | 'connection';

interface AccessRequest {
  version: string;
  request: AdminRequest;
  onSessionExpired: () => void;
}

export const permissionLabels: Record<CatalogPermission, string> = {
  read: 'Чтение',
  edit: 'Редактирование',
  delete: 'Удаление',
};
const permissions = Object.keys(permissionLabels) as CatalogPermission[];

export const subjectTypeLabel = { user: 'Пользователь', group: 'Группа' };

export const assignmentFailureMessage = (error: unknown) => {
  if (error instanceof RequestError) {
    if (error.status === 403) return 'У вас нет права управлять назначениями.';
    if (error.status === 404)
      return 'Пользователь, группа, ресурс или назначение больше не доступны.';
    if (error.status === 409) return 'Назначение конфликтует с текущими данными. Обновите список.';
    if (error.status === 400) return 'Проверьте внешний ID, ресурс, права и время назначения.';
  }
  return 'Не удалось получить или сохранить данные о правах. Повторите попытку.';
};

const isUnauthorized = (error: unknown) => error instanceof RequestError && error.status === 401;

const targetName = (targets: Targets, target: CatalogTargetRef) => {
  const { folderId, connectionId } = target;
  if (folderId !== null) {
    return (
      'Папка · ' + (targets.folders.find((folder) => folder.id === folderId)?.name ?? folderId)
    );
  }
  return (
    'Подключение · ' +
    (targets.connections.find((item) => item.id === connectionId)?.name ?? connectionId)
  );
};

const asField = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const targetFrom = (form: FormData): CatalogTargetRef => {
  const id = asField(form, 'targetId') || null;
  return asField(form, 'targetType') === 'folder'
    ? { folderId: id, connectionId: null }
    : { folderId: null, connectionId: id };
};
export const localDateTime = (iso: string | null | undefined) => {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, -1);
};
export const isoDateTime = (local: string, original?: string | null) => {
  if (local === '') return null;
  const date = new Date(local);
  if (original && Date.parse(localDateTime(original)) === date.getTime()) return original;
  return Number.isNaN(date.getTime()) ? local : date.toISOString();
};
export const displayTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('ru-RU') : '—';

function TargetFields({ current, targets }: { current?: CatalogTargetRef; targets: Targets }) {
  const initialType =
    current?.connectionId || (!current && !targets.folders.length) ? 'connection' : 'folder';
  const [type, setType] = useState<TargetType>(initialType);
  const items = type === 'folder' ? targets.folders : targets.connections;
  const initialId = type === 'folder' ? current?.folderId : current?.connectionId;
  return (
    <>
      <label className="catalog-field">
        Тип ресурса
        <select
          name="targetType"
          value={type}
          onChange={(event) => {
            setType(event.currentTarget.value === 'folder' ? 'folder' : 'connection');
          }}
        >
          <option value="folder">Папка</option>
          <option value="connection">Подключение</option>
        </select>
      </label>
      <label className="catalog-field">
        {type === 'folder' ? 'Папка' : 'Подключение'}
        <select name="targetId" key={type} defaultValue={initialId ?? ''} required>
          <option value="">{items.length ? 'Выберите ресурс' : 'Нет доступных ресурсов'}</option>
          {items.map((item) => (
            <option value={item.id} key={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

interface AssignmentEditorProps {
  current?: CatalogAssignment;
  targets: Targets;
  busy: boolean;
  onSave: (value: CatalogAssignmentInput) => void;
  onCancel: () => void;
}

function AssignmentEditor({ current, targets, busy, onSave, onCancel }: AssignmentEditorProps) {
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = catalogAssignmentInputSchema.safeParse({
      ...targetFrom(form),
      subjectType: asField(form, 'subjectType'),
      externalId: asField(form, 'externalId'),
      permissions: form.getAll('permissions'),
      validFrom: isoDateTime(asField(form, 'validFrom'), current?.validFrom),
      validUntil: isoDateTime(asField(form, 'validUntil'), current?.validUntil),
    });
    setInvalid(!parsed.success);
    if (parsed.success) onSave(parsed.data);
  };
  return (
    <section className="panel" aria-labelledby="assignment-editor-title">
      <h2 id="assignment-editor-title">
        {current ? 'Редактирование назначения' : 'Новое назначение'}
      </h2>
      <form className="catalog-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          <label className="catalog-field">
            Тип субъекта
            <select name="subjectType" defaultValue={current?.subjectType ?? 'user'}>
              <option value="user">Пользователь</option>
              <option value="group">Группа</option>
            </select>
          </label>
          <label className="catalog-field">
            Внешний ID
            <input
              name="externalId"
              defaultValue={current?.externalId ?? ''}
              maxLength={512}
              required
              aria-describedby="assignment-subject-hint"
            />
          </label>
          <p id="assignment-subject-hint" className="empty">
            Скопируйте внешний ID из карточки в разделе «Пользователи и группы».
          </p>
          <TargetFields targets={targets} {...(current && { current })} />
          <div className="access-options" role="group" aria-labelledby="permission-options">
            <strong id="permission-options">Права</strong>
            {permissions.map((permission) => (
              <label className="catalog-option" key={permission}>
                <input
                  type="checkbox"
                  name="permissions"
                  value={permission}
                  defaultChecked={current?.permissions.includes(permission) ?? false}
                />
                {permissionLabels[permission]}
              </label>
            ))}
          </div>
          <label className="catalog-field">
            Начало действия
            <input
              type="datetime-local"
              name="validFrom"
              step="0.001"
              defaultValue={localDateTime(current?.validFrom)}
            />
          </label>
          <label className="catalog-field">
            Окончание действия
            <input
              type="datetime-local"
              name="validUntil"
              step="0.001"
              defaultValue={localDateTime(current?.validUntil)}
            />
          </label>
          <p className="empty">Время местное. Пустая дата снимает ограничение с этой стороны.</p>
          {invalid && (
            <p className="warning" role="alert">
              Выберите хотя бы одно право. Если указаны обе даты, окончание должно быть позже
              начала.
            </p>
          )}
          <div className="catalog-actions">
            <button type="submit" className="primary">
              {current ? 'Сохранить назначение' : 'Создать назначение'}
            </button>
            <button type="button" className="secondary" onClick={onCancel}>
              Отмена
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function EffectiveAccess({
  targets,
  version,
  request,
  onSessionExpired,
  revision,
}: AccessRequest & { targets: Targets; revision: number }) {
  const [result, setResult] = useState<{
    value: CatalogEffective;
    label: string;
    user: string;
    isConnection: boolean;
    revision: number;
  }>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setResult(undefined);
    setProblem('');
    const form = new FormData(event.currentTarget);
    const parsed = catalogEffectiveRequestSchema.safeParse({
      ...targetFrom(form),
      subjectId: asField(form, 'subjectId'),
    });
    if (!parsed.success) {
      setProblem('Укажите внешний ID пользователя и выберите ресурс.');
      return;
    }
    const body = parsed.data;
    setBusy(true);
    try {
      const value = await request(adminPaths.effectiveAccess, catalogEffectiveSchema, {
        method: 'POST',
        body,
        version,
      });
      setResult({
        value,
        label: targetName(targets, body),
        user: body.subjectId,
        isConnection: body.connectionId !== null,
        revision,
      });
    } catch (error) {
      if (isUnauthorized(error)) onSessionExpired();
      else setProblem(assignmentFailureMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel" aria-labelledby="effective-access-title">
      <h2 id="effective-access-title">Эффективные права</h2>
      <form
        className="catalog-form"
        onSubmit={(event) => void submit(event)}
        onChange={() => {
          setResult(undefined);
          setProblem('');
        }}
      >
        <fieldset disabled={busy}>
          <label className="catalog-field">
            Внешний ID пользователя
            <input name="subjectId" maxLength={512} required />
          </label>
          <TargetFields targets={targets} />
          <div>
            <button type="submit" className="primary">
              {busy ? 'Проверяем…' : 'Проверить права'}
            </button>
          </div>
        </fieldset>
      </form>
      {problem && (
        <p className="warning" role="alert">
          {problem}
        </p>
      )}
      {result?.revision === revision && (
        <div className="effective-result" aria-live="polite">
          <h3>
            {result.label} · <code>{result.user}</code>
          </h3>
          {!result.value.permissions.length ? (
            <p>Действующих прав нет.</p>
          ) : (
            <>
              <p>
                {result.value.permissions
                  .map((permission) => permissionLabels[permission])
                  .join(', ')}
              </p>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Право</th>
                      <th>Источник назначения</th>
                      <th>Начало</th>
                      <th>Окончание</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.value.sources.map((source) => (
                      <tr key={source.assignmentId + ':' + source.permission}>
                        <td>{permissionLabels[source.permission]}</td>
                        <td>
                          <div>
                            {subjectTypeLabel[source.subjectType]} <code>{source.externalId}</code>
                          </div>
                          <div>
                            {result.isConnection && source.folderId
                              ? 'Наследование · ' +
                                targetName(targets, {
                                  folderId: source.folderId,
                                  connectionId: null,
                                })
                              : 'Назначение на выбранный ресурс'}
                          </div>
                          <small>
                            Назначение <code>{source.assignmentId}</code>
                          </small>
                        </td>
                        <td>{displayTime(source.validFrom)}</td>
                        <td>{displayTime(source.validUntil)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

interface AccessData {
  items: CatalogAssignment[];
  targets: Targets;
}

type AccessEditor =
  | { kind: 'new' }
  | { kind: 'edit'; item: CatalogAssignment }
  | { kind: 'delete'; item: CatalogAssignment };
type AccessMutation =
  | (Exclude<AccessEditor, { kind: 'delete' }> & { input: CatalogAssignmentInput })
  | Extract<AccessEditor, { kind: 'delete' }>;

export function AccessView({ version, request, onSessionExpired }: AccessRequest) {
  const [data, setData] = useState<AccessData>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<AccessEditor>();
  const [assignmentsRevision, setAssignmentsRevision] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, version };
    void Promise.all([
      request(adminPaths.assignments, catalogAssignmentsSchema, options),
      request(adminPaths.accessTargets, catalogSchema, options),
    ])
      .then(([{ items }, targets]) => {
        if (!controller.signal.aborted) setData({ items, targets });
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (isUnauthorized(failure)) onSessionExpired();
        else setError(assignmentFailureMessage(failure));
      });
    return () => controller.abort();
  }, [onSessionExpired, request, revision, version]);

  const open = (next?: AccessEditor) => {
    setError('');
    setNotice('');
    setEditor(next);
  };
  const refresh = () => {
    open();
    setData(undefined);
    setRevision((value) => value + 1);
  };
  const mutate = async (editor: AccessMutation) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const item = editor.kind === 'new' ? undefined : editor.item;
      const path = adminPaths.assignments + (item ? '/' + encodeURIComponent(item.id) : '');
      if (editor.kind === 'delete') {
        await request(path, z.undefined(), { version, method: 'DELETE' });
        setData(
          (state) =>
            state && { ...state, items: state.items.filter(({ id }) => id !== editor.item.id) },
        );
        setNotice('Назначение удалено.');
      } else {
        const saved = await request(path, catalogAssignmentSchema, {
          version,
          method: editor.kind === 'new' ? 'POST' : 'PUT',
          body: editor.input,
        });
        setData(
          (state) =>
            state && {
              ...state,
              items:
                editor.kind === 'new'
                  ? [...state.items, saved]
                  : state.items.map((row) => (row.id === saved.id ? saved : row)),
            },
        );
        setNotice('Назначение сохранено.');
      }
      setEditor(undefined);
      setAssignmentsRevision((value) => value + 1);
    } catch (failure) {
      if (isUnauthorized(failure)) onSessionExpired();
      else {
        if (failure instanceof RequestError && failure.status === 403) {
          setData(undefined);
          setEditor(undefined);
        }
        setError(assignmentFailureMessage(failure));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="panel" aria-labelledby="assigned">
        <div className="catalog-actions catalog-toolbar">
          <h2 id="assigned">Назначения {data && <span>{data.items.length}</span>}</h2>
          <div className="catalog-actions">
            <button
              type="button"
              className="secondary"
              onClick={refresh}
              disabled={busy || (!data && !error)}
            >
              Обновить
            </button>
            {data && (
              <button
                type="button"
                className="primary"
                onClick={() => open({ kind: 'new' })}
                disabled={busy || !(data.targets.folders.length || data.targets.connections.length)}
              >
                Добавить назначение
              </button>
            )}
          </div>
        </div>
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {!data && !error && <p role="status">Загружаем назначения…</p>}
        {data?.items.length === 0 && <p className="empty">Назначений доступа пока нет.</p>}
        {data && data.items.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Субъект</th>
                  <th>Ресурс</th>
                  <th>Права</th>
                  <th>Начало</th>
                  <th>Окончание</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      {subjectTypeLabel[item.subjectType]} <code>{item.externalId}</code>
                    </td>
                    <td>{targetName(data.targets, item)}</td>
                    <td>
                      {item.permissions
                        .map((permission) => permissionLabels[permission])
                        .join(', ')}
                    </td>
                    <td>{displayTime(item.validFrom)}</td>
                    <td>{displayTime(item.validUntil)}</td>
                    <td>
                      <div className="catalog-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => open({ kind: 'edit', item })}
                        >
                          Изменить
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          onClick={() => open({ kind: 'delete', item })}
                        >
                          Удалить
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {data &&
        editor &&
        (editor.kind === 'delete' ? (
          <section className="panel" aria-labelledby="delete-assignment-title">
            <h2 id="delete-assignment-title">Удалить назначение?</h2>
            <p>
              {subjectTypeLabel[editor.item.subjectType]} <code>{editor.item.externalId}</code> ·{' '}
              {targetName(data.targets, editor.item)}
            </p>
            <div className="catalog-actions">
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => void mutate(editor)}
              >
                Удалить назначение
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => open()}>
                Отмена
              </button>
            </div>
          </section>
        ) : (
          <AssignmentEditor
            key={editor.kind === 'new' ? 'new' : editor.item.id}
            targets={data.targets}
            busy={busy}
            {...(editor.kind === 'edit' && { current: editor.item })}
            onCancel={() => open()}
            onSave={(input) => void mutate({ ...editor, input })}
          />
        ))}
      {data && (
        <EffectiveAccess
          revision={assignmentsRevision}
          targets={data.targets}
          version={version}
          request={request}
          onSessionExpired={onSessionExpired}
        />
      )}
    </>
  );
}
