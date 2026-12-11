import { createServer } from 'node:http';
import { createBackendLogger } from '../server-common/backend-logging';
import { parseWebConfiguration } from './configuration';
import { createEnterpriseAdmin, isEnterpriseServiceToken } from './enterprise-admin';
import { createEnterpriseLifecycle } from './enterprise-lifecycle';
import { createCorporateFileAuditor } from './file-audit';
import { createWebHandler, type ProtectedWeb } from './web-handler';

const logger = createBackendLogger('web');

const exitAfterLogs = async (code: number): Promise<never> => {
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit(code);
};

const abortStartup = (event: string, configurationFields?: readonly string[]) => {
  logger.write('error', event, configurationFields && { configurationFields });
  return exitAfterLogs(1);
};

const start = async () => {
  const configuration = parseWebConfiguration(process.env);
  if (configuration.mode === 'invalid') {
    const fields = configuration.message.split(':', 1)[0]?.split(', ');
    return abortStartup('startup.configuration_invalid', fields);
  }
  const adminServiceToken = process.env.OPENSCP_ADMIN_SERVICE_TOKEN;
  const checkServiceToken = process.env.OPENSCP_ADMIN_CHECK_SERVICE_TOKEN;
  if (configuration.mode === 'enterprise') {
    if (!isEnterpriseServiceToken(adminServiceToken)) {
      return abortStartup('startup.configuration_invalid', ['OPENSCP_ADMIN_SERVICE_TOKEN']);
    }
    if (
      checkServiceToken !== undefined &&
      (!isEnterpriseServiceToken(checkServiceToken) || checkServiceToken === adminServiceToken)
    ) {
      return abortStartup('startup.configuration_invalid', ['OPENSCP_ADMIN_CHECK_SERVICE_TOKEN']);
    }
  } else if (adminServiceToken !== undefined || checkServiceToken !== undefined) {
    return abortStartup('startup.configuration_invalid', ['OPENSCP_ADMIN_URL']);
  }

  let protectedWeb: ProtectedWeb | undefined;
  if (configuration.mode === 'authenticated' || configuration.mode === 'enterprise') {
    const publicUrl = configuration.publicUrl;
    if (!publicUrl) {
      return abortStartup('startup.configuration_invalid', ['OPENSCP_PUBLIC_URL']);
    }
    const master = process.env.OPENSCP_WEB_STORAGE_SECRET;
    if (
      !master ||
      !/^[A-Za-z0-9_-]{43}$/u.test(master) ||
      Buffer.from(master, 'base64url').toString('base64url') !== master
    ) {
      return abortStartup('startup.configuration_invalid', ['OPENSCP_WEB_STORAGE_SECRET']);
    }
    const enterpriseAdmin =
      configuration.mode === 'enterprise' && adminServiceToken
        ? createEnterpriseAdmin(configuration.adminUrl, adminServiceToken)
        : undefined;
    const enterpriseLifecycle = enterpriseAdmin && createEnterpriseLifecycle(enterpriseAdmin);
    const fileAuditor =
      enterpriseAdmin &&
      enterpriseLifecycle &&
      createCorporateFileAuditor({
        readPolicy: (authorization, signal) =>
          enterpriseAdmin.fileAuditPolicy(authorization, signal),
        readServicePolicy: (signal) => enterpriseAdmin.fileAuditServicePolicy(signal),
        sendEvents: (events, signal) =>
          enterpriseAdmin.deliverFileAudit(enterpriseLifecycle.gatewayId, events, signal),
      });
    try {
      const { createKeycloakAuthentication } = await import('./keycloak');
      const { WebAuthentication } = await import('./web-authentication');
      const { createStorageProvisioning } = await import('./storage-provisioning');
      const provider = await createKeycloakAuthentication(configuration.auth);
      protectedWeb = {
        publicUrl,
        ...(enterpriseAdmin && { enterpriseAdmin }),
        ...(enterpriseLifecycle && { enterpriseLifecycle }),
        ...(fileAuditor && { fileAuditor }),
        ...(checkServiceToken && { catalogCheckServiceToken: checkServiceToken }),
        authentication: new WebAuthentication(
          provider,
          publicUrl,
          Date.now,
          createStorageProvisioning(master),
          undefined,
          enterpriseLifecycle?.audit,
          enterpriseLifecycle ? configuration.auth.issuer : undefined,
        ),
      };
    } catch {
      return abortStartup('startup.keycloak_unavailable');
    }
  }

  const handler = createWebHandler(
    protectedWeb,
    configuration.pathBase,
    configuration.mode === 'guest' ? configuration.publicUrl : undefined,
  );
  const server = createServer((request, response) => {
    logger.observe(request, response, configuration.pathBase);
    void handler(request, response).catch(() => {
      logger.write('error', 'http.handler_failed');
      if (response.headersSent) response.destroy();
      else response.writeHead(503, { 'Cache-Control': 'no-store' }).end();
    });
  });
  // Для больших файлов учитываем только простой при чтении тела запроса.
  server.requestTimeout = 0;
  server.once('listening', () => logger.write('info', 'startup.ready'));
  server.once('error', () => void abortStartup('startup.listener_failed'));
  try {
    server.listen(8080, process.env.OPENSCP_WEB_HOST ?? '127.0.0.1');
  } catch {
    return abortStartup('startup.listener_failed');
  }

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    logger.write('info', 'shutdown.started');
    let forced = false;
    const deadline = setTimeout(() => {
      forced = true;
      logger.write('warn', 'shutdown.deadline_exceeded');
      server.closeAllConnections();
      void exitAfterLogs(1);
    }, 17_000).unref();
    server.close(() => {
      clearTimeout(deadline);
      if (forced) return;
      logger.write('info', 'shutdown.completed');
      void exitAfterLogs(0);
    });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  server.once('close', () => {
    process.removeListener('SIGINT', close);
    process.removeListener('SIGTERM', close);
  });
};

await start();
