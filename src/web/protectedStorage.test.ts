// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserSession,
  browserSessionHeaders,
  checkAuthenticationResponse,
  startBrowserSession,
} from './browserSession';
import { decryptPersonalRecord, encryptPersonalRecord } from './protectedStorage';

const createKey = () =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

describe('encrypted personal Web storage', () => {
  it('only decrypts records for the matching account scope, record name and key', async () => {
    const key = await createKey();
    const expires = Date.now() + 60_000;
    const alice = new BrowserSession('a', 'scope-a', expires, key);
    const aliceNextLogin = new BrowserSession('a-next', 'scope-a', expires, key);
    const bob = new BrowserSession('b', 'scope-b', expires, key);
    const wrongKey = new BrowserSession('a', 'scope-a', expires, await createKey());
    const profiles = { profiles: [{ name: 'Private profile', host: 'hidden.example' }] };
    const record = await encryptPersonalRecord(alice, 'preferences', profiles);
    expect(record.iv).toHaveLength(12);
    expect(new TextDecoder().decode(record.ciphertext)).not.toContain('Private profile');
    expect((await encryptPersonalRecord(alice, 'preferences', profiles)).iv).not.toEqual(record.iv);
    await expect(decryptPersonalRecord(aliceNextLogin, 'preferences', record)).resolves.toEqual(
      profiles,
    );
    await expect(decryptPersonalRecord(bob, 'preferences', record)).rejects.toThrow();
    await expect(decryptPersonalRecord(wrongKey, 'preferences', record)).rejects.toThrow();
    await expect(decryptPersonalRecord(alice, 'desktopSnapshot', record)).rejects.toThrow();

    alice.end();
    await expect(decryptPersonalRecord(alice, 'preferences', record)).rejects.toThrow();
    await expect(encryptPersonalRecord(alice, 'preferences', profiles)).rejects.toThrow();
  });
});

describe('Web identity bootstrap', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the existing standalone mode and treats protected 401 and failures separately', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await expect(startBrowserSession(false)).resolves.toEqual({ kind: 'standalone' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(startBrowserSession(true)).rejects.toThrow();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await expect(startBrowserSession(true)).resolves.toEqual({ kind: 'signedOut' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(startBrowserSession(true)).rejects.toThrow();
  });

  it('imports a non-extractable key and ends the session only for a marked 401', async () => {
    const response = vi.fn(async () =>
      Response.json({
        sessionVersion: 'version',
        enterprise: true,
        storageScope: 'scope',
        storageKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        expiresAt: Date.now() + 60_000,
      }),
    );
    vi.stubGlobal('fetch', response);
    const started = await startBrowserSession(true);
    expect(started.kind).toBe('authenticated');
    if (started.kind !== 'authenticated') return;
    expect(started.session.key.extractable).toBe(false);
    expect(started.session.enterprise).toBe(true);
    expect(response).toHaveBeenCalledWith(
      '/auth/me',
      expect.objectContaining({ headers: { 'X-OpenSCP': '1' }, cache: 'no-store' }),
    );
    expect(browserSessionHeaders()).toEqual({ 'X-OpenSCP-Session-Version': 'version' });
    checkAuthenticationResponse(401, null);
    expect(started.session.signal.aborted).toBe(false);
    checkAuthenticationResponse(401, '1');
    expect(started.session.signal.aborted).toBe(true);
    expect(() => started.session.key).toThrow();
  });
});

describe('local session cleanup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('clears only a superseded session on account change and closes its channel', async () => {
    const posted = vi.fn<(message: unknown) => void>();
    const closed = vi.fn();
    const messages = new EventTarget();
    class Channel {
      postMessage = posted;
      close = closed;
      addEventListener = messages.addEventListener.bind(messages);
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    vi.stubGlobal('document', new EventTarget());
    const expires = Date.now() + 60_000;
    const session = new BrowserSession('a', 'scope-a', expires, await createKey());
    session.watch();
    expect(posted).toHaveBeenCalledWith({ type: 'started', version: 'a', expiresAt: expires });

    const received = (data: unknown) =>
      messages.dispatchEvent(new MessageEvent('message', { data }));
    received({ type: 'started', version: 'old', expiresAt: expires - 1 });
    received({ type: 'ended', version: 'unrelated' });
    expect(session.signal.aborted).toBe(false);
    received({ type: 'started', version: 'new', expiresAt: expires + 1 });
    expect(session.signal.aborted).toBe(true);
    expect(() => session.key).toThrow();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('clears an idle browser at session expiry without any request', async () => {
    vi.useFakeTimers();
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    vi.stubGlobal('document', new EventTarget());
    const session = new BrowserSession('a', 'scope-a', Date.now() + 500, await createKey());
    session.watch();
    vi.advanceTimersByTime(499);
    expect(session.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(session.signal.aborted).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});
