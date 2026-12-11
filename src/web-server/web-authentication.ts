import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessAuditInput } from '@shared/enterprise-operations';
import { readPathBase, stripPathBase } from '../shared/path-base';
import type { CorporateSessionContext } from './enterprise-lifecycle';
import type {
  AuthenticationProvider,
  AuthenticationTokens,
  Identity,
  LoginChallenge,
} from './keycloak';
import type { StorageProvisioning } from './storage-provisioning';

const loginLifetime = 5 * 60 * 1000;
const sessionLifetime = 8 * 60 * 60 * 1000;
const refreshAhead = 30 * 1000;
const maxPending = 512;
const maxSessions = 2048;

interface PendingLogin {
  challenge: LoginChallenge;
  expiresAt: number;
  consumed?: boolean;
}

interface Session {
  tokens: AuthenticationTokens;
  expiresAt: number;
  controller: AbortController;
  owner: WebSessionOwner;
  refresh?: Promise<AuthenticationTokens | undefined>;
}

interface WebSessionOwner {
  readonly signal: AbortSignal;
  readonly version: string;
  readonly user: CorporateSessionContext['user'];
}

const identifier = () => randomBytes(32).toString('base64url');

const readCookie = (request: IncomingMessage, name: string) => {
  const matches = request.headers.cookie
    ?.split(';')
    .map((item) => item.trim())
    .filter((item) => item.startsWith(name + '='));
  if (matches?.length !== 1) return undefined;
  const value = matches[0]?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : undefined;
};

const cookie = (name: string, value: string, lifetime: number) =>
  `${name}=${value}; Path=/; Max-Age=${Math.floor(lifetime / 1000)}; Secure; HttpOnly; SameSite=Lax`;

const redirect = (response: ServerResponse, target: string | URL) =>
  response.writeHead(303, { Location: target.toString() }).end();

export class WebAuthentication {
  private readonly loginCookie: string;
  private readonly sessionCookie: string;
  private readonly origin: string;
  private readonly host: string;
  private readonly pathBase: string;
  private readonly callback: URL;
  private readonly signedOut: URL;
  private readonly pending = new Map<string, PendingLogin>();
  private readonly sessions = new Map<string, Session>();
  private readonly ownerIds = new WeakMap<WebSessionOwner, string>();

  constructor(
    private readonly provider: AuthenticationProvider,
    publicUrl: string,
    private readonly now = Date.now,
    private readonly provisionStorage?: (identity: Identity) => StorageProvisioning,
    cookiePrefix = 'openscp',
    private readonly audit?: (input: Omit<AccessAuditInput, 'requestId'>) => void,
    private readonly auditIssuer?: string,
  ) {
    if (!/^[a-z][a-z0-9-]+$/u.test(cookiePrefix)) throw new Error('Invalid cookie prefix');
    this.loginCookie = `__Host-${cookiePrefix}-oidc`;
    this.sessionCookie = `__Host-${cookiePrefix}-session`;
    const url = new URL(publicUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Web authentication requires an HTTPS public URL');
    }
    this.origin = url.origin;
    this.host = url.host;
    this.pathBase = readPathBase(url.pathname, '/');
    this.callback = new URL(this.pathBase + '/auth/callback', this.origin);
    this.signedOut = new URL(this.pathBase + '/auth/signed-out', this.origin);
    setInterval(() => {
      this.prune(this.pending);
      this.pruneSessions();
    }, 15_000).unref();
  }

  async session(request: IncomingMessage, version?: string): Promise<WebSessionOwner | undefined> {
    return (await this.activeSession(request, version))?.owner;
  }

  matchesSessionVersion(request: IncomingMessage, version: string | undefined) {
    // Выход может завершить локальную сессию даже при недоступном Keycloak.
    const id = readCookie(request, this.sessionCookie);
    const session = id && this.sessions.get(id);
    return !!session && session.expiresAt > this.now() && session.owner.version === version;
  }

  async identity(request: IncomingMessage): Promise<Identity | undefined> {
    return (await this.activeTokens(request))?.identity;
  }

