import { createServer, type Server } from 'node:http';
import { createAdminMonitoring, parseAdminMetricsPort } from '../../admin-server/monitoring';
import { createBackendLogger } from '../../server-common/backend-logging';
import { createKeycloakAuthentication } from '../../web-server/keycloak';
import { WebAuthentication } from '../../web-server/web-authentication';
import { parseAdminUiConfiguration } from './configuration';
import { createAdminUiHandler } from './handler';

const logger = createBackendLogger('admin-ui');

const abortStartup = async (
  event: string,
  configurationFields?: readonly string[],
): Promise<never> => {
  logger.write('error', event, configurationFields && { configurationFields });
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit(1);
};

const configuration = await (async () => {
  try {
    const config = parseAdminUiConfiguration(process.env);
    const metricsPort = parseAdminMetricsPort(
      process.env.OPENSCP_ADMIN_METRICS_PORT,
      config.listenPort,
    );
    return { ...config, metricsPort };
  } catch (failure) {
    const fields =
      failure instanceof Error ? failure.message.split(':', 1)[0]?.split(', ') : undefined;
    return abortStartup('startup.configuration_invalid', fields);
  }
})();

const provider = await createKeycloakAuthentication(configuration.auth).catch(() =>
  abortStartup('startup.keycloak_unavailable'),
);

const authentication = new WebAuthentication(
  provider,
  configuration.publicUrl.href,
  Date.now,
  undefined,
  'openscp-admin',
);

const draining = new AbortController();
const monitoring = createAdminMonitoring('ui');
const handler = createAdminUiHandler({
  draining: draining.signal,
  authentication,
  apiUrl: configuration.apiUrl,
  publicUrl: configuration.publicUrl,
  listenPort: configuration.listenPort,
  staticRoot: new URL('../admin-ui/', import.meta.url),
});
const server = createServer((request, response) => {
  logger.observe(request, response, configuration.pathBase);
  monitoring.observe(request, response, configuration.pathBase);
  void handler(request, response).catch(() => {
    logger.write('error', 'http.handler_failed');
    if (response.headersSent) response.destroy();
    else response.writeHead(503, { 'Cache-Control': 'no-store' }).end();
  });
});

let metrics: Server | undefined;
try {
  server.listen(configuration.listenPort, configuration.host);
  if (configuration.metricsPort !== undefined) {
    metrics = monitoring.listen(configuration.metricsPort, configuration.host);
  }
} catch {
  await abortStartup('startup.listener_failed');
}
const listeners = metrics ? [server, metrics] : [server];
let pendingStart = listeners.length;
let listenerFailed = false;
for (const listener of listeners) {
  listener.once('listening', () => {
    pendingStart -= 1;
    if (pendingStart === 0 && !listenerFailed && !draining.signal.aborted)
      logger.write('info', 'startup.ready');
  });
  listener.once('error', () => {
    if (listenerFailed) return;
    listenerFailed = true;
    void abortStartup('startup.listener_failed');
  });
}

const close = () => {
  if (draining.signal.aborted) return;
  logger.write('info', 'shutdown.started');
  draining.abort();
  const timeout = setTimeout(() => {
    logger.write('warn', 'shutdown.deadline_exceeded');
    for (const listener of listeners) listener.closeAllConnections();
  }, 17_000).unref();
  let pending = listeners.length;
  for (const listener of listeners) {
    listener.close(() => {
      pending -= 1;
      if (pending === 0) {
        clearTimeout(timeout);
        logger.write('info', 'shutdown.completed');
      }
    });
  }
};
process.once('SIGINT', close);
process.once('SIGTERM', close);
