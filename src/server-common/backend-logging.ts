import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import process from 'node:process';
import { stripPathBase } from '../shared/path-base';

type Service = 'web' | 'admin-api' | 'admin-ui';
type Level = 'debug' | 'info' | 'warn' | 'error';

interface BackendLoggingOptions {
  level?: string;
  sink?: (line: string) => void;
}

interface ConfigurationContext {
  configurationFields?: readonly string[];
}

interface HttpContext {
  request_id: string;
  route: string;
  method: string;
  status: number | null;
  elapsed_ms: number;
}

const severity = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const safeMethod = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const routineRoutes = new Set(['health.live', 'health.ready', 'metrics']);
const routePrefixes = [
  ['/docs', 'swagger'],
  ['/auth', 'auth'],
  ['/api/v1/admin/catalog', 'admin.catalog'],
  ['/api/v1/admin/directory', 'admin.directory'],
  ['/api/v1/admin/access', 'admin.access'],
  ['/api/v1/admin/assignments', 'admin.access'],
  ['/api/v1/admin/sessions', 'admin.sessions'],
  ['/api/v1/admin/audit', 'admin.audit'],
  ['/api/v1/admin', 'admin.other'],
  ['/internal/v1', 'enterprise.internal'],
  ['/api/v1/me', 'enterprise.catalog'],
  ['/api/web/enterprise', 'enterprise.web'],
  ['/api/remote/terminal', 'terminal'],
  ['/api/remote', 'remote'],
  ['/api/sftp', 'remote'],
  ['/assets', 'assets'],
] as const;

const routeLabel = (url: string, pathBase: string) => {
  // В журнал попадает только одна из фиксированных групп, без пути и параметров клиента.
  const [pathname = ''] = url.split(/[?#]/u, 1);
  const path = stripPathBase(pathname, pathBase);
  if (path === undefined) return 'other';
  if (path === '/health/live') return 'health.live';
  if (path === '/health/ready') return 'health.ready';
  if (path === '/metrics') return 'metrics';
  if (path === '/openapi.json') return 'swagger';
  if (path === '/' || path === '/favicon.ico') return 'assets';
  return (
    routePrefixes.find(([prefix]) => path === prefix || path.startsWith(prefix + '/'))?.[1] ??
    'other'
  );
};

const minimumSeverity = (level: string | undefined) => {
  const value = level?.trim().toLowerCase();
  if (value === 'off') return Infinity;
  return value && Object.hasOwn(severity, value) ? severity[value as Level] : severity.info;
};

const safeFields = (context: ConfigurationContext | undefined) => {
  if (!context?.configurationFields) return undefined;
  const fields = [...new Set(context.configurationFields)]
    .filter((field) => /^OPENSCP_[A-Z0-9_]{1,56}$/u.test(field))
    .slice(0, 8);
  return fields.length ? fields : undefined;
};

export const createBackendLogger = (
  service: Service,
  {
    level = process.env.OPENSCP_LOG_LEVEL,
    sink = (line) => process.stdout.write(line),
  }: BackendLoggingOptions = {},
) => {
  const minimum = minimumSeverity(level);
  const emit = (
    level: Level,
    event: string,
    context: HttpContext | { configuration_fields: string[] } | undefined,
  ) => {
    if (severity[level] < minimum) return;
    const record = {
      timestamp: new Date().toISOString(),
      level,
      service,
      event,
      ...context,
    };
    try {
      sink(JSON.stringify(record) + '\n');
    } catch {
      // Ошибка вывода журнала не должна менять результат HTTP-запроса.
    }
  };

  return {
    write(level: Level, event: string, context?: ConfigurationContext) {
      const fields = safeFields(context);
      // Имена событий задаются кодом. Произвольные диагностические строки отбрасываются.
      const name =
        /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){0,3}$/u.test(event) && event.length <= 64
          ? event
          : 'logging.invalid_event';
      emit(level, name, fields && { configuration_fields: fields });
    },
    observe(request: IncomingMessage, response: ServerResponse, pathBase = '') {
      if (minimum === Infinity) return;
      const started = process.hrtime.bigint();
      const requestId = randomUUID();
      const route = routeLabel(request.url ?? '', pathBase);
      const rawMethod = request.method ?? '';
      const method = safeMethod.has(rawMethod) ? rawMethod : 'OTHER';
      let emitted = false;
      const record = (aborted: boolean) => {
        if (emitted) return;
        emitted = true;
        const status = aborted ? null : response.statusCode;
        const level =
          aborted || (status !== null && status >= 400 && status < 500)
            ? 'warn'
            : status !== null && status >= 500
              ? 'error'
              : routineRoutes.has(route)
                ? 'debug'
                : 'info';
        emit(level, aborted ? 'http.aborted' : 'http.request', {
          request_id: requestId,
          route,
          method,
          status,
          elapsed_ms: Number(process.hrtime.bigint() - started) / 1e6,
        });
      };
      response.once('finish', () => record(false));
      response.once('close', () => record(!response.writableFinished));
    },
  };
};
