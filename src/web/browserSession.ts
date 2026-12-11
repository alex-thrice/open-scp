import { z } from 'zod';
import { webPath } from './webPath';

const sessionSchema = z.object({
  sessionVersion: z.string().min(1),
  storageScope: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9_-]+$/u),
  storageKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  expiresAt: z.number().int().positive(),
  enterprise: z.literal(true).optional(),
});

const sessionHeader = 'X-OpenSCP-Session-Version';
const broadcastSchema = z.object({
  type: z.enum(['started', 'ended']),
  version: z.string(),
  expiresAt: z.number().optional(),
});

type StartupMode =
  | { kind: 'standalone' }
  | { kind: 'signedOut' }
  | { kind: 'authenticated'; session: BrowserSession };

export class BrowserSession {
  private readonly controller = new AbortController();
  private privateKey: CryptoKey | undefined;
  private channel: BroadcastChannel | undefined;

  constructor(
    readonly version: string,
    readonly scope: string,
    private readonly expiresAt: number,
    key: CryptoKey,
    private readonly issuerExpiresAt = expiresAt,
    readonly enterprise = false,
  ) {
    this.privateKey = key;
  }

  get signal() {
    return this.controller.signal;
  }

  get key() {
    this.signal.throwIfAborted();
    if (!this.privateKey) throw new Error('Missing local storage key');
    return this.privateKey;
  }

  watch() {
    const stopIfExpired = () => {
      if (Date.now() >= this.expiresAt) this.end();
    };
    const away = () => this.end(false);
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      window.removeEventListener('pageshow', restore);
      window.location.reload();
    };
    const timer = window.setTimeout(() => this.end(), Math.max(0, this.expiresAt - Date.now()));
    const channel =
      typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('openscp-sign-in');
    this.channel = channel;
    channel?.addEventListener('message', (event: MessageEvent<unknown>) => {
      const message = broadcastSchema.safeParse(event.data);
      if (!message.success) return;
      if (message.data.type === 'ended' && message.data.version === this.version) {
        this.end(false);
      } else if (
        message.data.type === 'started' &&
        message.data.version !== this.version &&
        (message.data.expiresAt ?? 0) >= this.issuerExpiresAt
      ) {
        this.end(false);
      }
    });
    channel?.postMessage({
      type: 'started',
      version: this.version,
      expiresAt: this.issuerExpiresAt,
    });
    document.addEventListener('visibilitychange', stopIfExpired);
    window.addEventListener('pagehide', away, { once: true });
    window.addEventListener('pageshow', restore);
    this.signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer);
        this.channel?.close();
        this.channel = undefined;
        document.removeEventListener('visibilitychange', stopIfExpired);
        window.removeEventListener('pagehide', away);
      },
      { once: true },
    );
    stopIfExpired();
  }

  end(publish = true) {
    if (this.signal.aborted) return;
    if (publish) this.channel?.postMessage({ type: 'ended', version: this.version });
    this.privateKey = undefined;
    this.controller.abort();
  }
}

const sessionInfo = () =>
  fetch(webPath('/auth/me'), {
    headers: { 'X-OpenSCP': '1' },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });

let active: BrowserSession | undefined;

export const browserSession = () => active;

export const startBrowserSession = async (
  protectedMode = typeof document !== 'undefined' &&
    document.querySelector('meta[name="openscp-mode"][content="keycloak"]') !== null,
): Promise<StartupMode> => {
  if (!protectedMode) return { kind: 'standalone' };
  const response = await sessionInfo();
  if (response.status === 401) return { kind: 'signedOut' };
  if (!response.ok) throw new Error('Unable to verify browser session');
  const data = sessionSchema.parse(await response.json());
  const received = Date.now();
  const serverTime = Date.parse(response.headers.get('Date') ?? '');
  const lifetime = data.expiresAt - (Number.isNaN(serverTime) ? received : serverTime);
  if (lifetime <= 0) return { kind: 'signedOut' };

  const raw = Uint8Array.from(
    atob(data.storageKey.replaceAll('-', '+').replaceAll('_', '/') + '='),
    (character) => character.charCodeAt(0),
  );
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    active = new BrowserSession(
      data.sessionVersion,
      data.storageScope,
      received + lifetime,
      key,
      data.expiresAt,
      data.enterprise === true,
    );
    return { kind: 'authenticated', session: active };
  } finally {
    raw.fill(0);
  }
};

export const browserSessionHeaders = (): Record<string, string> =>
  active ? { [sessionHeader]: active.version } : {};

export const sessionSignal = (signal?: AbortSignal): AbortSignal | undefined =>
  active && signal ? AbortSignal.any([active.signal, signal]) : (active?.signal ?? signal);

export const checkAuthenticationResponse = (status: number, marker: string | null) => {
  if (status === 401 && marker === '1') active?.end();
};

export const sessionFetch = async (path: string, init: RequestInit) => {
  const signal = sessionSignal(init.signal ?? undefined);
  const response = await fetch(webPath(path), { ...init, ...(signal ? { signal } : {}) });
  checkAuthenticationResponse(response.status, response.headers.get('X-OpenSCP-Auth-Required'));
  return response;
};

export const signOutBrowser = async (session: BrowserSession) => {
  session.end();
  const response = await fetch(webPath('/auth/logout'), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'X-OpenSCP': '1',
      [sessionHeader]: session.version,
    },
    cache: 'no-store',
    redirect: 'error',
  });
  if (response.status === 401) return;
  if (!response.ok) throw new Error('Unable to sign out');
  const { location } = z.object({ location: z.string() }).parse(await response.json());
  const target = new URL(location, window.location.origin);
  if (target.protocol !== 'https:' || target.username || target.password)
    throw new Error('Invalid sign-out location');
  window.location.assign(target.href);
};
