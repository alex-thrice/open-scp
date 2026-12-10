import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { handleRemote, isBrowserDownload } from './remote';

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};
const root = new URL('../web/', import.meta.url);
const server = createServer(async (request, response) => {
  const host = request.headers.host ?? '';
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu.test(host)) {
    response.writeHead(403).end();
    return;
  }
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
    const origin = 'http://' + host;
    const url = new URL(request.url ?? '/', origin);
    if (url.pathname.startsWith('/api/sftp/') || url.pathname.startsWith('/api/remote/')) {
      const nativeDownload =
        isBrowserDownload(request, url) && request.headers['sec-fetch-site'] === 'same-origin';
      if (
        (!nativeDownload && request.headers['x-openscp'] !== '1') ||
        (request.headers.origin && request.headers.origin !== origin) ||
        (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')
      ) {
        response.writeHead(403).end();
        return;
      }
      await handleRemote(request, response, url);
      return;
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const type = contentTypes[extname(path)];
    if (
      !['GET', 'HEAD'].includes(request.method ?? '') ||
      !type ||
      (path !== '/index.html' && !/^\/assets\/[\w.-]+$/u.test(path))
    ) {
      response.writeHead(404).end();
      return;
    }
    const content = await readFile(new URL(path.slice(1), root));
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    response.end(content);
  } catch {
    if (response.headersSent) response.destroy();
    else response.writeHead(404).end();
  }
});

// Для больших файлов учитываем только простой при чтении тела запроса.
server.requestTimeout = 0;
server.listen(8080, process.env.OPENSCP_WEB_HOST ?? '127.0.0.1');
