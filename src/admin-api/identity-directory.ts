import { z } from 'zod';
import {
  directoryExternalIdSchema,
  directoryQuerySchema,
  type DirectoryDetail,
  type DirectoryGroup,
  type DirectoryPage,
  type DirectoryQuery,
  type DirectoryUser,
} from '../shared/admin-directory';

export interface IdentityDirectory {
  listUsers(query: DirectoryQuery): Promise<DirectoryPage<DirectoryUser>>;
  listGroups(query: DirectoryQuery): Promise<DirectoryPage<DirectoryGroup>>;
  user(id: string): Promise<DirectoryDetail<DirectoryUser> | null>;
  group(id: string): Promise<DirectoryDetail<DirectoryGroup> | null>;
  userGroups(id: string, query: DirectoryQuery): Promise<DirectoryPage<DirectoryGroup> | null>;
  groupMembers(id: string, query: DirectoryQuery): Promise<DirectoryPage<DirectoryUser> | null>;
  groupChildren(id: string, query: DirectoryQuery): Promise<DirectoryPage<DirectoryGroup> | null>;
  resolveSubject(issuer: string, sub: string): Promise<DirectoryDetail<DirectoryUser> | null>;
}

export class IdentityDirectoryUnavailable extends Error {
  constructor() {
    super('Identity directory is unavailable');
  }
}

export class IdentityDirectoryQueryTooBroad extends Error {
  constructor() {
    super('Identity directory result exceeds the sorting limit');
  }
}

interface KeycloakIdentityDirectoryOptions {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

interface ServiceToken {
  value: string;
  refreshAt: number;
}

const serviceTokenResponse = z.object({
  access_token: z
    .string()
    .max(16_384)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/u),
  token_type: z.string().regex(/^Bearer$/iu),
  expires_in: z.number().int().positive(),
});

const userRepresentation = z.object({
  id: directoryExternalIdSchema,
  username: z.string().min(1),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  email: z.string().nullish(),
  enabled: z.boolean(),
});

const groupRepresentation = z.object({
  id: directoryExternalIdSchema,
  name: z.string().min(1),
  path: z.string().nullish(),
  parentId: directoryExternalIdSchema.nullish(),
});

const requestTimeout = 5000;
const maxTokenLifetime = 60_000;
const maxSortableGroups = 10_000;

const compare = (left: string, right: string) => {
  if (left < right) return -1;
  return left > right ? 1 : 0;
};

const compareGroups = (left: DirectoryGroup, right: DirectoryGroup) =>
  compare(left.path ?? left.name, right.path ?? right.name) ||
  compare(left.externalId, right.externalId);

const discard = (response: Response) => {
  void response.body?.cancel().catch(() => undefined);
};

const readJson = async <T>(response: Response, schema: z.ZodType<T>): Promise<T> => {
  if (response.status !== 200) {
    discard(response);
    throw new IdentityDirectoryUnavailable();
  }
  try {
    return schema.parse(await response.json());
  } catch {
    throw new IdentityDirectoryUnavailable();
  }
};

const identifier = (id: string) => encodeURIComponent(directoryExternalIdSchema.parse(id));

