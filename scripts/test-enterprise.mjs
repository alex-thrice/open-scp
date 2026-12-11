import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const abort = new globalThis.AbortController();
const interrupt = () => abort.abort(new Error('Enterprise checks interrupted'));
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

const project = 'openscp-enterprise-test-' + randomUUID().slice(0, 8);
const databaseContainer = project + '-db';
const projectLabel = 'org.openscp.test-project';
const randomSecret = () => randomBytes(24).toString('hex');
const waitMs = 120_000;

function run(command, args, { env, capture = false, quiet = false, cleanup = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      signal: cleanup ? undefined : abort.signal,
      stdio: [
        'ignore',
        capture ? 'pipe' : quiet ? 'ignore' : 'inherit',
        quiet ? 'ignore' : 'inherit',
      ],
      windowsHide: true,
    });
    let stdout = '';
    if (capture) child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(command + ' failed (' + (code ?? signal) + ')'));
    });
  });
}

function pnpm(args, env) {
  if (process.platform !== 'win32') return run('pnpm', args, { env });
  if (!args.every((value) => /^[\w:./-]+$/u.test(value))) throw new Error('Invalid pnpm task');
  return run('cmd.exe', ['/d', '/c', 'pnpm', ...args], { env });
}

async function probePort(port = 0) {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', () =>
      reject(new Error('Loopback test port ' + port + ' is already in use')),
    );
    probe.listen(port, '127.0.0.1', resolve);
  });
  const address = probe.address();
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function openssl() {
  try {
    await run('openssl', ['version'], { quiet: true });
    return 'openssl';
  } catch (error) {
    if (error.code !== 'ENOENT' || process.platform !== 'win32') throw error;
    const gitTools = await run('git', ['--exec-path'], { capture: true });
    const candidate = resolve(gitTools, '..', '..', '..', 'usr', 'bin', 'openssl.exe');
    await access(candidate);
    return candidate;
  }
}

async function removeScratch(scratch) {
  const resolved = await realpath(scratch);
  const workspaceTemp = await realpath(tmpdir());
  if (
    dirname(resolved) !== workspaceTemp ||
    !basename(resolved).startsWith('openscp-enterprise-test-')
  ) {
    throw new Error('Unexpected test directory');
  }
  await rm(resolved, { recursive: true, force: true });
}

async function inspectDatabaseOwner() {
  try {
    return await run(
      'docker',
      [
        'inspect',
        '--format',
        '{{ index .Config.Labels "' + projectLabel + '" }}',
        databaseContainer,
      ],
      { capture: true, quiet: true, cleanup: true },
    );
  } catch {
    return undefined;
  }
}

async function waitForDatabase() {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      await run(
        'docker',
        [
          'exec',
          databaseContainer,
          'pg_isready',
          '-q',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'postgres',
        ],
        { quiet: true },
      );
      return;
    } catch (error) {
      if (abort.signal.aborted) throw error;
    }
    await setTimeout(1000, undefined, { signal: abort.signal });
  }
  throw new Error('PostgreSQL test container did not become ready');
}

const composeArgs = [
  'compose',
  '--env-file',
  '.env.example',
  '-f',
  'compose.dev.yaml',
  '-f',
  'compose.keycloak-test.yaml',
  '-p',
  project,
];

