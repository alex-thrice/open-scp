import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';

export const fixturePassword = 'fixture-password-only';
const fixtureRoot = '/home/fixture/data';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function openSshFixture() {
  const client = new ssh2.Client();
  let fingerprint;
  const ready = once(client, 'ready');
  client.connect({
    host: '127.0.0.1',
    port: 22222,
    username: 'fixture',
    password: fixturePassword,
    readyTimeout: 10000,
    hostVerifier: (key) => {
      fingerprint =
        'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/u, '');
      return true;
    },
  });
  const path = posix.join(fixtureRoot, 'openscp-web-' + randomUUID());
  try {
    await ready;
    const sftp = await promisify(client.sftp).call(client);
    const call = (method, ...args) => promisify(sftp[method]).call(sftp, ...args);
    const marker = await call('readFile', fixtureRoot + '/Unicode каталог/привет мир.txt');
    assert.equal(marker.toString(), 'fixture text\n', 'Expected the disposable OpenSSH fixture');
    await call('mkdir', path);
    const remove = async (directory) => {
      assert(directory === path || directory.startsWith(path + '/'));
      for (const entry of await call('readdir', directory)) {
        const child = posix.join(directory, entry.filename);
        assert(child.startsWith(path + '/'));
        if (entry.attrs.isDirectory()) await remove(child);
        else await call('unlink', child);
      }
      await call('rmdir', directory);
    };
    const files = async (directory = path) => {
      const result = {};
      for (const entry of await call('readdir', directory)) {
        const child = posix.join(directory, entry.filename);
        assert(child.startsWith(path + '/'));
        const relative = posix.relative(path, child);
        if (entry.attrs.isDirectory()) {
          result[relative] = null;
          Object.assign(result, await files(child));
        } else {
          assert(entry.attrs.isFile(), 'Unexpected special entry ' + relative);
          result[relative] = {
            size: entry.attrs.size,
            hash: sha256(await call('readFile', child)),
          };
        }
      }
      return result;
    };
    return {
      path,
      fingerprint,
      files,
      list: () => call('readdir', path),
      mkdir: (name) => call('mkdir', posix.join(path, name)),
      write: (name, bytes) => call('writeFile', posix.join(path, name), bytes),
      read: (name) => call('readFile', posix.join(path, name)),
      async close() {
        try {
          await remove(path);
        } finally {
          client.end();
        }
      },
    };
  } catch (error) {
    client.end();
    throw error;
  }
}
