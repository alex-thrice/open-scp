import { createServer } from 'node:http';
import pg from 'pg';
import { z } from 'zod';
import { createAdminMonitoring, parseAdminMetricsPort } from '../admin-server/monitoring';
import { createBackendLogger } from '../server-common/backend-logging';
import { readPathBase } from '../shared/path-base';
import { createAdminAuthenticator } from './authorization';
import { createPostgresCatalogAccess } from './catalog-access';
import { createCatalogCheckGateway } from './catalog-check';
import { createCatalogManager } from './catalog-manager';
import { createPostgresCatalogRepository } from './catalog-repository';
import { createCatalogVault } from './catalog-vault';
import { createPostgresAdminRepository, migrateAdminDatabase } from './database';
import { validEnterpriseServiceToken } from './enterprise-routing';
import { createPostgresEnterpriseOperations } from './enterprise-operations-store';
import { createKeycloakIdentityDirectory, type IdentityDirectory } from './identity-directory';
import { createAdminHandler } from './router';
import { withSwaggerUi } from './swagger';

const logger = createBackendLogger('admin-api');

function stop(event: string, configurationFields?: readonly string[]): never {
  logger.write('error', event, configurationFields && { configurationFields });
  process.exit(1);
}

const databaseUrl = z
  .string()
  .max(4096)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      !!url.hostname &&
      url.pathname.length > 1 &&
      !url.hash
    );
  });
const issuerUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      /^https:\/\/[^/]/iu.test(value) &&
      !/[\s\\?#]/u.test(value) &&
      /\/realms\/[^/]+$/u.test(url.pathname)
    );
  });
const clientId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u);

const mode = process.argv[2] ?? 'serve';
if ((mode !== 'serve' && mode !== 'migrate') || process.argv.length > 3) {
  stop('startup.command_invalid');
}
const migrating = mode === 'migrate';
const connectionField = migrating
  ? 'OPENSCP_ADMIN_MIGRATION_DATABASE_URL'
  : 'OPENSCP_ADMIN_DATABASE_URL';
const database = databaseUrl.safeParse(process.env[connectionField]);
if (!database.success) stop('startup.configuration_invalid', [connectionField]);

const pool = new pg.Pool({
  connectionString: database.data,
  max: migrating ? 1 : 10,
  connectionTimeoutMillis: 2500,
  statement_timeout: migrating ? 60000 : 5000,
  query_timeout: migrating ? 65000 : 6000,
});
pool.on('error', () => logger.write('error', 'dependency.postgresql_pool_failed'));

