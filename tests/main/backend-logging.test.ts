// @vitest-environment node
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackendLogger } from '../../src/server-common/backend-logging';

const request = (
  logger: ReturnType<typeof createBackendLogger>,
  url: string,
  statusCode = 200,
  method = 'GET',
  aborted = false,
  pathBase = '',
) => {
  const incoming = {
    url,
    method,
    headers: {
      authorization: 'Bearer fixture-private-token',
      cookie: 'openscp=fixture-private-cookie',
      'x-request-id': 'fixture-private-request-id',
    },
    socket: { remoteAddress: '192.0.2.111' },
    body: 'fixture-private-body',
  } as unknown as IncomingMessage;
  const response = Object.assign(new EventEmitter(), { statusCode, writableFinished: !aborted });
  logger.observe(incoming, response as unknown as ServerResponse, pathBase);
  if (!aborted) response.emit('finish');
  response.emit('close');
};

const fixture = (level?: string) => {
  const lines: string[] = [];
  const logger = createBackendLogger('admin-api', {
    ...(level !== undefined && { level }),
    sink: (line) => lines.push(line),
  });
  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines, records };
};

afterEach(() => vi.unstubAllEnvs());

describe('structured backend logs', () => {
  it('uses the same route labels when a base path is configured', () => {
    const { logger, records } = fixture('debug');
    request(logger, '/tools/web/api/remote/list', 200, 'POST', false, '/tools/web');
    request(logger, '/tools/web-old/api/remote/list', 404, 'POST', false, '/tools/web');
    expect(records().map((entry) => entry.route)).toEqual(['remote', 'other']);
  });

  it('records a bounded route and server-generated request ID without raw request data', () => {
    const { logger, lines, records } = fixture('debug');
    request(
      logger,
      '/api/v1/admin/catalog/connections/fixture-private-user?token=fixture-private-query',
      503,
    );
    expect(records()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
        level: 'error',
        service: 'admin-api',
        event: 'http.request',
        route: 'admin.catalog',
        method: 'GET',
        status: 503,
        elapsed_ms: expect.any(Number),
        request_id: expect.stringMatching(/^[\da-f-]{36}$/u),
      },
    ]);
    const wire = lines.join('');
    expect(wire).not.toContain('fixture-private');
    expect(wire).not.toContain('192.0.2.111');
    expect(wire).not.toContain('/api/');
    expect(wire.endsWith('\n')).toBe(true);
    expect(records()[0]?.elapsed_ms as number).toBeGreaterThanOrEqual(0);
  });

  it('suppresses routine success at info and emits each aborted request once', () => {
    const { logger, records } = fixture('info');
    for (const path of ['/health/live', '/health/ready', '/metrics']) request(logger, path);
    expect(records()).toEqual([]);
    request(logger, '/health/ready', 503);
    request(logger, '/unclassified/fixture-user', 200, 'fixture-custom-method', true);
    expect(records()).toMatchObject([
      { level: 'error', route: 'health.ready', status: 503 },
      { level: 'warn', event: 'http.aborted', route: 'other', method: 'OTHER', status: null },
    ]);
  });

  it('emits routine debug records and keeps diagnostics to safe event and variable names', () => {
    const { logger, lines, records } = fixture('debug');
    request(logger, '/metrics');
    logger.write('error', 'startup.configuration_invalid', {
      configurationFields: [
        'OPENSCP_AUTH_ISSUER',
        'OPENSCP_AUTH_ISSUER',
        'OPENSCP_ADMIN_DATABASE_URL=fixture-private-url',
        'other-fixture-private-value',
      ],
    });
    logger.write('error', 'Error: password=fixture-private-password');
    expect(records()).toMatchObject([
      { event: 'http.request', level: 'debug', route: 'metrics' },
      { event: 'startup.configuration_invalid', configuration_fields: ['OPENSCP_AUTH_ISSUER'] },
      { event: 'logging.invalid_event' },
    ]);
    expect(lines.join('')).not.toContain('fixture-private');
  });

  it('honors configured severity, defaults to info and supports opting out', () => {
    vi.stubEnv('OPENSCP_LOG_LEVEL', 'warn');
    const { logger, records } = fixture();
    logger.write('debug', 'startup.detail');
    logger.write('info', 'startup.ready');
    logger.write('warn', 'audit.retention_failed');
    logger.write('error', 'dependency.postgresql_pool_failed');
    expect(records().map((entry) => entry.level)).toEqual(['warn', 'error']);

    const invalid = fixture('unsupported');
    invalid.logger.write('info', 'startup.ready');
    expect(invalid.records()).toHaveLength(1);
    const quiet = fixture('off');
    quiet.logger.write('error', 'startup.configuration_invalid');
    request(quiet.logger, '/failure', 503);
    expect(quiet.records()).toEqual([]);
  });
});
