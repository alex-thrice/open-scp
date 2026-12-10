import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import * as oidc from 'openid-client';
import type { KeycloakConfiguration } from './configuration';

const algorithm = 'RS256';
export const adminAudience = 'openscp-admin-api';

export interface Identity {
  issuer: string;
  subject: string;
}

export interface LoginChallenge {
  state: string;
  nonce: string;
  verifier: string;
}

export interface AuthenticationTokens {
  identity: Identity;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken?: string;
}

export interface AuthenticationProvider {
  authorizationUrl(callback: URL, challenge: LoginChallenge): Promise<URL>;
  redeem(callback: URL, challenge: LoginChallenge): Promise<AuthenticationTokens>;
  refresh(tokens: AuthenticationTokens): Promise<AuthenticationTokens>;
  logoutUrl(signedOut: URL): URL;
  adminAuthorization(tokens: AuthenticationTokens): Promise<string>;
}

const issuerEndpoint = (issuer: URL, value: string | undefined) => {
  const url = value && URL.parse(value);
  if (!url || url.origin !== issuer.origin || url.username || url.password || url.hash) {
    throw new Error('Invalid Keycloak endpoint');
  }
  return url;
};

const identity = (issuer: string, subject: unknown): Identity => {
  if (typeof subject !== 'string' || subject.length === 0) throw new Error('Invalid subject');
  return { issuer, subject };
};

const sameIdentity = (first: Identity, second: Identity) =>
  first.issuer === second.issuer && first.subject === second.subject;

const accessTokenVerifier = (issuer: string, jwksUri: URL, request: typeof fetch) => {
  const keys = createRemoteJWKSet(jwksUri, { [customFetch]: request });
  return async (token: string, audience?: string) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      algorithms: [algorithm],
      requiredClaims: ['iss', 'sub', 'exp'],
      ...(audience === undefined ? {} : { audience }),
    });
    if (payload.typ !== 'Bearer' || typeof payload.exp !== 'number') {
      throw new Error('Invalid Keycloak access token');
    }
    return {
      identity: identity(issuer, payload.sub),
      expiresAt: payload.exp * 1000,
      clientId: payload.azp,
    };
  };
};

export const createKeycloakAuthentication = async (
  options: KeycloakConfiguration,
  transport: typeof fetch = globalThis.fetch,
): Promise<AuthenticationProvider> => {
  const issuer = new URL(options.issuer);
  if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.hash) {
    throw new Error('Invalid Keycloak issuer');
  }

  const request: typeof fetch = (input, init) => {
    const location = input instanceof Request ? input.url : input.toString();
    return transport(issuerEndpoint(issuer, location), { ...init, redirect: 'error' });
  };
  const oidcFetch: oidc.CustomFetch = (url, { body, ...init }) => {
    const requestBody = body instanceof Uint8Array ? Uint8Array.from(body).buffer : body;
    return request(url, { ...init, ...(requestBody === undefined ? {} : { body: requestBody }) });
  };
  const clientAuth =
    options.client.kind === 'confidential'
      ? oidc.ClientSecretBasic(options.client.secret)
      : oidc.None();
  const clientId = options.client.id;
  const config = await oidc.discovery(
    issuer,
    clientId,
    { id_token_signed_response_alg: algorithm },
    clientAuth,
    { [oidc.customFetch]: oidcFetch, timeout: 5, execute: [oidc.enableNonRepudiationChecks] },
  );
  const metadata = config.serverMetadata();
  if (metadata.issuer !== options.issuer) throw new Error('Unexpected Keycloak issuer');
  issuerEndpoint(issuer, metadata.authorization_endpoint);
  issuerEndpoint(issuer, metadata.token_endpoint);
  issuerEndpoint(issuer, metadata.end_session_endpoint);
  const verifyAccess = accessTokenVerifier(
    options.issuer,
    issuerEndpoint(issuer, metadata.jwks_uri),
    request,
  );

  const acceptTokens = async (
    result: Pick<
      Awaited<ReturnType<typeof oidc.refreshTokenGrant>>,
      'access_token' | 'refresh_token' | 'claims'
    >,
    expected: Identity,
    fallbackRefresh?: string,
  ): Promise<AuthenticationTokens> => {
    const id = result.claims();
    if (id && !sameIdentity(identity(id.iss, id.sub), expected)) {
      throw new Error('Unexpected Keycloak identity');
    }
    const access = await verifyAccess(result.access_token);
    if (!sameIdentity(access.identity, expected) || access.clientId !== clientId) {
      throw new Error('Unexpected Keycloak access token owner');
    }
    const refreshToken = result.refresh_token ?? fallbackRefresh;
    return {
      identity: expected,
      accessToken: result.access_token,
      accessExpiresAt: access.expiresAt,
      ...(refreshToken === undefined ? {} : { refreshToken }),
    };
  };

  return {
    authorizationUrl: async (callback, challenge) =>
      oidc.buildAuthorizationUrl(config, {
        redirect_uri: callback.href,
        scope: 'openid',
        state: challenge.state,
        nonce: challenge.nonce,
        code_challenge_method: 'S256',
        code_challenge: await oidc.calculatePKCECodeChallenge(challenge.verifier),
      }),
    redeem: async (callback, challenge) => {
      const result = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: challenge.state,
        expectedNonce: challenge.nonce,
        pkceCodeVerifier: challenge.verifier,
      });
      const claims = result.claims();
      if (!claims) throw new Error('Missing Keycloak identity');
      return acceptTokens(result, identity(claims.iss, claims.sub));
    },
    refresh: async (tokens) => {
      if (!tokens.refreshToken) throw new Error('Missing refresh token');
      const result = await oidc.refreshTokenGrant(config, tokens.refreshToken);
      return acceptTokens(result, tokens.identity, tokens.refreshToken);
    },
    logoutUrl: (signedOut) =>
      oidc.buildEndSessionUrl(config, {
        client_id: clientId,
        post_logout_redirect_uri: signedOut.href,
      }),
    adminAuthorization: async (tokens) => {
      const access = await verifyAccess(tokens.accessToken, adminAudience);
      if (!sameIdentity(access.identity, tokens.identity) || access.clientId !== clientId) {
        throw new Error('Unexpected Admin API token owner');
      }
      return `Bearer ${tokens.accessToken}`;
    },
  };
};
