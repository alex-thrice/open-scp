/* global window, DOMException */
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'vite';

// Exercise the real IndexedDB transaction scheduler without a network service,
// credentials, an SSH fixture or a persistent Chrome profile.
const result = await build({
  configFile: false,
  logLevel: 'error',
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL('../../src/web/knownHosts.ts', import.meta.url)),
      formats: ['es'],
    },
  },
});
const source = (Array.isArray(result) ? result[0] : result).output.find(
  (file) => file.type === 'chunk' && file.isEntry,
).code;
const fingerprint = (seed) =>
  'SHA256:' + createHash('sha256').update(seed).digest('base64').replace(/=+$/u, '');
const first = fingerprint('first fixture');
const second = fingerprint('second fixture');

const call = (page, action, ...args) =>
  page.evaluate(
    async ([action, ...args]) => {
      const { knownHosts } = await import('/known-hosts.js');
      return knownHosts[action](...args);
    },
    [action, ...args],
  );

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', (route) =>
    route.fulfill(
      route.request().url().endsWith('/known-hosts.js')
        ? { contentType: 'text/javascript', body: source }
        : { contentType: 'text/html', body: '<!doctype html><title>OpenSCP test</title>' },
    ),
  );
  const [left, right, blocked] = await Promise.all([
    context.newPage(),
    context.newPage(),
    context.newPage(),
  ]);
  await blocked.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      get() {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
    });
  });
  await Promise.all([left, right, blocked].map((page) => page.goto('http://127.0.0.1:19981/')));
  await assert.rejects(call(blocked, 'get', 'files', 22), /Storage blocked/u);
  await assert.rejects(call(blocked, 'trust', 'files', 22, first), /Storage blocked/u);
  assert.equal(await call(left, 'get', 'files', 22), undefined);
  await assert.rejects(call(left, 'trust', 'files', 22, 'invalid'));
  await assert.rejects(call(left, 'trust', 'files', 65536, first));
  await assert.rejects(call(left, 'trust', 'reader@files', 22, first));
  assert.deepEqual(await call(left, 'list'), []);

  const results = await Promise.all([
    call(left, 'trust', '  FiLES  ', 22, first),
    call(right, 'trust', 'files', 22, second),
  ]);
  assert.deepEqual([...results].sort(), ['mismatch', 'trusted']);
  const [winner, other] = results[0] === 'trusted' ? [first, second] : [second, first];
  assert.equal(await call(left, 'trust', 'Files', 22, winner), 'trusted');
  assert.equal(await call(right, 'trust', 'Files', 22, other), 'mismatch');
  assert.equal(await call(left, 'get', 'files', 2222), undefined);
  assert.equal(await call(left, 'get', 'files.example.test', 22), undefined);
  assert.equal(await call(left, 'get', 'files.', 22), undefined);
  assert.equal(await call(left, 'trust', 'files', 2222, first), 'trusted');
  assert.equal(await call(right, 'trust', 'files.example.test', 22, second), 'trusted');
  await left.reload();
  assert.equal(await call(left, 'get', 'FiLeS', 22), winner);
  assert.equal(await call(left, 'forget', 'files', 22, other), false);
  assert.equal(await call(right, 'forget', 'files', 22, winner), true);
  assert.equal(await call(left, 'get', 'files', 22), undefined);
  assert.equal(await call(right, 'trust', 'files', 22, other), 'trusted');
  assert.equal(await call(left, 'forget', 'files', 22, winner), false);
  assert.deepEqual(await call(left, 'list'), [
    { host: 'files', port: 22, fingerprint: other },
    { host: 'files', port: 2222, fingerprint: first },
    { host: 'files.example.test', port: 22, fingerprint: second },
  ]);
  console.log(
    'PASS: SSH trust persistence, concurrent first use, mismatch, stale revocation and blocked storage',
  );
} finally {
  await browser.close();
}
