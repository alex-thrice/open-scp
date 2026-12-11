import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const identifier = () => randomBytes(32).toString('base64url');

export const readCookie = (request: IncomingMessage, name: string) => {
  const matches = request.headers.cookie
    ?.split(';')
    .map((item) => item.trim())
    .filter((item) => item.startsWith(name + '='));
  if (matches?.length !== 1) return undefined;
  const value = matches[0]?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : undefined;
};

export const cookie = (name: string, value: string, lifetime?: number) => {
  const expiry = lifetime === undefined ? '' : ` Max-Age=${Math.floor(lifetime / 1000)};`;
  return `${name}=${value}; Path=/;${expiry} Secure; HttpOnly; SameSite=Lax`;
};
