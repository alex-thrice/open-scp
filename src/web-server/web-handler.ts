import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { applicationErrorCodes, getSafeApplicationError } from '@shared/errors/application-error';
import { stripPathBase } from '@shared/path-base';
import type { EnterpriseAdmin } from './enterprise-admin';
import type { CorporateFileAuditor } from './file-audit';
import type { EnterpriseLifecycle } from './enterprise-lifecycle';
import {
  catalogCheckPath,
  enterpriseCatalogPath,
  enterpriseConnectPath,
  handleCatalogCheck,
  handleEnterprise,
} from './enterprise-handler';
import { GuestSessions } from './guest-sessions';
import { handleRemote, isBrowserDownload } from './remote';
import type { WebAuthentication } from './web-authentication';

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};
const root = new URL('../web/', import.meta.url);

const hasSameOrigin = (request: IncomingMessage, origin: string) =>
  (request.headers.origin === undefined || request.headers.origin === origin) &&
  (request.headers['sec-fetch-site'] === undefined ||
    request.headers['sec-fetch-site'] === 'same-origin');

const sessionVersion = (request: IncomingMessage) => {
  const value = request.headers['x-openscp-session-version'];
  return typeof value === 'string' ? value : undefined;
};

const authenticationRequired = (response: ServerResponse) =>
  response.writeHead(401, { 'Cache-Control': 'no-store', 'X-OpenSCP-Auth-Required': '1' }).end();

const rejectGuestRequest = (request: IncomingMessage, response: ServerResponse, busy: boolean) => {
  const { messageKey } = getSafeApplicationError(
    busy ? applicationErrorCodes.providerRateLimited : applicationErrorCodes.providerNotConnected,
  );
  response
    .writeHead(busy ? 429 : 401, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    })
    .end(JSON.stringify({ error: busy ? 'busy' : 'session_expired', messageKey }));
  request.resume();
};

export interface ProtectedWeb {
  publicUrl: string;
  authentication: WebAuthentication;
  enterpriseAdmin?: EnterpriseAdmin;
  enterpriseLifecycle?: EnterpriseLifecycle;
  fileAuditor?: CorporateFileAuditor;
  catalogCheckServiceToken?: string;
}

