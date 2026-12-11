import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { z } from 'zod';

const audience = 'openscp-admin-api';
export const adminRoles = [
  'catalog-admin',
  'catalog-checker',
  'access-admin',
  'audit-reader',
] as const;
export type AdminRole = (typeof adminRoles)[number];

export interface AdminPrincipal {
  issuer: string;
  subject: string;
  roles: AdminRole[];
}

export type AdminAuthenticator = (
  authorization: string | undefined,
) => Promise<AdminPrincipal | undefined>;

interface AdminAuthenticationOptions {
  issuer: string;
  authorizedClientIds: readonly string[];
}

export class AdminAuthenticationUnavailable extends Error {
  constructor() {
    super('Admin authentication is unavailable');
  }
}

const claims = z.object({
  iss: z.string().min(1),
  sub: z.string().min(1),
  typ: z.literal('Bearer'),
  azp: z.string().min(1),
  resource_access: z
    .object({
      [audience]: z.object({ roles: z.array(z.string()) }).optional(),
    })
    .optional(),
});

export const createAdminAuthenticator = (
  options: AdminAuthenticationOptions,
  transport: typeof fetch = globalThis.fetch,
): AdminAuthenticator => {
  const issuer = new URL(options.issuer);
  const allowedClients = new Set(options.authorizedClientIds);
  if (
    issuer.protocol !== 'https:' ||
    issuer.username ||
    issuer.password ||
    /[?#]/u.test(options.issuer) ||
    !/\/realms\/[^/]+$/u.test(issuer.pathname) ||
    allowedClients.size === 0 ||
    [...allowedClients].some((client) => !client.trim())
  ) {
    throw new Error('Invalid Admin API identity configuration');
  }

  const jwks = new URL(issuer.href + '/protocol/openid-connect/certs');
  const keys = createRemoteJWKSet(jwks, {
    timeoutDuration: 5000,
    [customFetch]: async (url, init) => {
      try {
        const response = await transport(url, { ...init, redirect: 'error' });
        if (response.status !== 200) throw new AdminAuthenticationUnavailable();
        return response;
      } catch {
        throw new AdminAuthenticationUnavailable();
      }
    },
  });

  return async (header) => {
    const token = /^Bearer +([\w-]+\.[\w-]+\.[\w-]+)$/iu.exec(header ?? '')?.[1];
    if (!token) return undefined;
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: options.issuer,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['iss', 'aud', 'sub', 'exp'],
      });
      const parsed = claims.safeParse(payload);
      if (!parsed.success || !allowedClients.has(parsed.data.azp)) return undefined;
      const { iss, sub, resource_access: access } = parsed.data;
      const granted = access?.[audience]?.roles ?? [];
      return {
        issuer: iss,
        subject: sub,
        roles: adminRoles.filter((role) => granted.includes(role)),
      };
    } catch (error) {
      if (error instanceof AdminAuthenticationUnavailable) throw error;
      return undefined;
    }
  };
};
