import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import {
  adminDirectorySchemas,
  parseAdminDirectoryRequest,
} from '../../shared/admin-directory-routing';
import { readPathBase, resolvePathUnderBase, stripPathBase } from '../../shared/path-base';
import type { WebAuthentication } from '../../web-server/web-authentication';
import { adminResponses } from '../api-contract';
import {
  buildAuditTarget,
  catalogError,
  catalogRoute,
  emptyCatalogResponse,
  readCatalogBody,
} from './catalog-proxy';

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const maxResponse = 2 * 1024 * 1024;
const requestTimeout = 5000;
const readinessTimeout = 2500;
const authActions = new Set(['/auth/login', '/auth/callback', '/auth/failed', '/auth/signed-out']);

interface HandlerOptions {
  authentication: Pick<
    WebAuthentication,
    'session' | 'matchesSessionVersion' | 'adminAuthorization' | 'handle'
  >;
  publicUrl: URL;
  apiUrl: URL;
  staticRoot: URL;
  listenPort?: number;
  draining?: AbortSignal;
  transport?: typeof fetch;
}

const json = (response: ServerResponse, status: number, data: unknown, head = false) =>
  response
    .writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(head ? undefined : JSON.stringify(data));

const error = (response: ServerResponse, status: number, code: string) =>
  json(response, status, { error: code });

const controls = (request: IncomingMessage, origin: string) =>
  request.headers['x-openscp'] === '1' &&
  (request.headers.origin === undefined || request.headers.origin === origin) &&
  (request.headers['sec-fetch-site'] === undefined ||
    request.headers['sec-fetch-site'] === 'same-origin');

const version = (request: IncomingMessage) => {
  const value = request.headers['x-openscp-session-version'];
  return typeof value === 'string' ? value : undefined;
};

const readJson = async (result: Response): Promise<unknown> => {
  if (
    !result.headers.get('Content-Type')?.toLowerCase().startsWith('application/json') ||
    !result.body
  ) {
    throw new Error('Unexpected Admin API response');
  }
  const reader = result.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let data = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxResponse) throw new Error('Admin API response too large');
      data += decoder.decode(part.value, { stream: true });
    }
    data += decoder.decode();
    return JSON.parse(data) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
};

