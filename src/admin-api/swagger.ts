import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { stripPathBase } from '../shared/path-base';

type Handler = (request: IncomingMessage, response: ServerResponse) => unknown;

const require = createRequire(import.meta.url);
const dist = dirname(require.resolve('swagger-ui-dist/package.json'));
const css = join(dist, 'swagger-ui.css');
const bundle = join(dist, 'swagger-ui-bundle.js');

const page = (pathBase: string) => `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenSCP Admin API</title>
  <link rel="stylesheet" href="${pathBase}/docs/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${pathBase}/docs/swagger-ui-bundle.js"></script>
  <script src="${pathBase}/docs/initialize.js"></script>
</body>
</html>`;

const initialize = (pathBase: string) => `window.ui = SwaggerUIBundle({
  dom_id: '#swagger-ui',
  url: '${pathBase}/openapi.json',
  persistAuthorization: false,
  validatorUrl: null,
  layout: 'BaseLayout'
});`;

export const withSwaggerUi = (handler: Handler, pathBase = '') => {
  const docsPage = page(pathBase);
  const initializeScript = initialize(pathBase);
  return async (request: IncomingMessage, response: ServerResponse) => {
    const url = URL.parse(request.url ?? '/', 'http://admin.invalid');
    const path =
      url?.origin === 'http://admin.invalid' ? stripPathBase(url.pathname, pathBase) : undefined;
    if (
      path !== '/docs' &&
      path !== '/docs/' &&
      path !== '/docs/swagger-ui.css' &&
      path !== '/docs/swagger-ui-bundle.js' &&
      path !== '/docs/initialize.js'
    ) {
      await handler(request, response);
      return;
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    if (path === '/docs') {
      response.writeHead(308, { Location: pathBase + '/docs/' }).end();
      return;
    }
    if (path === '/docs/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(docsPage);
      return;
    }
    if (path === '/docs/initialize.js') {
      response
        .writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
        .end(initializeScript);
      return;
    }
    try {
      const isCss = path === '/docs/swagger-ui.css';
      const asset = await readFile(isCss ? css : bundle);
      response
        .writeHead(200, {
          'Content-Type': isCss ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        })
        .end(asset);
    } catch {
      response
        .writeHead(503, { 'Content-Type': 'application/json' })
        .end('{"error":"service_unavailable"}');
    }
  };
};