export const createKeycloakIdentityDirectory = (
  options: KeycloakIdentityDirectoryOptions,
  transport: typeof fetch = globalThis.fetch,
): IdentityDirectory => {
  const issuer = URL.parse(options.issuer);
  const realmMatch = issuer && /^(.*)\/realms\/([^/]+)$/u.exec(issuer.pathname);
  if (
    !issuer ||
    issuer.protocol !== 'https:' ||
    issuer.href !== options.issuer ||
    issuer.pathname.startsWith('//') ||
    issuer.username ||
    issuer.password ||
    /[?#]/u.test(options.issuer) ||
    !realmMatch?.[2] ||
    /%2f|%5c/iu.test(realmMatch[2]) ||
    !options.clientId.trim() ||
    !options.clientSecret.trim()
  ) {
    throw new Error('Invalid Keycloak directory configuration');
  }

  const tokenUrl = new URL(issuer.href + '/protocol/openid-connect/token');
  const realmBase = new URL(issuer.origin);
  realmBase.pathname = `${realmMatch[1]}/admin/realms/${realmMatch[2]}/`;
  let cachedToken: ServiceToken | undefined;
  let requestingToken: Promise<ServiceToken> | undefined;

  const request = async (url: URL, init: RequestInit) => {
    try {
      return await transport(url, {
        ...init,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeout),
      });
    } catch {
      throw new IdentityDirectoryUnavailable();
    }
  };

  const exchangeToken = async () => {
    const startedAt = Date.now();
    const response = await request(tokenUrl, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: options.clientId,
        client_secret: options.clientSecret,
      }),
    });
    const parsed = await readJson(response, serviceTokenResponse);
    const lifetime = Math.min(maxTokenLifetime, parsed.expires_in * 1000);
    const refreshAt = startedAt + lifetime - Math.min(5000, Math.floor(lifetime / 2));
    return { value: parsed.access_token, refreshAt };
  };

  const currentToken = () => {
    if (cachedToken && cachedToken.refreshAt > Date.now()) return Promise.resolve(cachedToken);
    requestingToken ??= exchangeToken()
      .then((token) => {
        cachedToken = token;
        return token;
      })
      .finally(() => {
        requestingToken = undefined;
      });
    return requestingToken;
  };

  const readAdmin = async (path: string, query?: URLSearchParams) => {
    const url = new URL(path, realmBase);
    if (query) url.search = query.toString();
    const readWith = (token: ServiceToken) =>
      request(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token.value}` },
      });
    const first = await currentToken();
    const response = await readWith(first);
    if (response.status !== 401) return response;
    discard(response);
    if (cachedToken === first) cachedToken = undefined;
    const second = await currentToken();
    const retry = await readWith(second);
    if (retry.status === 401 && cachedToken === second) cachedToken = undefined;
    return retry;
  };

  const userSchema = userRepresentation.transform<DirectoryUser>(
    ({ id: externalId, username, firstName, lastName, email, enabled }) => ({
      issuer: options.issuer,
      externalId,
      username,
      firstName: firstName ?? null,
      lastName: lastName ?? null,
      email: email ?? null,
      enabled,
    }),
  );

  const groupSchema = groupRepresentation.transform<DirectoryGroup>(
    ({ id: externalId, name, path, parentId }) => ({
      issuer: options.issuer,
      externalId,
      name,
      path: path ?? null,
      parentId: parentId ?? null,
    }),
  );

  const detail = async <T extends { externalId: string }>(
    collection: 'users' | 'groups',
    id: string,
    itemSchema: z.ZodType<T>,
  ): Promise<DirectoryDetail<T> | null> => {
    const response = await readAdmin(`${collection}/${identifier(id)}`);
    if (response.status === 404) {
      discard(response);
      return null;
    }
    const item = await readJson(response, itemSchema);
    if (item.externalId !== id) throw new IdentityDirectoryUnavailable();
    return { item, refreshedAt: new Date().toISOString() };
  };

  const page = async <T>(
    path: string,
    query: DirectoryQuery,
    itemSchema: z.ZodType<T>,
    extra: Record<string, string>,
    allowMissing: boolean,
    order?: (left: T, right: T) => number,
  ): Promise<DirectoryPage<T> | null> => {
    const { offset, limit, search } = directoryQuerySchema.parse(query);
    // Keycloak не гарантирует порядок одноимённых групп между страницами.
    const requested = order ? maxSortableGroups + 1 : limit + 1;
    const params = new URLSearchParams({
      first: String(order ? 0 : offset),
      max: String(requested),
      briefRepresentation: 'true',
      ...extra,
    });
    if (search) params.set('search', search);
    const response = await readAdmin(path, params);
    if (allowMissing && response.status === 404) {
      discard(response);
      return null;
    }
    const items = await readJson(response, z.array(itemSchema));
    if (order && items.length > maxSortableGroups) throw new IdentityDirectoryQueryTooBroad();
    if (items.length > requested) throw new IdentityDirectoryUnavailable();
    const start = order ? offset : 0;
    if (order) items.sort(order);
    return {
      items: items.slice(start, start + limit),
      offset,
      limit,
      hasMore: items.length > start + limit,
      refreshedAt: new Date().toISOString(),
    };
  };

  const listing = async <T>(
    path: 'users' | 'groups',
    query: DirectoryQuery,
    itemSchema: z.ZodType<T>,
    extra: Record<string, string>,
    order?: (left: T, right: T) => number,
  ): Promise<DirectoryPage<T>> => {
    const result = await page(path, query, itemSchema, extra, false, order);
    if (!result) throw new IdentityDirectoryUnavailable();
    return result;
  };

  const user = (id: string) => detail('users', id, userSchema);
  return {
    listUsers: (query) => listing('users', query, userSchema, {}),
    listGroups: (query) =>
      listing(
        'groups',
        query,
        groupSchema,
        { populateHierarchy: 'false', subGroupsCount: 'false' },
        query.search?.trim() ? compareGroups : undefined,
      ),
    user,
    group: (id) => detail('groups', id, groupSchema),
    userGroups: (id, query) =>
      page(`users/${identifier(id)}/groups`, query, groupSchema, {}, true, compareGroups),
    groupMembers: (id, { offset, limit }) =>
      page(`groups/${identifier(id)}/members`, { offset, limit }, userSchema, {}, true),
    groupChildren: (id, query) =>
      page(
        `groups/${identifier(id)}/children`,
        query,
        groupSchema,
        { subGroupsCount: 'false' },
        true,
      ),
    resolveSubject: async (issuer, sub) =>
      issuer === options.issuer && directoryExternalIdSchema.safeParse(sub).success
        ? user(sub)
        : null,
  };
};