let scratch;
let fixtureEnv;
let composeStarted = false;
let databaseStarted = false;
try {
  await Promise.all([8790, 8792].map((port) => probePort(port)));
  const keycloakPort = await probePort();
  const workspaceTemp = await realpath(tmpdir());
  scratch = await mkdtemp(join(workspaceTemp, 'openscp-enterprise-test-'));
  const tls = join(scratch, 'tls');
  await mkdir(tls, { mode: 0o755 });
  const key = join(tls, 'keycloak-key.pem');
  const certificate = join(tls, 'keycloak-cert.pem');
  await run(
    await openssl(),
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      certificate,
    ],
    { quiet: true },
  );
  // Keycloak reads the bind mount as a container user. The host parent is still private.
  await chmod(key, 0o644);
  const versions = parseEnv(await readFile(join(root, '.env.example'), 'utf8'));
  const databaseVersion = versions.POSTGRES_VERSION;
  if (!databaseVersion || !/^[\w][\w.-]{0,127}$/u.test(databaseVersion)) {
    throw new Error('Invalid POSTGRES_VERSION in .env.example');
  }
  const databasePassword = randomSecret();
  fixtureEnv = {
    ...process.env,
    POSTGRES_VERSION: databaseVersion,
    POSTGRES_USER: 'postgres',
    POSTGRES_DB: 'postgres',
    POSTGRES_PASSWORD: databasePassword,
    KEYCLOAK_VERSION: versions.KEYCLOAK_VERSION,
    KC_BOOTSTRAP_ADMIN_USERNAME: 'admin',
    KC_BOOTSTRAP_ADMIN_PASSWORD: randomSecret(),
    OPENSCP_TEST_TLS_DIRECTORY: tls,
    OPENSCP_TEST_KEYCLOAK_PORT: String(keycloakPort),
    NODE_EXTRA_CA_CERTS: certificate,
    OPENSCP_TEST_WEB_CLIENT_SECRET: randomSecret(),
    OPENSCP_TEST_ADMIN_CLIENT_SECRET: randomSecret(),
    OPENSCP_TEST_USER_A_PASSWORD: randomSecret(),
    OPENSCP_TEST_USER_B_PASSWORD: randomSecret(),
    OPENSCP_TEST_DIRECTORY_CLIENT_SECRET: randomSecret(),
    OPENSCP_TEST_DIRECTORY_USER_PASSWORD: randomSecret(),
    OPENSCP_TEST_ENTERPRISE: '1',
  };

  for (const file of ['compose.dev.yaml', 'compose.demo.yaml']) {
    await run(
      'docker',
      ['compose', '--env-file', '.env.example', '-f', file, 'config', '--quiet'],
      {
        env: fixtureEnv,
      },
    );
  }
  for (const script of ['build:web', 'build:admin-api', 'build:admin-ui']) {
    await pnpm(['run', script], fixtureEnv);
  }
  composeStarted = true;
  await run('docker', [...composeArgs, 'up', '-d', 'kk'], { env: fixtureEnv });
  databaseStarted = true;
  await run(
    'docker',
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      databaseContainer,
      '--label',
      projectLabel + '=' + project,
      '--publish',
      '127.0.0.1::5432',
      '--env',
      'POSTGRES_USER',
      '--env',
      'POSTGRES_DB',
      '--env',
      'POSTGRES_PASSWORD',
      'docker.io/library/postgres:' + databaseVersion,
    ],
    { env: fixtureEnv, capture: true },
  );
  await waitForDatabase();
  const address = await run('docker', ['port', databaseContainer, '5432/tcp'], { capture: true });
  const hostPort = /^127\.0\.0\.1:(\d+)$/u.exec(address)?.[1];
  if (!hostPort) throw new Error('Unexpected PostgreSQL test port binding');

  const connection =
    'postgresql://postgres:' + databasePassword + '@127.0.0.1:' + hostPort + '/postgres';
  await pnpm(
    [
      'test:integration',
      'tests/integration/admin-database.test.ts',
      'tests/integration/enterprise-backup.test.ts',
    ],
    {
      ...fixtureEnv,
      OPENSCP_ADMIN_TEST_DATABASE_URL: connection,
      OPENSCP_ADMIN_TEST_DB_CONTAINER: databaseContainer,
    },
  );
  await run(process.execPath, ['tests/browser/web-keycloak-isolation.mjs'], { env: fixtureEnv });
  await run(process.execPath, ['tests/browser/admin-keycloak.mjs'], {
    env: { ...fixtureEnv, OPENSCP_ADMIN_TEST_MIGRATION_DATABASE_URL: connection },
  });
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    (abort.signal.aborted ? 'Enterprise checks interrupted' : error.message) + '\n',
  );
} finally {
  if (databaseStarted && (await inspectDatabaseOwner()) === project) {
    try {
      await run('docker', ['stop', databaseContainer], { cleanup: true, quiet: true });
    } catch {
      process.exitCode = 1;
      process.stderr.write(
        'Could not stop the temporary PostgreSQL container ' + databaseContainer + '\n',
      );
    }
  }
  if (composeStarted) {
    try {
      await run('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans'], {
        env: fixtureEnv,
        cleanup: true,
      });
    } catch {
      process.exitCode = 1;
      process.stderr.write('Could not clean up Compose project ' + project + '\n');
    }
  }
  if (scratch) {
    try {
      await removeScratch(scratch);
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write('Could not clean up the temporary directory: ' + error.message + '\n');
    }
  }
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