if (migrating) {
  logger.write('debug', 'migration.started');
  try {
    await migrateAdminDatabase(pool);
    logger.write('debug', 'migration.completed');
    console.log('OpenSCP Admin API: схема PostgreSQL актуальна.');
  } catch {
    logger.write('error', 'migration.failed');
    console.error('OpenSCP Admin API: миграция завершилась ошибкой.');
    process.exitCode = 1;
  } finally {
    await pool.end().catch(() => {
      logger.write('error', 'dependency.postgresql_close_failed');
      process.exitCode = 1;
    });
  }
} else {
  const pathBase = (() => {
    try {
      return readPathBase(process.env.OPENSCP_ADMIN_PATH_BASE, '/admin');
    } catch {
      return stop('startup.configuration_invalid', ['OPENSCP_ADMIN_PATH_BASE']);
    }
  })();
  const issuer = issuerUrl.safeParse(process.env.OPENSCP_ADMIN_ISSUER);
  if (!issuer.success) stop('startup.configuration_invalid', ['OPENSCP_ADMIN_ISSUER']);
  const configuredIds = process.env.OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS;
  const ids = z
    .array(clientId)
    .min(1)
    .max(12)
    .safeParse(
      configuredIds === undefined
        ? [process.env.OPENSCP_ADMIN_UI_CLIENT_ID ?? 'openscp-admin-ui']
        : configuredIds.split(',').map((value) => value.trim()),
    );
  if (!ids.success)
    stop('startup.configuration_invalid', [
      configuredIds === undefined
        ? 'OPENSCP_ADMIN_UI_CLIENT_ID'
        : 'OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS',
    ]);
  const port = z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .safeParse(process.env.OPENSCP_ADMIN_API_LISTEN_PORT ?? '8080');
  if (!port.success) stop('startup.configuration_invalid', ['OPENSCP_ADMIN_API_LISTEN_PORT']);
  const metricsPort = (() => {
    try {
      return parseAdminMetricsPort(process.env.OPENSCP_ADMIN_METRICS_PORT, port.data);
    } catch {
      return stop('startup.configuration_invalid', ['OPENSCP_ADMIN_METRICS_PORT']);
    }
  })();
  const monitoring = metricsPort === undefined ? undefined : createAdminMonitoring('api');
  monitoring?.setPool(() => ({
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  }));

  const directoryId = process.env.OPENSCP_ADMIN_DIRECTORY_CLIENT_ID;
  const directorySecret = process.env.OPENSCP_ADMIN_DIRECTORY_CLIENT_SECRET;
  let directory: IdentityDirectory | undefined;
  if (directoryId !== undefined || directorySecret !== undefined) {
    const credentials = z
      .object({
        clientId,
        clientSecret: z
          .string()
          .max(4096)
          .refine((value) => value.trim().length > 0),
      })
      .safeParse({ clientId: directoryId, clientSecret: directorySecret });
    if (!credentials.success) {
      stop('startup.configuration_invalid', [
        'OPENSCP_ADMIN_DIRECTORY_CLIENT_ID',
        'OPENSCP_ADMIN_DIRECTORY_CLIENT_SECRET',
      ]);
    }
    if (ids.data.includes(credentials.data.clientId)) {
      stop('startup.client_role_collision', [
        'OPENSCP_ADMIN_DIRECTORY_CLIENT_ID',
        'OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS',
        'OPENSCP_ADMIN_UI_CLIENT_ID',
      ]);
    }
    directory = createKeycloakIdentityDirectory({ issuer: issuer.data, ...credentials.data });
  }

  const { catalogManager, vault } = (() => {
    try {
      const vault = createCatalogVault(
        process.env.OPENSCP_ADMIN_SECRET_KEYS,
        process.env.OPENSCP_ADMIN_SECRET_KEY_ID,
      );
      const gateway = createCatalogCheckGateway(
        process.env.OPENSCP_ADMIN_CHECK_URL,
        process.env.OPENSCP_ADMIN_CHECK_SERVICE_TOKEN,
      );
      const catalogManager = createCatalogManager({
        repository: createPostgresCatalogRepository(pool),
        ...(vault ? { vault } : {}),
        ...(gateway ? { gateway } : {}),
      });
      return { catalogManager, vault };
    } catch {
      return stop('startup.configuration_invalid', [
        'OPENSCP_ADMIN_SECRET_KEYS',
        'OPENSCP_ADMIN_SECRET_KEY_ID',
        'OPENSCP_ADMIN_CHECK_URL',
        'OPENSCP_ADMIN_CHECK_SERVICE_TOKEN',
      ]);
    }
  })();
  const repository = createPostgresAdminRepository(pool);
  const access = createPostgresCatalogAccess(pool, directory);
  const operations = createPostgresEnterpriseOperations(pool);
  const maintenance = setInterval(
    () => {
      void operations.prune().then(
        () => {
          monitoring?.recordRetention('success');
          logger.write('debug', 'audit.retention_completed');
        },
        () => {
          monitoring?.recordRetention('error');
          logger.write('warn', 'audit.retention_failed');
        },
      );
    },
    15 * 60 * 1000,
  );
  maintenance.unref();
  const enterpriseClientIds = process.env.OPENSCP_ADMIN_WEB_CLIENT_IDS;
  const serviceToken = process.env.OPENSCP_ADMIN_SERVICE_TOKEN;
  let authenticateUser;
  if (enterpriseClientIds !== undefined || serviceToken !== undefined) {
    const webClients = z
      .array(clientId)
      .min(1)
      .max(12)
      .safeParse(enterpriseClientIds?.split(',').map((value) => value.trim()));
    if (!webClients.success || !serviceToken || !validEnterpriseServiceToken(serviceToken)) {
      stop('startup.configuration_invalid', [
        'OPENSCP_ADMIN_WEB_CLIENT_IDS',
        'OPENSCP_ADMIN_SERVICE_TOKEN',
      ]);
    }
    if (webClients.data.some((client) => ids.data.includes(client) || client === directoryId)) {
      stop('startup.client_role_collision', [
        'OPENSCP_ADMIN_WEB_CLIENT_IDS',
        'OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS',
        'OPENSCP_ADMIN_UI_CLIENT_ID',
        'OPENSCP_ADMIN_DIRECTORY_CLIENT_ID',
      ]);
    }
    authenticateUser = createAdminAuthenticator({
      issuer: issuer.data,
      authorizedClientIds: webClients.data,
    });
  }
  const authenticate = createAdminAuthenticator({
    issuer: issuer.data,
    authorizedClientIds: ids.data,
  });
  const drain = new AbortController();
  const handler = withSwaggerUi(
    createAdminHandler({
      repository,
      pathBase,
      drainSignal: drain.signal,
      authenticate,
      catalogManager,
      access,
      operations,
      expectedIssuer: issuer.data,
      ...(authenticateUser && serviceToken
        ? {
            authenticateUser,
            enterprise: {
              access,
              serviceToken,
              operations,
              configuration: repository.configuration,
              ...(vault ? { vault } : {}),
            },
          }
        : {}),
      ...(directory ? { directory } : {}),
    }),
    pathBase,
  );
  const server = createServer((request, response) => {
    logger.observe(request, response, pathBase);
    monitoring?.observe(request, response, pathBase);
    void handler(request, response).catch(() => {
      logger.write('error', 'http.handler_failed');
      if (response.headersSent) response.destroy();
      else
        response
          .writeHead(503, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          })
          .end('{"error":"service_unavailable"}');
    });
  });
  server.requestTimeout = 15000;
  server.once('listening', () => logger.write('info', 'startup.ready'));
  server.listen(port.data, process.env.OPENSCP_ADMIN_API_HOST ?? '127.0.0.1');
  const metricsServer =
    metricsPort === undefined ? undefined : monitoring?.listen(metricsPort, '127.0.0.1');
  const close = () => {
    if (drain.signal.aborted) return;
    drain.abort();
    logger.write('info', 'shutdown.started');
    clearInterval(maintenance);
    // Во время перехода локальные проверки видят отказ готовности до закрытия порта.
    setTimeout(() => {
      metricsServer?.close();
      server.close(() => {
        void pool.end().then(
          () => logger.write('info', 'shutdown.completed'),
          () => {
            logger.write('error', 'dependency.postgresql_close_failed');
            process.exitCode = 1;
          },
        );
      });
    }, 1000).unref();
  };
  server.once('error', () => {
    logger.write('error', 'startup.listener_failed');
    process.exitCode = 1;
    close();
  });
  metricsServer?.once('error', () => {
    logger.write('error', 'startup.metrics_listener_failed');
    process.exitCode = 1;
    close();
  });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
