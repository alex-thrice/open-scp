import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import process from 'node:process';
import { stripPathBase } from '../shared/path-base';

type Component = 'api' | 'ui';
interface PoolSnapshot {
  total: number;
  idle: number;
  waiting: number;
}
type RetentionOutcome = 'success' | 'error';

const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const latencyBuckets = [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;
const readyPath = '/health/ready';

function routeGroup(path: string) {
  if (path === readyPath) return 'readiness';
  if (path === '/health/live') return 'liveness';
  if (path === '/openapi.json' || path === '/docs' || path.startsWith('/docs/')) return 'swagger';
  if (path === '/auth' || path.startsWith('/auth/')) return 'auth';
  if (/^\/api\/v1\/admin\/catalog\/connections\/[^/]+\/check$/u.test(path)) return 'catalog_check';
  if (path.startsWith('/api/v1/admin/catalog')) return 'catalog';
  if (path.startsWith('/api/v1/admin/directory')) return 'directory';
  if (path.startsWith('/api/v1/admin/access') || path.startsWith('/api/v1/admin/assignments'))
    return 'access';
  if (/^\/(?:api\/v1\/admin|internal\/v1)\/(?:audit|sessions)(?:\/|$)/u.test(path))
    return 'operations';
  if (path.startsWith('/api/v1/me') || path.startsWith('/internal/v1/')) return 'enterprise';
  if (path.startsWith('/api/v1/admin/')) return 'admin';
  if (path === '/' || path === '/favicon.ico' || path.startsWith('/assets/')) return 'assets';
  return 'other';
}

export function parseAdminMetricsPort(value: string | undefined, applicationPort: number) {
  if (value === undefined || value === '') return undefined;
  const port = Number(value);
  if (!/^\d{1,5}$/u.test(value) || port < 1 || port > 65535 || port === applicationPort) {
    throw new Error('OPENSCP_ADMIN_METRICS_PORT должен быть отдельным портом от 1 до 65535.');
  }
  return port;
}

interface HttpStats {
  route: string;
  method: string;
  statusClass: string;
  count: number;
  elapsed: number;
  buckets: number[];
}

export function createAdminMonitoring(component: Component) {
  // Все значения меток принадлежат конечным наборам. Идентификаторы и параметры запроса не используются.
  const http = new Map<string, HttpStats>();
  const processStarted = Date.now() / 1000 - process.uptime();
  const retention = { success: 0, error: 0 };
  let pool: (() => PoolSnapshot) | undefined;
  let inFlight = 0;
  let ready = 0;

  const observe = (request: IncomingMessage, response: ServerResponse, pathBase = '') => {
    const start = process.hrtime.bigint();
    const [pathname = ''] = (request.url ?? '').split('?', 1);
    const route = routeGroup(stripPathBase(pathname, pathBase) ?? '');
    const rawMethod = request.method ?? '';
    const method = httpMethods.has(rawMethod) ? rawMethod : 'OTHER';
    let recorded = false;
    inFlight++;

    const record = (aborted: boolean) => {
      if (recorded) return;
      recorded = true;
      inFlight--;
      const { statusCode } = response;
      const statusClass = aborted
        ? 'aborted'
        : statusCode >= 100 && statusCode <= 599
          ? Math.floor(statusCode / 100) + 'xx'
          : 'other';
      if (
        route === 'readiness' &&
        (method === 'GET' || method === 'HEAD') &&
        !aborted &&
        (statusCode === 200 || statusCode === 503)
      ) {
        ready = statusCode === 200 ? 1 : 0;
      }
      const elapsed = Number(process.hrtime.bigint() - start) / 1e9;
      const key = route + '|' + method + '|' + statusClass;
      let stats = http.get(key);
      if (!stats) {
        stats = {
          route,
          method,
          statusClass,
          count: 0,
          elapsed: 0,
          buckets: latencyBuckets.map(() => 0),
        };
        http.set(key, stats);
      }
      stats.count++;
      stats.elapsed += elapsed;
      const bucket = latencyBuckets.findIndex((limit) => elapsed <= limit);
      if (bucket !== -1) stats.buckets[bucket] = (stats.buckets[bucket] ?? 0) + 1;
    };

    response.once('finish', () => record(false));
    response.once('close', () => record(!response.writableFinished));
  };

  const componentLabel = 'component="' + component + '"';
  const labels = ({ route, method, statusClass }: HttpStats) =>
    componentLabel +
    ',route="' +
    route +
    '",method="' +
    method +
    '",status_class="' +
    statusClass +
    '"';
  const sample = (name: string, value: number, labels = componentLabel) =>
    name + '{' + labels + '} ' + value;

  const serialize = () => {
    const lines: string[] = [];
    const family = (name: string, type: 'gauge' | 'counter' | 'histogram', help: string) => {
      lines.push('# HELP ' + name + ' ' + help, '# TYPE ' + name + ' ' + type);
    };
    const gauge = (name: string, help: string, value: number) => {
      family(name, 'gauge', help);
      lines.push(sample(name, value));
    };
    const requestsName = 'openscp_admin_http_requests_total';
    family(requestsName, 'counter', 'Completed or aborted Admin HTTP requests.');
    for (const stats of http.values()) lines.push(sample(requestsName, stats.count, labels(stats)));

    const durationName = 'openscp_admin_http_request_duration_seconds';
    family(durationName, 'histogram', 'Duration of Admin HTTP requests until completion or abort.');
    for (const stats of http.values()) {
      const prefix = labels(stats);
      let cumulative = 0;
      for (const [index, boundary] of latencyBuckets.entries()) {
        cumulative += stats.buckets[index] ?? 0;
        lines.push(sample(durationName + '_bucket', cumulative, prefix + ',le="' + boundary + '"'));
      }
      lines.push(
        sample(durationName + '_bucket', stats.count, prefix + ',le="+Inf"'),
        sample(durationName + '_sum', stats.elapsed, prefix),
        sample(durationName + '_count', stats.count, prefix),
      );
    }
    gauge('openscp_admin_http_in_flight_requests', 'Current Admin HTTP requests.', inFlight);
    gauge(
      'openscp_admin_ready',
      'Last completed readiness result. Zero before the first probe.',
      ready,
    );
    const memory = process.memoryUsage();
    gauge('process_resident_memory_bytes', 'Resident memory size in bytes.', memory.rss);
    gauge('nodejs_heap_size_used_bytes', 'Used JavaScript heap size in bytes.', memory.heapUsed);
    gauge(
      'process_start_time_seconds',
      'Process start time in seconds since Unix epoch.',
      processStarted,
    );
    const cpu = process.cpuUsage();
    family('process_cpu_seconds_total', 'counter', 'Total user and system CPU time in seconds.');
    lines.push(sample('process_cpu_seconds_total', (cpu.user + cpu.system) / 1e6));
    if (pool) {
      const poolName = 'openscp_admin_db_pool_connections';
      family(poolName, 'gauge', 'PostgreSQL pool connections and waiting requests by state.');
      for (const [state, value] of Object.entries(pool()))
        lines.push(sample(poolName, value, componentLabel + ',state="' + state + '"'));
    }
    if (component === 'api') {
      const retentionName = 'openscp_admin_audit_retention_runs_total';
      family(retentionName, 'counter', 'Completed audit retention runs by outcome.');
      for (const [outcome, value] of Object.entries(retention))
        lines.push(sample(retentionName, value, componentLabel + ',outcome="' + outcome + '"'));
    }
    return lines.join('\n') + '\n';
  };

  const listen = (port: number, host: string) => {
    const server = createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      if (request.url !== '/metrics') {
        response.writeHead(404).end();
      } else if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      } else {
        response.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(request.method === 'HEAD' ? undefined : serialize());
      }
    });
    server.headersTimeout = 5000;
    server.requestTimeout = 5000;
    return server.listen(port, host);
  };

  return {
    observe,
    listen,
    setPool: (source: () => PoolSnapshot) => {
      pool = source;
    },
    recordRetention: (outcome: RetentionOutcome) => {
      retention[outcome]++;
    },
  };
}
