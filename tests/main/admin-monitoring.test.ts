// @vitest-environment node
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createAdminMonitoring, parseAdminMetricsPort } from '../../src/admin-server/monitoring';

const host = '127.0.0.1';
const origin = (server: Server) => 'http://' + host + ':' + (server.address() as AddressInfo).port;
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe('Admin monitoring', () => {
  it('only accepts a separate, valid port for the metrics listener', () => {
    expect(parseAdminMetricsPort(undefined, 8080)).toBeUndefined();
    expect(parseAdminMetricsPort('', 8080)).toBeUndefined();
    expect(parseAdminMetricsPort('9464', 8080)).toBe(9464);
    for (const invalid of ['8080', '0', '-1', '65536', '9e3', ' 9464', 'localhost:9464']) {
      expect(() => parseAdminMetricsPort(invalid, 8080)).toThrow('OPENSCP_ADMIN_METRICS_PORT');
    }
  });

  it('exports process, HTTP, readiness, pool and retention metrics with bounded labels', async () => {
    const monitor = createAdminMonitoring('api');
    const pathBase = '/admin';
    monitor.setPool(() => ({ total: 3, idle: 2, waiting: 1 }));
    monitor.recordRetention('success');
    const app = createServer((request, response) => {
      monitor.observe(request, response, pathBase);
      response.writeHead(request.url === pathBase + '/health/ready' ? 200 : 503).end();
    }).listen(0, host);
    const metrics = monitor.listen(0, host);
    const metricsPath = () => origin(metrics) + '/metrics';
    try {
      await Promise.all([once(app, 'listening'), once(metrics, 'listening')]);
      const marker = 'fixture-sensitive-name';
      expect((await fetch(origin(app) + pathBase + '/health/ready')).status).toBe(200);
      expect(
        (
          await fetch(
            origin(app) +
              pathBase +
              '/api/v1/admin/catalog/connections/' +
              marker +
              '?login=' +
              marker,
            {
              headers: { Authorization: 'Bearer fixture-private-token' },
            },
          )
        ).status,
      ).toBe(503);
      const response = await fetch(metricsPath());
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.text();
      const labels = 'component="api",route="catalog",method="GET",status_class="5xx"';
      expect(body).toContain('openscp_admin_http_requests_total{' + labels + '} 1\n');
      expect(body).toContain(
        'openscp_admin_http_request_duration_seconds_bucket{' + labels + ',le="+Inf"} 1\n',
      );
      expect(body).toContain(
        'openscp_admin_http_request_duration_seconds_count{' + labels + '} 1\n',
      );
      expect(body).toContain('openscp_admin_ready{component="api"} 1\n');
      expect(body).toContain(
        'openscp_admin_db_pool_connections{component="api",state="waiting"} 1\n',
      );
      expect(body).toContain(
        'openscp_admin_audit_retention_runs_total{component="api",outcome="success"} 1\n',
      );
      expect(body).toMatch(/process_cpu_seconds_total\{component="api"\} [\d.]+\n/u);
      expect(body).not.toContain(marker);
      expect(body).not.toContain('fixture-private-token');
      expect((await fetch(origin(app) + '/metrics')).status).toBe(503);
      expect((await fetch(metricsPath() + '?scope=ignored')).status).toBe(404);
      expect((await fetch(metricsPath(), { method: 'POST' })).status).toBe(405);
      const head = await fetch(metricsPath(), { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
    } finally {
      await Promise.all([close(app), close(metrics)]);
    }
  });

  it('counts an interrupted request once and releases the in-flight gauge', async () => {
    const monitor = createAdminMonitoring('ui');
    let started: (() => void) | undefined;
    const app = createServer((request, response) => {
      monitor.observe(request, response);
      started?.();
    }).listen(0, host);
    const metrics = monitor.listen(0, host);
    const signal = new AbortController();
    try {
      await Promise.all([once(app, 'listening'), once(metrics, 'listening')]);
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const incoming = fetch(origin(app) + '/auth/login', { signal: signal.signal }).catch(
        () => undefined,
      );
      await waiting;
      const scrape = () => fetch(origin(metrics) + '/metrics').then((response) => response.text());
      expect(await scrape()).toContain('openscp_admin_http_in_flight_requests{component="ui"} 1\n');
      signal.abort();
      await incoming;
      const body = await vi.waitFor(async () => {
        const sample = await scrape();
        expect(sample).toContain('openscp_admin_http_in_flight_requests{component="ui"} 0\n');
        return sample;
      });
      expect(body).toContain(
        'openscp_admin_http_requests_total{component="ui",route="auth",method="GET",status_class="aborted"} 1\n',
      );
      expect(body).not.toContain('openscp_admin_db_pool_connections');
    } finally {
      signal.abort();
      await Promise.all([close(app), close(metrics)]);
    }
  });
});
