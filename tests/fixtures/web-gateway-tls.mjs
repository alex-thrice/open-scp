import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { request as proxyRequest } from 'node:http';
import { createServer } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { startWebDavFixture } from './webdav-fixture.ts';

const runtime = join(dirname(fileURLToPath(import.meta.url)), 'runtime');
mkdirSync(runtime, { recursive: true });
const certificate = join(runtime, 'web-gateway-ca.pem');
const bundled = 'C:/Program Files/Git/usr/bin/openssl.exe';
// В файл попадает только открытый сертификат. Тестовый закрытый ключ живёт в этом процессе.
const key = execFileSync(
  existsSync(bundled) ? bundled : 'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=OpenSCP test gateway',
    '-addext',
    'subjectAltName=DNS:host.docker.internal,DNS:localhost,IP:127.0.0.1',
    '-keyout',
    '-',
    '-out',
    certificate,
  ],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);
const tls = { key, cert: readFileSync(certificate) };
const dav = await startWebDavFixture();
dav.entries.set('/WebDAV файл.txt', { kind: 'file', content: Buffer.from('OpenSCP WebDAV') });
dav.entries.set('/readonly', { kind: 'directory', content: Buffer.alloc(0) });
dav.entries.set('/readonly/read-only.txt', { kind: 'file', content: Buffer.from('Read only') });

function serve(port, upstreamPort, isWebDav) {
  const server = createServer(tls, (request, response) => {
    if (isWebDav && !['PROPFIND', 'GET', 'HEAD'].includes(request.method)) {
      let paths;
      try {
        paths = [request.url, request.headers.destination]
          .filter(Boolean)
          .map((path) => decodeURIComponent(new URL(path, 'https://localhost').pathname));
      } catch {
        request.resume();
        response.writeHead(400).end();
        return;
      }
      if (paths.some((path) => /^\/readonly(?:\/|$)/u.test(path))) {
        request.resume();
        response.writeHead(403).end();
        return;
      }
    }
    // Подпись S3 включает Host, путь и query string исходного запроса.
    const upstream = proxyRequest(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (result) => {
        response.writeHead(result.statusCode, result.headers);
        result.on('error', () => response.destroy());
        result.pipe(response);
      },
    );
    upstream.on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  server.listen(port, '127.0.0.1', () => console.log('TLS fixture ready on 127.0.0.1:' + port));
}

serve(29443, 29000, false);
serve(29444, Number(new URL(dav.endpoint).port), true);
