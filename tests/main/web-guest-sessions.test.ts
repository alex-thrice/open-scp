// @vitest-environment node
import assert from 'node:assert/strict';
import { ServerResponse, type IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuestSessions } from '../../src/web-server/guest-sessions';

const request = (cookie?: string) => ({ headers: { cookie } }) as IncomingMessage;
const minute = 60 * 1000;

const newGuest = (guests: GuestSessions, response = new ServerResponse(request())) => {
  const owner = guests.ensure(request(), response);
  assert(owner);
  const value = response.getHeader('Set-Cookie');
  const cookies = typeof value === 'string' ? [value] : value;
  assert(Array.isArray(cookies));
  const header = cookies.at(-1);
  assert(header);
  const [cookie] = header.split(';', 1);
  assert(cookie);
  return { owner, header, cookies, cookie };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('public Web guest sessions', () => {
  it('uses an opaque host-only browser cookie and keeps existing cookies', () => {
    const guests = new GuestSessions();
    const response = new ServerResponse(request());
    response.setHeader('Set-Cookie', 'preferences=ru; Path=/');
    const guest = newGuest(guests, response);
    expect(guest.header).toMatch(
      /^__Host-openscp-guest=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax$/u,
    );
    expect(guest.cookies).toEqual(['preferences=ru; Path=/', guest.header]);
    expect(guest.owner.publicGuest).toBe(true);

    const sameVisitor = request('preferences=ru; ' + guest.cookie);
    const repeated = new ServerResponse(sameVisitor);
    expect(guests.read(sameVisitor)).toBe(guest.owner);
    expect(guests.ensure(sameVisitor, repeated)).toBe(guest.owner);
    expect(repeated.hasHeader('Set-Cookie')).toBe(false);
    expect(guests.read(request())).toBeUndefined();
    expect(guests.read(request(guest.cookie + '; ' + guest.cookie))).toBeUndefined();
    expect(newGuest(guests).owner).not.toBe(guest.owner);
  });

  it('expires idle owners after active transfers finish', () => {
    const guests = new GuestSessions();
    const guest = newGuest(guests);
    const release = guests.acquire(guest.owner);
    assert(release);

    vi.advanceTimersByTime(35 * minute);
    expect(guests.read(request(guest.cookie))).toBe(guest.owner);
    expect(guest.owner.signal.aborted).toBe(false);
    release();

    vi.advanceTimersByTime(29 * minute);
    expect(guests.read(request(guest.cookie))).toBe(guest.owner);
    vi.advanceTimersByTime(minute);
    expect(guest.owner.signal.aborted).toBe(true);
    expect(guests.read(request(guest.cookie))).toBeUndefined();
    expect(guests.acquire(guest.owner)).toBeUndefined();
  });

  it('bounds simultaneous requests per visitor and across visitors', () => {
    const guests = new GuestSessions();
    const owner = newGuest(guests).owner;
    const reservations = Array.from({ length: 8 }, () => guests.acquire(owner));
    expect(reservations.every(Boolean)).toBe(true);
    expect(guests.acquire(owner)).toBeUndefined();

    for (let index = 0; index < 7; index++) {
      const other = newGuest(guests).owner;
      expect(Array.from({ length: 8 }, () => guests.acquire(other)).every(Boolean)).toBe(true);
    }

    const next = newGuest(guests).owner;
    expect(guests.acquire(next)).toBeUndefined();
    const release = reservations[0];
    assert(release);
    release();
    release();
    expect(guests.acquire(next)).toBeTypeOf('function');
    expect(guests.acquire(next)).toBeUndefined();
  });

  it('rejects new visitors at capacity and admits them when idle slots expire', () => {
    const guests = new GuestSessions();
    const guest = newGuest(guests);
    for (let index = 1; index < 2048; index++) newGuest(guests);

    const response = new ServerResponse(request());
    expect(guests.ensure(request(), response)).toBeUndefined();
    expect(response.hasHeader('Set-Cookie')).toBe(false);
    expect(guests.read(request(guest.cookie))).toBe(guest.owner);

    vi.advanceTimersByTime(30 * minute);
    expect(guest.owner.signal.aborted).toBe(true);
    expect(newGuest(guests).owner).toBeDefined();
  });
});