export const createWebHandler = (
  protectedWeb?: ProtectedWeb,
  pathBase = '',
  guestPublicUrl?: string,
) => {
  const publicUrl = protectedWeb?.publicUrl ?? guestPublicUrl;
  const externalUrl = publicUrl ? new URL(publicUrl) : undefined;
  const guests = !protectedWeb && guestPublicUrl ? new GuestSessions() : undefined;

  return async (request: IncomingMessage, response: ServerResponse) => {
    const host = request.headers.host ?? '';
    // За прокси используем заданный внешний адрес и обычный Host. Forwarded не задаёт доверие.
    if (
      externalUrl
        ? host !== externalUrl.host
        : !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu.test(host)
    ) {
      response.writeHead(403).end();
      return;
    }
    const origin = externalUrl?.origin ?? 'http://' + host;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    // Межсерверная передача может долго выполняться без трафика между браузером и шлюзом.
    if (request.method === 'PUT' || request.method === 'POST') {
      request.setTimeout(5 * 60 * 1000);
      request.once('end', () => request.setTimeout(0));
    }
    const wasm = request.headers['sec-fetch-dest'] === 'worker' ? " 'wasm-unsafe-eval'" : '';
    response.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'${wasm}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    );
    try {
      const url = new URL(request.url ?? '/', origin);
      if (url.origin !== origin) {
        response.writeHead(403).end();
        return;
      }
      const pathname = stripPathBase(url.pathname, pathBase);
      if (pathname === undefined) {
        response.writeHead(404).end();
        return;
      }
      if (url.pathname === pathBase && ['GET', 'HEAD'].includes(request.method ?? '')) {
        response.writeHead(308, { Location: pathBase + '/' + url.search }).end();
        return;
      }
      url.pathname = pathname;
      if (url.pathname === catalogCheckPath) {
        if (protectedWeb?.enterpriseAdmin && protectedWeb.catalogCheckServiceToken) {
          await handleCatalogCheck(
            request,
            response,
            url,
            protectedWeb.enterpriseAdmin,
            protectedWeb.catalogCheckServiceToken,
          );
        } else {
          response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
          request.resume();
        }
        return;
      }
      const isRemote =
        url.pathname.startsWith('/api/sftp/') || url.pathname.startsWith('/api/remote/');
      if (protectedWeb && url.pathname.startsWith('/auth/')) {
        if (url.pathname === '/auth/me' || url.pathname === '/auth/logout') {
          if (request.headers['x-openscp'] !== '1' || !hasSameOrigin(request, origin)) {
            response.writeHead(403).end();
            return;
          }
          if (
            url.pathname === '/auth/logout' &&
            !protectedWeb.authentication.matchesSessionVersion(request, sessionVersion(request))
          ) {
            authenticationRequired(response);
            return;
          }
        }
        await protectedWeb.authentication.handle(
          request,
          response,
          protectedWeb.enterpriseAdmin !== undefined,
        );
        return;
      }

      if (isRemote || (protectedWeb && url.pathname.startsWith('/api/'))) {
        const nativeDownload =
          isRemote &&
          isBrowserDownload(request, url) &&
          request.headers['sec-fetch-site'] === 'same-origin';
        if (
          (!nativeDownload && request.headers['x-openscp'] !== '1') ||
          !hasSameOrigin(request, origin)
        ) {
          response.writeHead(403).end();
          return;
        }

        if (guests) {
          const startsConnection =
            request.method === 'POST' &&
            /^\/api\/(?:remote|sftp)\/(?:connect|fingerprint)$/u.test(pathname);
          const visitor = startsConnection
            ? guests.ensure(request, response)
            : guests.read(request);
          const release = visitor && guests.acquire(visitor);
          if (!visitor || !release) {
            rejectGuestRequest(request, response, startsConnection || visitor !== undefined);
            return;
          }
          try {
            await handleRemote(request, response, url, visitor);
          } finally {
            release();
          }
          return;
        }

        const version = sessionVersion(request);
        const owner =
          protectedWeb && (nativeDownload || version !== undefined)
            ? await protectedWeb.authentication.session(
                request,
                nativeDownload ? undefined : version,
              )
            : undefined;
        if (protectedWeb && !owner) {
          authenticationRequired(response);
          return;
        }
        if (
          owner &&
          protectedWeb?.enterpriseAdmin &&
          (url.pathname === enterpriseCatalogPath || url.pathname === enterpriseConnectPath)
        ) {
          const lifecycle = protectedWeb.enterpriseLifecycle;
          await handleEnterprise(
            request,
            response,
            url,
            owner,
            protectedWeb.enterpriseAdmin,
            () => protectedWeb.authentication.adminAuthorization(request),
            lifecycle && {
              lifecycle,
              ...(protectedWeb.fileAuditor && { fileAuditor: protectedWeb.fileAuditor }),
              user: owner.user,
              authorize: () => protectedWeb.authentication.adminAuthorizationForOwner(owner),
            },
          );
          return;
        }
        if (!isRemote) {
          response.writeHead(404).end();
          return;
        }
        await handleRemote(request, response, url, owner);
        return;
      }

      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      const type = contentTypes[extname(path)];
      if (
        !['GET', 'HEAD'].includes(request.method ?? '') ||
        !type ||
        (path !== '/index.html' &&
          path !== '/manifest.webmanifest' &&
          !/^\/assets\/[\w.-]+$/u.test(path))
      ) {
        response.writeHead(404).end();
        return;
      }
      const content = await readFile(new URL(path.slice(1), root));
      if (path === '/index.html' && request.method === 'GET') guests?.ensure(request, response);
      response.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': externalUrl && path === '/index.html' ? 'no-store' : 'no-cache',
      });
      if (path === '/index.html') {
        const html = content.toString('utf8');
        const base = `<meta name="openscp-path-base" content="${pathBase}">`;
        const mode = protectedWeb ? '<meta name="openscp-mode" content="keycloak">' : '';
        response.end(html.replace('</head>', base + mode + '</head>'));
      } else {
        response.end(content);
      }
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(404).end();
    }
  };
};
