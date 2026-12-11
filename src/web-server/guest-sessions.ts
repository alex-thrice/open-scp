import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RemoteOwner } from './remote';
import { cookie, identifier, readCookie } from './session-cookie';

const guestCookie = '__Host-openscp-guest';
const idleLifetime = 30 * 60 * 1000;
const maxGuests = 2048;
const maxRequests = 64;
const maxRequestsPerGuest = 8;

export interface GuestOwner extends RemoteOwner {
  readonly publicGuest: true;
}

interface GuestSession {
  id: string;
  owner: GuestOwner;
  controller: AbortController;
  expiresAt: number;
  requests: number;
}

export class GuestSessions {
  private readonly sessions = new Map<string, GuestSession>();
  private readonly owners = new WeakMap<GuestOwner, GuestSession>();
  private requests = 0;

  constructor() {
    setInterval(() => this.prune(), 30000).unref();
  }

  read(request: IncomingMessage): GuestOwner | undefined {
    const id = readCookie(request, guestCookie);
    return id ? this.activeSession(this.sessions.get(id))?.owner : undefined;
  }

  ensure(request: IncomingMessage, response: ServerResponse): GuestOwner | undefined {
    const existing = this.read(request);
    if (existing) return existing;
    if (this.sessions.size >= maxGuests) this.prune();
    if (this.sessions.size >= maxGuests) return undefined;

    const id = identifier();
    const controller = new AbortController();
    const owner: GuestOwner = { signal: controller.signal, publicGuest: true };
    const session = { id, owner, controller, expiresAt: Date.now() + idleLifetime, requests: 0 };
    response.appendHeader('Set-Cookie', cookie(guestCookie, id));
    this.sessions.set(id, session);
    this.owners.set(owner, session);
    return owner;
  }

  acquire(owner: GuestOwner): (() => void) | undefined {
    const session = this.activeSession(this.owners.get(owner));
    if (!session || this.requests >= maxRequests || session.requests >= maxRequestsPerGuest)
      return undefined;

    this.requests++;
    session.requests++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.requests--;
      session.requests--;
      session.expiresAt = Date.now() + idleLifetime;
    };
  }

  private activeSession(session: GuestSession | undefined): GuestSession | undefined {
    if (session && !session.requests && session.expiresAt <= Date.now()) {
      this.sessions.delete(session.id);
      this.owners.delete(session.owner);
      session.controller.abort('expired');
      return undefined;
    }
    return session;
  }

  private prune() {
    for (const session of this.sessions.values()) this.activeSession(session);
  }
}
