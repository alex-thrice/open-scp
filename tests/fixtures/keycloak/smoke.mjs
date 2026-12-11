import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL, URLSearchParams } from 'node:url';
import { JSDOM } from 'jsdom';
import { createKeycloakAuthentication } from '../../../src/web-server/keycloak.ts';
import { WebAuthentication } from '../../../src/web-server/web-authentication.ts';

const { AbortSignal, Headers, fetch } = globalThis;
const web = 'https://127.0.0.1:8790';
const keycloak = 'https://localhost:' + (process.env.OPENSCP_TEST_KEYCLOAK_PORT ?? '8788');
const issuer = keycloak + '/realms/openscp-test';

function required(name) {
  const value = process.env[name];
  assert(value, 'Set ' + name);
  return value;
}

async function waitForKeycloak() {
  const discovery = issuer + '/.well-known/openid-configuration';
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await fetch(discovery, { signal: AbortSignal.timeout(1000) });
      if (result.ok) {
        assert.equal((await result.json()).issuer, issuer);
        return;
      }
    } catch (error) {
      if (error?.cause?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') throw error;
    }
    await setTimeout(500);
  }
  throw new Error('Keycloak test realm did not become ready');
}

function browser() {
  const cookies = new Map();
  return async (target, options) => {
    const url = new URL(target);
    assert([web, keycloak].includes(url.origin));
    const jar = cookies.get(url.hostname) ?? new Map();
    cookies.set(url.hostname, jar);
    const headers = new Headers(options?.headers);
    if (jar.size) headers.set('Cookie', Array.from(jar.values()).join('; '));
    const response = await fetch(url, { ...options, headers, redirect: 'manual' });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair.split('=');
      if (value) jar.set(name, pair);
      else jar.delete(name);
    }
    return response;
  };
}

async function submitForm(navigate, response, selector, fields) {
  assert.equal(response.status, 200);
  const dom = new JSDOM(await response.text(), { url: response.url });
  try {
    const form = dom.window.document.querySelector(selector);
    assert(form, 'Expected form: ' + selector);
    const body = new URLSearchParams(new dom.window.FormData(form));
    for (const [name, value] of Object.entries(fields)) body.set(name, value);
    return await navigate(form.action, { method: 'POST', body });
  } finally {
    dom.window.close();
  }
}

function redirect(response) {
  assert([302, 303].includes(response.status), 'Expected redirect: ' + response.status);
  const location = response.headers.get('Location');
  assert(location);
  return new URL(location, response.url);
}

const tlsDirectory = required('OPENSCP_TEST_TLS_DIRECTORY');
const cert = await readFile(join(tlsDirectory, 'keycloak-cert.pem'));
const key = await readFile(join(tlsDirectory, 'keycloak-key.pem'));
const secret = required('OPENSCP_TEST_WEB_CLIENT_SECRET');

async function loginTest(username, password, client) {
  let offset = 0;
  let receivedBearer;
  const provider = await createKeycloakAuthentication({ issuer, client, provider: 'keycloak' });
  const auth = new WebAuthentication(provider, web, () => Date.now() + offset);
  const server = createServer({ cert, key }, async (request, response) => {
    try {
      // Проверка получателя работает только в стенде и не возвращает токен браузеру.
      if (request.url === '/fixture/admin') {
        receivedBearer = await auth.adminAuthorization(request);
        response.writeHead(receivedBearer ? 204 : 401).end();
      } else if (!(await auth.handle(request, response))) {
        response.writeHead(404).end();
      }
    } catch {
      response.writeHead(500).end();
    }
  });
  const navigate = browser();
  const url = (path) => web + path;
  server.listen(8790, '127.0.0.1');
  try {
    await once(server, 'listening');
    const page = await navigate(redirect(await navigate(url('/auth/login'))));
    const signedIn = await submitForm(navigate, page, '#kc-form-login', { username, password });
    const callback = redirect(signedIn);
    assert.equal(callback.pathname, '/auth/callback');
    assert.equal(redirect(await navigate(callback)).pathname, '/');
    const me = await navigate(url('/auth/me'));
    assert.equal(me.status, 200);
    const identity = await me.json();
    assert.equal(identity.issuer, issuer);
    assert.equal(typeof identity.subject, 'string');
    assert.equal((await navigate(url('/fixture/admin'))).status, 204);
    const initial = receivedBearer;
    assert(initial?.startsWith('Bearer '));
    offset = 35000;
    assert.equal((await navigate(url('/fixture/admin'))).status, 204);
    assert(receivedBearer && receivedBearer !== initial, 'Access token was not refreshed');
    const claims = JSON.parse(
      Buffer.from(receivedBearer.split('.')[1], 'base64url').toString('utf8'),
    );
    assert.equal(claims.sub, identity.subject);

    const logout = await navigate(url('/auth/logout'), {
      method: 'POST',
      headers: { Origin: web },
    });
    const providerLogout = redirect(logout);
    assert.equal(providerLogout.searchParams.has('id_token_hint'), false);
    assert.equal((await navigate(url('/auth/me'))).status, 401);
    const confirmation = await navigate(providerLogout);
    const exited =
      confirmation.status === 200
        ? await submitForm(navigate, confirmation, 'form', {})
        : confirmation;
    const end = redirect(exited);
    assert.equal(end.origin, web);
    assert.equal(end.pathname, '/auth/signed-out');
    console.log(`Keycloak ${client.kind}: login, refresh, Admin API audience, logout`);
    return identity.subject;
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

await waitForKeycloak();
const alice = await loginTest('alice', required('OPENSCP_TEST_USER_A_PASSWORD'), {
  kind: 'public',
  id: 'openscp-web-public',
});
const bob = await loginTest('bob', required('OPENSCP_TEST_USER_B_PASSWORD'), {
  kind: 'confidential',
  id: 'openscp-web-confidential',
  secret,
});
assert.notEqual(alice, bob);