  async adminAuthorization(request: IncomingMessage): Promise<string | undefined> {
    const session = await this.activeSession(request);
    if (!session) return undefined;
    return this.verifiedAdminAuthorization(session);
  }

  async adminAuthorizationForOwner(owner: WebSessionOwner): Promise<string | undefined> {
    const id = this.ownerIds.get(owner);
    if (!id) return undefined;
    const session = await this.activeSessionById(id);
    return session ? this.verifiedAdminAuthorization(session) : undefined;
  }

  private async verifiedAdminAuthorization(session: Session): Promise<string | undefined> {
    const tokens = session.tokens;
    const authorization = await this.provider.adminAuthorization(tokens);
    if (!session.owner.signal.aborted && session.tokens === tokens) return authorization;
    return undefined;
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    enterprise = false,
  ): Promise<boolean> {
    const url = URL.parse(request.url ?? '/', this.origin);
    if (!url || url.origin !== this.origin) return false;
    const path = stripPathBase(url.pathname, this.pathBase);
    if (!path?.startsWith('/auth/')) return false;

    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (request.headers.host !== this.host) {
      response.writeHead(403).end();
      return true;
    }

    try {
      if (request.method === 'GET' && path === '/auth/login') {
        await this.begin(request, response);
      } else if (request.method === 'GET' && path === '/auth/callback') {
        await this.complete(request, response, url);
      } else if (request.method === 'GET' && path === '/auth/me') {
        const session = await this.activeSession(request);
        if (!session) {
          response.writeHead(401, { 'X-OpenSCP-Auth-Required': '1' }).end();
        } else {
          const identity = session.tokens.identity;
          const access = this.provisionStorage && {
            ...this.provisionStorage(identity),
            sessionVersion: session.owner.version,
            expiresAt: session.expiresAt,
          };
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              ...identity,
              ...access,
              ...(enterprise ? { enterprise: true } : {}),
            }),
          );
        }
      } else if (request.method === 'POST' && path === '/auth/logout') {
        this.logout(request, response);
      } else if (request.method === 'GET' && path === '/auth/failed') {
        response
          .writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end('Вход не выполнен.');
      } else if (request.method === 'GET' && path === '/auth/signed-out') {
        redirect(response, this.pathBase + '/');
      } else {
        response.writeHead(404).end();
      }
    } catch {
      response.writeHead(503).end();
    }
    return true;
  }

  private async begin(request: IncomingMessage, response: ServerResponse) {
    const previous = readCookie(request, this.loginCookie);
    if (previous) this.pending.delete(previous);
    this.prune(this.pending);
    if (this.pending.size >= maxPending) {
      response.writeHead(503).end();
      return;
    }
    const id = identifier();
    const challenge = { state: identifier(), nonce: identifier(), verifier: identifier() };
    this.pending.set(id, { challenge, expiresAt: this.now() + loginLifetime });
    try {
      const target = await this.provider.authorizationUrl(this.callback, challenge);
      response.setHeader('Set-Cookie', cookie(this.loginCookie, id, loginLifetime));
      redirect(response, target);
    } catch {
      this.pending.delete(id);
      response.writeHead(503).end();
    }
  }

  private async complete(request: IncomingMessage, response: ServerResponse, url: URL) {
    const id = readCookie(request, this.loginCookie);
    const pending = id && this.pending.get(id);
    response.setHeader('Set-Cookie', cookie(this.loginCookie, '', 0));
    if (
      !id ||
      !pending ||
      pending.consumed ||
      pending.expiresAt <= this.now() ||
      url.searchParams.getAll('state').length !== 1 ||
      url.searchParams.get('state') !== pending.challenge.state ||
      url.searchParams.getAll('code').length !== 1
    ) {
      redirect(response, this.pathBase + '/auth/failed');
      return;
    }
    pending.consumed = true;
    let tokens: AuthenticationTokens;
    try {
      const callback = new URL(this.callback);
      callback.search = url.search;
      tokens = await this.provider.redeem(callback, pending.challenge);
      if (this.pending.get(id) !== pending || pending.expiresAt <= this.now()) {
        redirect(response, this.pathBase + '/auth/failed');
        return;
      }
    } catch {
      if (this.auditIssuer) {
        this.audit?.({
          issuer: this.auditIssuer,
          subject: null,
          action: 'login',
          outcome: 'denied',
          targetId: null,
          reason: 'authentication_failed',
        });
      }
      redirect(response, this.pathBase + '/auth/failed');
      return;
    } finally {
      this.pending.delete(id);
    }
    this.pruneSessions();
    const previous = readCookie(request, this.sessionCookie);
    if (previous) this.endSession(previous);
    if (this.sessions.size >= maxSessions) {
      redirect(response, this.pathBase + '/auth/failed');
      return;
    }
    const newSession = identifier();
    const controller = new AbortController();
    const owner: WebSessionOwner = {
      signal: controller.signal,
      version: identifier(),
      user: Object.freeze({ iss: tokens.identity.issuer, sub: tokens.identity.subject }),
    };
    this.sessions.set(newSession, {
      tokens,
      expiresAt: this.now() + sessionLifetime,
      controller,
      owner,
    });
    this.ownerIds.set(owner, newSession);
    this.audit?.({
      issuer: owner.user.iss,
      subject: owner.user.sub,
      action: 'login',
      outcome: 'success',
      targetId: null,
      reason: null,
    });
    response.setHeader('Set-Cookie', [
      cookie(this.loginCookie, '', 0),
      cookie(this.sessionCookie, newSession, sessionLifetime),
    ]);
    redirect(response, this.pathBase + '/');
  }

  private logout(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.origin !== this.origin) {
      response.writeHead(403).end();
      return;
    }
    const id = readCookie(request, this.sessionCookie);
    const login = readCookie(request, this.loginCookie);
    if (login) this.pending.delete(login);
    const session = id ? this.sessions.get(id) : undefined;
    if (session && session.expiresAt > this.now()) {
      this.audit?.({
        issuer: session.owner.user.iss,
        subject: session.owner.user.sub,
        action: 'logout',
        outcome: 'success',
        targetId: null,
        reason: null,
      });
    }
    const hadSession = id && this.endSession(id, 'logout');
    response.setHeader('Set-Cookie', [
      cookie(this.sessionCookie, '', 0),
      cookie(this.loginCookie, '', 0),
    ]);
    const location = hadSession
      ? this.provider.logoutUrl(this.signedOut).href
      : this.pathBase + '/';
    if (request.headers.accept === 'application/json') {
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ location }));
    } else {
      redirect(response, location);
    }
  }

  private async activeTokens(request: IncomingMessage): Promise<AuthenticationTokens | undefined> {
    return (await this.activeSession(request))?.tokens;
  }

  private async activeSession(
    request: IncomingMessage,
    version?: string,
  ): Promise<Session | undefined> {
    const id = readCookie(request, this.sessionCookie);
    return id ? this.activeSessionById(id, version) : undefined;
  }

  private async activeSessionById(id: string, version?: string): Promise<Session | undefined> {
    const session = this.sessions.get(id);
    if (!session || (version !== undefined && session.owner.version !== version)) return undefined;
    if (session.expiresAt <= this.now()) {
      this.endSession(id);
      return undefined;
    }
    if (session.tokens.accessExpiresAt > this.now() + refreshAhead) return session;

    session.refresh ??= this.provider.refresh(session.tokens).then(
      (tokens) => {
        if (this.sessions.get(id) !== session) return undefined;
        if (session.expiresAt <= this.now() || tokens.accessExpiresAt <= this.now()) {
          this.endSession(id);
          return undefined;
        }
        session.tokens = tokens;
        delete session.refresh;
        return tokens;
      },
      () => {
        if (this.sessions.get(id) === session) this.endSession(id);
        return undefined;
      },
    );
    const refreshed = await session.refresh;
    return refreshed && this.sessions.get(id) === session ? session : undefined;
  }

  private endSession(id: string, reason: 'expired' | 'logout' = 'expired') {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    this.ownerIds.delete(session.owner);
    session.controller.abort(reason);
    return true;
  }

  private pruneSessions() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.endSession(id);
    }
  }

  private prune<T extends { expiresAt: number }>(entries: Map<string, T>) {
    const now = this.now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
    }
  }
}
