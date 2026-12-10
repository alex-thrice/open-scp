// @vitest-environment node
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminAudience, createKeycloakAuthentication } from '../../src/web-server/keycloak';
import { WebAuthentication } from '../../src/web-server/web-authentication';

const issuer = 'https://id.example.test/realms/openscp';
const publicUrl = 'https://web.example.test';
const clientId = 'openscp-web';
const user = 'trusted-subject';
const clientSecret = 'fixture-client-secret';
const keyId = 'signing-key';
const refresh = 'fixture-refresh-token';
let key: Awaited<ReturnType<typeof generateKeyPair>>;
let wrongKey: typeof key;
const cleanup: (() => Promise<void>)[] = [];

beforeAll(async () => {
  [key, wrongKey] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
});

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

const fixture = async ({ confidential = false, now = Date.now } = {}) => {
  const keys = [{ ...(await exportJWK(key.publicKey)), kid: keyId, alg: 'RS256', use: 'sig' }];
  const state = {
    nonce: '',
    challenge: '',
    tokenRequests: 0,
    refreshRequests: 0,
    codeUsed: false,
    wrongVerifier: false,
    wrongSignature: false,
    wrongNonce: false,
    wrongIssuer: false,
    wrongAudience: false,
    expiredId: false,
    wrongAccessOwner: false,
    missingAdminAudience: false,
    shortAccess: false,
    failRefresh: false,
    refreshGate: Promise.resolve(),
    accessToken: '',
    bearer: '',
  };
  const sign = (
    claims: Record<string, unknown>,
    options: {
      audience: string;
      seconds: number;
      subject?: string;
      issuer?: string;
      wrong?: boolean;
    },
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setIssuedAt()
      .setIssuer(options.issuer ?? issuer)
      .setAudience(options.audience)
      .setSubject(options.subject ?? user)
      .setExpirationTime(Math.floor(Date.now() / 1000) + options.seconds)
      .sign(options.wrong ? wrongKey.privateKey : key.privateKey);
  const transport: typeof fetch = async (input, init) => {
    const url = input.toString();
    if (url === issuer + '/.well-known/openid-configuration') {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + '/auth',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/keys',
        end_session_endpoint: issuer + '/logout',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url === issuer + '/keys') return Response.json({ keys });
    if (url !== issuer + '/token') throw new Error('Unexpected request');
    const body = new URLSearchParams(init?.body as URLSearchParams);
    const headers = new Headers(init?.headers);
    if (confidential) {
      const authorization = headers.get('Authorization');
      expect(authorization).toMatch(/^Basic /u);
      const encoded = Buffer.from(authorization?.slice(6) ?? '', 'base64').toString('utf8');
      const values = encoded
        .split(':')
        .map((value) => decodeURIComponent(value.replaceAll('+', ' ')));
      expect(values).toEqual([clientId, clientSecret]);
      expect(body.has('client_secret')).toBe(false);
    } else {
      expect(headers.has('Authorization')).toBe(false);
      expect(body.get('client_id')).toBe(clientId);
    }
    const refreshing = body.get('grant_type') === 'refresh_token';
    const refused = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    let idToken;
    if (refreshing) {
      state.refreshRequests++;
      await state.refreshGate;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (state.failRefresh || body.get('refresh_token') !== refresh) return refused();
    } else {
      state.tokenRequests++;
      const verifier = body.get('code_verifier') ?? '';
      if (
        state.codeUsed ||
        state.wrongVerifier ||
        body.get('code') !== 'keycloak-code' ||
        createHash('sha256').update(verifier).digest('base64url') !== state.challenge ||
        body.get('redirect_uri') !== publicUrl + '/auth/callback'
      ) {
        return refused();
      }
      state.codeUsed = true;
      idToken = await sign(
        { nonce: state.wrongNonce ? 'different-nonce' : state.nonce },
        {
          audience: state.wrongAudience ? 'unexpected-client' : clientId,
          seconds: state.expiredId ? -120 : 120,
          issuer: state.wrongIssuer ? 'https://other.example.test/realms/openscp' : issuer,
          wrong: state.wrongSignature,
        },
      );
    }
    const seconds = state.shortAccess && !refreshing ? 20 : 120;
    state.accessToken = await sign(
      { typ: 'Bearer', azp: clientId },
      {
        audience: state.missingAdminAudience ? 'account' : adminAudience,
        subject: state.wrongAccessOwner ? 'another-subject' : user,
        seconds,
      },
    );
    return Response.json({
      token_type: 'Bearer',
      access_token: state.accessToken,
      refresh_token: refresh,
      expires_in: seconds,
      ...(idToken === undefined ? {} : { id_token: idToken }),
    });
  };
  const provider = await createKeycloakAuthentication(
    {
      issuer,
      provider: 'keycloak',
      client: confidential
        ? { kind: 'confidential', id: clientId, secret: clientSecret }
        : { kind: 'public', id: clientId },
    },
    transport,
  );
  const auth = new WebAuthentication(provider, publicUrl, now);
  const server = createServer(async (incoming, response) => {
    if (incoming.url === '/backend-test') {
      try {
        state.bearer = (await auth.adminAuthorization(incoming)) ?? '';
        response.writeHead(state.bearer ? 204 : 401).end();
      } catch {
        response.writeHead(403).end();
      }
    } else if (!(await auth.handle(incoming, response))) {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, cookies?: string, method = 'GET', origin?: string) =>
    new Promise<{ status: number | undefined; target: string; cookies: string[]; body: string }>(
      (resolve, reject) => {
        request(
          {
            host: '127.0.0.1',
            port,
            path,
            method,
            agent: false,
            headers: {
              Host: new URL(publicUrl).host,
              ...(cookies ? { Cookie: cookies } : {}),
              ...(origin ? { Origin: origin } : {}),
            },
          },
          (response) => {
            response.setEncoding('utf8');
            let body = '';
            response.on('data', (chunk: string) => (body += chunk));
            response.once('error', reject);
            response.once('end', () =>
              resolve({
                status: response.statusCode,
                target: response.headers.location ?? '',
                cookies: response.headers['set-cookie'] ?? [],
                body,
              }),
            );
          },
        )
          .once('error', reject)
          .end();
      },
    );
  const begin = async () => {
    const login = await call('/auth/login?redirect_uri=https://evil.example.test');
    const location = new URL(login.target);
    state.nonce = location.searchParams.get('nonce') ?? '';
    state.challenge = location.searchParams.get('code_challenge') ?? '';
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('redirect_uri')).toBe(publicUrl + '/auth/callback');
    expect(location.href).not.toContain(clientSecret);
    const binding = login.cookies[0]?.split(';')[0];
    const path = '/auth/callback?code=keycloak-code&state=' + location.searchParams.get('state');
    return { binding, path };
  };
  return { state, call, begin };
};

describe('Keycloak web authentication', () => {
  it.each([false, true])(
    'completes secure login and logout (confidential=%s)',
    async (confidential) => {
      const environment = await fixture({ confidential });
      const { call, begin, state } = environment;
      expect((await call('/auth/me')).status).toBe(401);
      const { binding, path } = await begin();
      const wrongState = await call(path + 'wrong', binding);
      expect(wrongState.target).toBe('/auth/failed');
      expect(state.tokenRequests).toBe(0);
      expect((await call(path)).target).toBe('/auth/failed');
      const accepted = await call(path, binding);
      expect(accepted).toMatchObject({ status: 303, target: '/' });
      const header = accepted.cookies[1];
      expect(header).toMatch(/^__Host-openscp-session=[A-Za-z0-9_-]{43}; /u);
      expect(header).toContain('Secure; HttpOnly; SameSite=Lax');
      expect(header).not.toContain(state.accessToken);
      expect(header).not.toContain(refresh);
      const session = header?.split(';')[0];
      expect(session).not.toBe(binding);
      expect((await call(path, binding)).target).toBe('/auth/failed');
      expect(state.tokenRequests).toBe(1);

      const me = await call('/auth/me?userId=untrusted', session);
      expect(me.body).toBe(JSON.stringify({ issuer, subject: user }));
      expect((await call('/backend-test', session)).status).toBe(204);
      expect(state.bearer).toBe('Bearer ' + state.accessToken);
      expect((await call('/auth/logout', session, 'POST', 'https://elsewhere.test')).status).toBe(
        403,
      );
      const signedOut = await call('/auth/logout', session, 'POST', publicUrl);
      const logout = new URL(signedOut.target);
      expect(logout.origin).toBe(new URL(issuer).origin);
      expect(logout.searchParams.get('client_id')).toBe(clientId);
      expect(logout.searchParams.get('post_logout_redirect_uri')).toBe(
        publicUrl + '/auth/signed-out',
      );
      expect(logout.searchParams.has('id_token_hint')).toBe(false);
      expect((await call('/auth/me', session)).status).toBe(401);
    },
  );

  it.each([
    'wrongVerifier',
    'wrongNonce',
    'wrongSignature',
    'wrongIssuer',
    'wrongAudience',
    'expiredId',
    'wrongAccessOwner',
  ] as const)('rejects %s without creating a session', async (failure) => {
    const { call, begin, state } = await fixture();
    state[failure] = true;
    const { binding, path } = await begin();
    const rejected = await call(path, binding);
    expect(rejected.target).toBe('/auth/failed');
    expect(rejected.cookies).toHaveLength(1);
    expect(rejected.cookies[0]).toContain('Max-Age=0');
    expect((await call(path, binding)).target).toBe('/auth/failed');
    expect(state.tokenRequests).toBe(1);
  });

  it('only provides an Admin bearer for the configured audience', async () => {
    const { call, begin, state } = await fixture();
    state.missingAdminAudience = true;
    const { binding, path } = await begin();
    const { cookies } = await call(path, binding);
    const session = cookies[1]?.split(';')[0];
    expect((await call('/auth/me', session)).status).toBe(200);
    expect((await call('/backend-test', session)).status).toBe(403);
    expect(state.bearer).toBe('');
  });

  it.each([false, true])(
    'merges concurrent refreshes and invalidates on failure (%s)',
    async (fail) => {
      const { call, begin, state } = await fixture();
      state.shortAccess = true;
      state.failRefresh = fail;
      const { binding, path } = await begin();
      const { cookies } = await call(path, binding);
      const session = cookies[1]?.split(';')[0];
      const statuses = await Promise.all([call('/auth/me', session), call('/auth/me', session)]);
      expect(statuses.map((value) => value.status)).toEqual(fail ? [401, 401] : [200, 200]);
      expect((await call('/auth/me', session)).status).toBe(fail ? 401 : 200);
      expect(state.refreshRequests).toBe(1);
    },
  );

  it('rotates the session identifier on a new login', async () => {
    const { call, begin, state } = await fixture();
    const first = await begin();
    const firstSession = (await call(first.path, first.binding)).cookies[1]?.split(';')[0];
    expect(firstSession).toBeDefined();
    state.codeUsed = false;
    const second = await begin();
    const replacement = await call(second.path, [second.binding, firstSession].join('; '));
    const secondSession = replacement.cookies[1]?.split(';')[0];
    expect(secondSession).toBeDefined();
    expect(secondSession).not.toBe(firstSession);
    expect((await call('/auth/me', firstSession)).status).toBe(401);
    expect((await call('/auth/me', secondSession)).status).toBe(200);
  });

  it('does not restore a logged-out session when a refresh completes', async () => {
    const { call, begin, state } = await fixture();
    state.shortAccess = true;
    let release: () => void = () => undefined;
    state.refreshGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { binding, path } = await begin();
    const session = (await call(path, binding)).cookies[1]?.split(';')[0];
    expect(session).toBeDefined();
    const inFlight = call('/auth/me', session);
    try {
      await vi.waitFor(() => expect(state.refreshRequests).toBe(1));
      expect((await call('/auth/logout', session, 'POST', publicUrl)).status).toBe(303);
    } finally {
      release();
    }
    expect((await inFlight).status).toBe(401);
    expect((await call('/auth/me', session)).status).toBe(401);
  });

  it('expires login attempts and authenticated sessions', async () => {
    let now = Date.now();
    const { call, begin, state } = await fixture({ now: () => now });
    const expired = await begin();
    now += 5 * 60 * 1000;
    expect((await call(expired.path, expired.binding)).target).toBe('/auth/failed');
    expect(state.tokenRequests).toBe(0);
    const login = await begin();
    const { cookies } = await call(login.path, login.binding);
    now += 8 * 60 * 60 * 1000;
    expect((await call('/auth/me', cookies[1]?.split(';')[0])).status).toBe(401);
    expect(state.refreshRequests).toBe(0);
  });
});
