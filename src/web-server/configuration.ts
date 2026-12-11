import { readPathBase } from '@shared/path-base';

const configurationFields = [
  'OPENSCP_AUTH_PROVIDER',
  'OPENSCP_AUTH_ISSUER',
  'OPENSCP_AUTH_CLIENT_ID',
  'OPENSCP_AUTH_CLIENT_SECRET',
  'OPENSCP_ADMIN_URL',
  'OPENSCP_PUBLIC_URL',
] as const;

export interface KeycloakConfiguration {
  provider: 'keycloak';
  issuer: string;
  client: { kind: 'public'; id: string } | { kind: 'confidential'; id: string; secret: string };
}

type WebConfiguration =
  | { mode: 'standalone' }
  | { mode: 'guest'; publicUrl: string }
  | { mode: 'authenticated'; auth: KeycloakConfiguration; publicUrl?: string }
  | { mode: 'enterprise'; auth: KeycloakConfiguration; adminUrl: string; publicUrl?: string };

type ConfigurationResult =
  (WebConfiguration & { pathBase: string }) | { mode: 'invalid'; message: string };

const invalidConfiguration = (message: string): ConfigurationResult => ({
  mode: 'invalid',
  message,
});

const parseHttpsUrl = (value: string): URL | null => {
  const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@') || /[\s\\?#]/u.test(value)) return null;
  return URL.parse(value);
};

export const parseWebConfiguration = (
  environment: Readonly<NodeJS.ProcessEnv>,
): ConfigurationResult => {
  const {
    OPENSCP_AUTH_PROVIDER: provider,
    OPENSCP_AUTH_ISSUER: issuer,
    OPENSCP_AUTH_CLIENT_ID: clientId,
    OPENSCP_AUTH_CLIENT_SECRET: clientSecret,
    OPENSCP_ADMIN_URL: adminUrl,
    OPENSCP_PUBLIC_URL: publicUrl,
    OPENSCP_WEB_PATH_BASE: configuredPathBase,
  } = environment;
  let pathBase: string;
  try {
    pathBase = readPathBase(configuredPathBase, '/web');
  } catch {
    return invalidConfiguration('OPENSCP_WEB_PATH_BASE: нужен базовый путь приложения.');
  }

  for (const field of configurationFields) {
    if (environment[field]?.trim() === '') {
      return invalidConfiguration(`${field}: значение не может быть пустым.`);
    }
  }

  const hasAuthSettings = [provider, issuer, clientId, clientSecret].some(
    (value) => value !== undefined,
  );
  let auth: KeycloakConfiguration | undefined;
  if (hasAuthSettings) {
    if (provider !== undefined && provider !== 'keycloak') {
      return invalidConfiguration('OPENSCP_AUTH_PROVIDER: поддерживается только keycloak.');
    }
    if (issuer === undefined || clientId === undefined) {
      const required = [
        ...(issuer === undefined ? ['OPENSCP_AUTH_ISSUER'] : []),
        ...(clientId === undefined ? ['OPENSCP_AUTH_CLIENT_ID'] : []),
      ];
      return invalidConfiguration(`${required.join(', ')}: обязательные настройки входа.`);
    }

    const issuerUrl = parseHttpsUrl(issuer);
    const realm = issuerUrl && /\/realms\/([^/]+)$/u.exec(issuerUrl.pathname)?.[1];
    if (!realm || /%2f|%5c/iu.test(realm)) {
      return invalidConfiguration(
        'OPENSCP_AUTH_ISSUER: нужен полный HTTPS-адрес Keycloak, заканчивающийся на /realms/<realm>, без учётных данных, запроса и фрагмента.',
      );
    }
    auth = {
      provider: 'keycloak',
      issuer,
      client:
        clientSecret === undefined
          ? { kind: 'public', id: clientId }
          : { kind: 'confidential', id: clientId, secret: clientSecret },
    };
  } else if (adminUrl !== undefined) {
    return invalidConfiguration('OPENSCP_ADMIN_URL: требуется настройка входа.');
  }
  if (adminUrl !== undefined && !parseHttpsUrl(adminUrl)) {
    return invalidConfiguration(
      'OPENSCP_ADMIN_URL: нужен HTTPS-адрес без учётных данных, запроса и фрагмента.',
    );
  }
  const externalUrl = publicUrl === undefined ? undefined : parseHttpsUrl(publicUrl);
  if (externalUrl === null) {
    return invalidConfiguration(
      'OPENSCP_PUBLIC_URL: нужен HTTPS-адрес без учётных данных, запроса и фрагмента.',
    );
  }
  if (externalUrl && !['/', pathBase, pathBase + '/'].includes(externalUrl.pathname)) {
    return invalidConfiguration(
      'OPENSCP_PUBLIC_URL: путь должен совпадать с OPENSCP_WEB_PATH_BASE.',
    );
  }

  const resolvedPublicUrl = externalUrl && externalUrl.origin + pathBase;
  if (!auth) {
    return resolvedPublicUrl
      ? { mode: 'guest', pathBase, publicUrl: resolvedPublicUrl }
      : { mode: 'standalone', pathBase };
  }
  const publicSettings = resolvedPublicUrl ? { publicUrl: resolvedPublicUrl } : {};
  if (adminUrl !== undefined)
    return { mode: 'enterprise', auth, adminUrl, pathBase, ...publicSettings };
  return { mode: 'authenticated', auth, pathBase, ...publicSettings };
};
