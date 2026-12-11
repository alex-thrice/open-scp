import { readPathBase } from '../../shared/path-base';
import type { KeycloakConfiguration } from '../../web-server/configuration';

interface AdminUiConfiguration {
  auth: KeycloakConfiguration;
  publicUrl: URL;
  apiUrl: URL;
  pathBase: string;
  host: string;
  listenPort: number;
}

const required = (environment: NodeJS.ProcessEnv, name: string) => {
  const value = environment[name];
  if (!value || value.trim() !== value) throw new Error(`${name}: требуется значение`);
  return value;
};

const address = (name: string, value: string) => {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash || /\s/u.test(value)) {
    throw new Error(`${name}: нужен корректный URL без реквизитов, запроса и фрагмента`);
  }
  return url;
};

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export const parseAdminUiConfiguration = (environment: NodeJS.ProcessEnv): AdminUiConfiguration => {
  const issuer = required(environment, 'OPENSCP_ADMIN_ISSUER');
  const issuerUrl = address('OPENSCP_ADMIN_ISSUER', issuer);
  if (
    issuerUrl.protocol !== 'https:' ||
    !/\/realms\/[^/]+$/u.test(issuerUrl.pathname) ||
    issuerUrl.href !== issuer
  ) {
    throw new Error('OPENSCP_ADMIN_ISSUER: нужен точный HTTPS-адрес realm Keycloak');
  }

  const publicUrl = address(
    'OPENSCP_ADMIN_UI_PUBLIC_URL',
    required(environment, 'OPENSCP_ADMIN_UI_PUBLIC_URL'),
  );
  let pathBase: string;
  try {
    pathBase = readPathBase(environment.OPENSCP_ADMIN_UI_PATH_BASE, '/admin-ui');
  } catch {
    throw new Error('OPENSCP_ADMIN_UI_PATH_BASE: нужен корректный базовый путь');
  }
  if (
    publicUrl.protocol !== 'https:' ||
    (publicUrl.pathname !== '/' && publicUrl.pathname.replace(/\/$/u, '') !== pathBase)
  ) {
    throw new Error(
      'OPENSCP_ADMIN_UI_PUBLIC_URL: нужен HTTPS-адрес с заданным базовым путём или без пути',
    );
  }
  publicUrl.pathname = pathBase + '/';

  const apiUrl = address('OPENSCP_ADMIN_API_URL', required(environment, 'OPENSCP_ADMIN_API_URL'));
  const localHttp =
    apiUrl.protocol === 'http:' && (apiUrl.hostname === 'admin' || loopback.has(apiUrl.hostname));
  if (apiUrl.protocol !== 'https:' && !localHttp) {
    throw new Error('OPENSCP_ADMIN_API_URL: нужен адрес Admin API');
  }
  try {
    readPathBase(apiUrl.pathname, '/');
  } catch {
    throw new Error('OPENSCP_ADMIN_API_URL: нужен адрес Admin API с корректным базовым путём');
  }

  const id = environment.OPENSCP_ADMIN_UI_CLIENT_ID ?? 'openscp-admin-ui';
  const secret = environment.OPENSCP_ADMIN_UI_CLIENT_SECRET;
  const host = environment.OPENSCP_ADMIN_UI_HOST ?? '127.0.0.1';
  const port = environment.OPENSCP_ADMIN_UI_LISTEN_PORT ?? '8080';
  const listenPort = Number(port);
  if (!id || id.trim() !== id) throw new Error('OPENSCP_ADMIN_UI_CLIENT_ID: нужен ID клиента');
  if (secret !== undefined && !secret.trim()) {
    throw new Error('OPENSCP_ADMIN_UI_CLIENT_SECRET: пустой секрет клиента');
  }
  if (!host || host.trim() !== host) throw new Error('OPENSCP_ADMIN_UI_HOST: нужен адрес привязки');

  if (!/^\d{1,5}$/u.test(port) || listenPort < 1 || listenPort > 65535) {
    throw new Error('OPENSCP_ADMIN_UI_LISTEN_PORT: нужен порт от 1 до 65535');
  }

  return {
    auth: {
      provider: 'keycloak',
      issuer,
      client: secret === undefined ? { kind: 'public', id } : { kind: 'confidential', id, secret },
    },
    publicUrl,
    apiUrl,
    pathBase,
    host,
    listenPort,
  };
};