export const createAdminUiHandler = ({
  authentication,
  publicUrl,
  apiUrl,
  staticRoot,
  transport = globalThis.fetch,
  listenPort = 8080,
  draining,
}: HandlerOptions) => {
  const pathBase = readPathBase(publicUrl.pathname, '/');
  const index = new URL('index.html', staticRoot);
  const readinessUrl = resolvePathUnderBase(apiUrl, '/health/ready');
  const probeReadiness = async (signal: AbortSignal) => {
    const artifact = await readFile(index, { signal });
    if (!artifact.length || signal.aborted) return false;
    const upstream = await transport(readinessUrl, { redirect: 'error', signal });
    void upstream.body?.cancel().catch(() => undefined);
    return upstream.ok && !signal.aborted;
  };
  const checkReadiness = () => {
    const timeout = AbortSignal.timeout(readinessTimeout);
    const signal = draining ? AbortSignal.any([draining, timeout]) : timeout;
    return new Promise<boolean>((resolve) => {
      const finish = (result: boolean) => {
        signal.removeEventListener('abort', unavailable);
        resolve(result);
      };
      const unavailable = () => finish(false);
      if (signal.aborted) {
        unavailable();
        return;
      }
      signal.addEventListener('abort', unavailable, { once: true });
      void probeReadiness(signal).then(finish, unavailable);
    });
  };
  let pendingReadiness: Promise<boolean> | undefined;
  const ready = () => {
    if (draining?.aborted) return false;
    pendingReadiness ??= checkReadiness().finally(() => {
      pendingReadiness = undefined;
    });
    return pendingReadiness;
  };

  return async (request: IncomingMessage, response: ServerResponse) => {
    const origin = publicUrl.origin;
    const url = URL.parse(request.url ?? '/', origin);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    if (
      !url ||
      url.origin !== origin ||
      !request.url?.startsWith('/') ||
      request.url.startsWith('//')
    ) {
      error(response, 404, 'not_found');
      return;
    }
    const get = request.method === 'GET';
    const head = request.method === 'HEAD';
    const path = stripPathBase(url.pathname, pathBase);
    const healthPath = path === '/health/live' || path === '/health/ready';
    if (
      request.headers.host !== publicUrl.host &&
      !(
        healthPath &&
        ['localhost', '127.0.0.1', '[::1]'].some(
          (host) => request.headers.host === host + ':' + listenPort,
        )
      )
    ) {
      error(response, 403, 'forbidden');
      return;
    }

    if (path === undefined) {
      error(response, 404, 'not_found');
      return;
    }
    if ((get || head) && url.pathname === pathBase) {
      response.writeHead(308, { Location: pathBase + '/' + url.search }).end();
      return;
    }

    if (healthPath) {
      if ((!get && !head) || request.url !== url.pathname) {
        error(response, 404, 'not_found');
        return;
      }
      if (path === '/health/live') {
        json(response, 200, { status: 'ok' }, head);
        return;
      }
      if ((await ready()) && !draining?.aborted) json(response, 200, { status: 'ok' }, head);
      else json(response, 503, { error: 'service_unavailable' }, head);
      return;
    }

    const sessionVersion = version(request);
    if (path === '/auth/me' || path === '/auth/logout') {
      if (url.search || !controls(request, origin)) {
        error(response, 403, 'forbidden');
        return;
      }
      if (path === '/auth/me' && get) {
        const session = await authentication.session(request);
        if (session) json(response, 200, { sessionVersion: session.version });
        else error(response, 401, 'unauthenticated');
        return;
      }
      if (path === '/auth/logout' && request.method === 'POST') {
        if (request.headers.origin !== origin) {
          error(response, 403, 'forbidden');
        } else if (!authentication.matchesSessionVersion(request, sessionVersion)) {
          error(response, 401, 'unauthenticated');
        } else {
          await authentication.handle(request, response);
        }
        return;
      }
      error(response, 405, 'method_not_allowed');
      return;
    }
    if (get && authActions.has(path)) {
      await authentication.handle(request, response);
      return;
    }

    url.pathname = path;
    const directoryRequest = parseAdminDirectoryRequest(url);
    const directory = directoryRequest?.kind === 'allowed' ? directoryRequest : undefined;
    const catalogMethods = catalogRoute(url.pathname);
    const catalog =
      catalogMethods && request.method && Object.hasOwn(catalogMethods, request.method)
        ? catalogMethods[request.method]
        : undefined;
    const schema =
      catalog?.response ??
      (directory
        ? adminDirectorySchemas[directory.route.operation]
        : adminResponses.get(url.pathname));
    if (schema || directoryRequest || catalogMethods) {
      if (catalogMethods ? !catalog : !get) {
        if (catalogMethods) response.setHeader('Allow', Object.keys(catalogMethods).join(', '));
        error(response, 405, 'method_not_allowed');
        return;
      }
      if (
        (!directoryRequest && !catalog?.auditQuery && url.search) ||
        !controls(request, origin) ||
        (catalog && !get && request.headers.origin !== origin)
      ) {
        error(response, 403, 'forbidden');
        return;
      }
      const target = catalog?.auditQuery
        ? buildAuditTarget(url)
        : (directory?.target ?? url.pathname);
      if (target === undefined || (!schema && catalog?.status !== 204)) {
        error(response, 400, 'invalid_request');
        return;
      }
      const session = sessionVersion && (await authentication.session(request, sessionVersion));
      if (!session) {
        error(response, 401, 'unauthenticated');
        return;
      }
      try {
        const authorization = await authentication.adminAuthorization(request);
        if (!authorization || session.signal.aborted) {
          error(response, 401, 'unauthenticated');
          return;
        }
        const input = catalog
          ? await readCatalogBody(request, catalog.body, catalog.optionalBody)
          : undefined;
        if (input && input.kind !== 'valid') {
          request.resume();
          error(
            response,
            input.kind === 'too_large' ? 413 : 400,
            input.kind === 'too_large' ? 'payload_too_large' : 'invalid_request',
          );
          return;
        }
        if (session.signal.aborted) {
          error(response, 401, 'unauthenticated');
          return;
        }
        const body = input?.body;
        const result = await transport(resolvePathUnderBase(apiUrl, target), {
          ...(catalog && request.method ? { method: request.method } : {}),
          ...(body === undefined ? {} : { body }),
          headers: {
            Accept: 'application/json',
            Authorization: authorization,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          redirect: 'error',
          signal: AbortSignal.any([
            session.signal,
            AbortSignal.timeout(catalog?.timeout ?? requestTimeout),
          ]),
        });
        if (result.status !== (catalog?.status ?? 200)) {
          if (catalog) {
            const problem = await readJson(result).catch(() => undefined);
            await result.body?.cancel().catch(() => undefined);
            const [status, code] = catalogError(result.status, problem);
            error(response, status, code);
            return;
          }
          if (directory && (result.status === 400 || result.status === 503)) {
            const body = await readJson(result).catch(() => undefined);
            const code =
              typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
            if (result.status === 400) {
              error(response, 400, code === 'directory_query_too_broad' ? code : 'invalid_request');
            } else {
              error(
                response,
                503,
                code === 'directory_not_configured' ? code : 'directory_unavailable',
              );
            }
            return;
          }
          await result.body?.cancel();
          if (result.status === 401) error(response, 401, 'unauthenticated');
          else if (result.status === 403) error(response, 403, 'forbidden');
          else if (directory && result.status === 404) error(response, 404, 'not_found');
          else error(response, 503, directory ? 'directory_unavailable' : 'service_unavailable');
          return;
        }
        if (catalog?.status === 204) {
          if (session.signal.aborted) error(response, 401, 'unauthenticated');
          else emptyCatalogResponse(response);
          return;
        }
        if (!schema) throw new Error('Missing Admin API response schema');
        const output = schema.parse(await readJson(result));
        if (session.signal.aborted) error(response, 401, 'unauthenticated');
        else json(response, catalog?.status ?? 200, output);
      } catch {
        if (session.signal.aborted) error(response, 401, 'unauthenticated');
        else {
          error(
            response,
            503,
            catalog
              ? 'catalog_unavailable'
              : directory
                ? 'directory_unavailable'
                : 'service_unavailable',
          );
        }
      }
      return;
    }

    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const mimeType = contentTypes[extname(pathname)];
    if (
      (!get && !head) ||
      !mimeType ||
      (pathname !== '/index.html' && !/^\/assets\/[\w.-]+$/u.test(pathname))
    ) {
      error(response, 404, 'not_found');
      return;
    }
    try {
      const content = await readFile(new URL(pathname.slice(1), staticRoot));
      const body =
        pathname === '/index.html'
          ? content
              .toString('utf8')
              .replace('</head>', `<meta name="openscp-path-base" content="${pathBase}"></head>`)
          : content;
      response
        .writeHead(200, {
          'Content-Type': mimeType,
          ...(pathname.startsWith('/assets/') && {
            'Cache-Control': 'public, max-age=31536000, immutable',
          }),
        })
        .end(head ? undefined : body);
    } catch {
      error(response, 404, 'not_found');
    }
  };
};
