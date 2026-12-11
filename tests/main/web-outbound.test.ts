// @vitest-environment node
import { once } from 'node:events';
import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { get as httpsGet } from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import { applicationErrorCodes } from '@shared/errors/application-error';
import {
  corporateAddresses,
  isPublicAddress,
  publicAddresses,
  publicAgents,
} from '../../src/web-server/outbound';
import { closeProvider, createProvider, readFingerprint } from '../../src/web-server/providers';

describe('authenticated Web outbound policy', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.100.100.200',
    '127.1.2.3',
    '168.63.129.16',
    '169.254.169.254',
    '172.31.0.1',
    '192.0.0.192',
    '192.168.10.1',
    '198.18.0.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '64:ff9b::a9fe:a9fe',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::1',
    '3fff::1',
    'fd00::1',
    'fe80::1%12',
    'ff02::1',
  ])('denies non-public address %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['1.1.1.1', '8.8.8.8', '2001:4860:4860::8888', '2606:4700:4700::1111'])(
    'accepts publicly routable address %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it('only accepts vetted address sets and resolves again on each new connection', async () => {
    const publicV4 = { address: '8.8.8.8', family: 4 };
    const publicV6 = { address: '2606:4700:4700::1111', family: 6 };
    const resolve = vi
      .fn<(hostname: string) => Promise<{ address: string; family: number }[]>>()
      .mockResolvedValueOnce([publicV4, publicV6])
      .mockResolvedValueOnce([publicV4, { address: '127.0.0.1', family: 4 }])
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 6 }])
      .mockResolvedValueOnce([]);
    await expect(publicAddresses('files.example.test', resolve)).resolves.toEqual([
      publicV4,
      publicV6,
    ]);
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(publicAddresses('files.example.test', resolve)).rejects.toMatchObject({
        code: applicationErrorCodes.providerAccessDenied,
      });
    }
    expect(resolve.mock.calls).toEqual(Array.from({ length: 4 }, () => ['files.example.test.']));
  });

  it.each([
    'localhost',
    'keycloak',
    'gateway.internal',
    'server.local',
    'gateway.home.arpa',
    '127.1',
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '[::1]',
    '[::ffff:7f00:1]',
  ])('denies local host name or encoded address %s before DNS', async (host) => {
    const resolve = vi.fn();
    await expect(publicAddresses(host, resolve)).rejects.toMatchObject({
      code: applicationErrorCodes.providerAccessDenied,
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('denies configured infrastructure hosts and literal addresses of those services', async () => {
    try {
      vi.stubEnv('OPENSCP_AUTH_ISSUER', 'https://id.example.test/realms/enterprise');
      vi.stubEnv('OPENSCP_PUBLIC_URL', 'https://openscp.example.test');
      vi.stubEnv('OPENSCP_ADMIN_URL', 'https://8.8.8.8');
      const resolve = vi
        .fn<(host: string) => Promise<{ address: string; family: number }[]>>()
        .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
      for (const host of ['ID.EXAMPLE.TEST.', 'openscp.example.test', '8.8.8.8']) {
        await expect(publicAddresses(host, resolve)).rejects.toMatchObject({
          code: applicationErrorCodes.providerAccessDenied,
        });
      }
      expect(resolve).not.toHaveBeenCalled();
      await expect(publicAddresses('files.example.test', resolve)).rejects.toMatchObject({
        code: applicationErrorCodes.providerAccessDenied,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('HTTP and HTTPS agents never connect to a loopback literal', async () => {
    const server = createServer((_request, response) => response.end('local'));
    const connections = vi.fn();
    server.on('connection', connections);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const http = publicAgents.http({});
    const https = publicAgents.https({});
    try {
      await expect(
        new Promise((resolve, reject) =>
          httpGet(`http://127.0.0.1:${port}/`, { agent: http }, resolve).once('error', reject),
        ),
      ).rejects.toMatchObject({ code: applicationErrorCodes.providerAccessDenied });
      await expect(
        new Promise((resolve, reject) =>
          httpsGet(`https://127.0.0.1:${port}/`, { agent: https }, resolve).once('error', reject),
        ),
      ).rejects.toMatchObject({ code: applicationErrorCodes.providerAccessDenied });
      expect(connections).not.toHaveBeenCalled();
    } finally {
      http.destroy();
      https.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('blocks loopback across all protected Web profiles and the SSH probe', async () => {
    const server = createServer((_request, response) => response.end('local'));
    const connections = vi.fn();
    server.on('connection', connections);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const login = { host: '127.0.0.1', port, username: 'test', password: 'fixture-secret' };
    const fingerprint = 'SHA256:' + 'A'.repeat(43);
    try {
      await expect(
        readFingerprint(
          { kind: 'sftp', host: login.host, port },
          new AbortController().signal,
          true,
        ),
      ).rejects.toMatchObject({ code: applicationErrorCodes.providerAccessDenied });
      for (const profile of [
        { ...login, kind: 'sftp', fingerprint },
        { ...login, kind: 'scp', fingerprint },
        { ...login, kind: 'ftp' },
        {
          kind: 'webdav',
          url: `https://127.0.0.1:${port}/`,
          username: login.username,
          password: login.password,
        },
        {
          kind: 's3',
          endpoint: `http://127.0.0.1:${port}/`,
          region: 'us-east-1',
          bucket: 'fixture',
          initialPrefix: '',
          accessKeyId: 'fixture',
          secretAccessKey: 'fixture-secret',
          forcePathStyle: true,
        },
      ]) {
        const { provider } = createProvider(profile, true);
        try {
          await expect(provider.connect()).rejects.toBeInstanceOf(Error);
        } finally {
          await closeProvider(provider);
        }
      }
      expect(connections).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('trusted corporate Web outbound policy', () => {
  it('permits private services with vetted DNS, without permitting metadata and loopback addresses', async () => {
    await expect(corporateAddresses('10.20.30.40')).resolves.toEqual([
      { address: '10.20.30.40', family: 4 },
    ]);
    await expect(corporateAddresses('fd12::34')).resolves.toEqual([
      { address: 'fd12::34', family: 6 },
    ]);
    const resolve = vi.fn().mockResolvedValue([{ address: '172.26.3.2', family: 4 }]);
    await expect(corporateAddresses('sftp', resolve)).resolves.toEqual([
      { address: '172.26.3.2', family: 4 },
    ]);
    expect(resolve).toHaveBeenCalledWith('sftp');
    for (const host of [
      '127.0.0.1',
      '169.254.169.254',
      '100.100.100.200',
      '168.63.129.16',
      'fd00:ec2::254',
      '::1',
      'fe80::a',
      '::ffff:10.20.30.40',
    ]) {
      await expect(corporateAddresses(host)).rejects.toMatchObject({
        code: applicationErrorCodes.providerAccessDenied,
      });
    }
    resolve.mockResolvedValueOnce([
      { address: '172.26.3.2', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await expect(corporateAddresses('mixed.example.test', resolve)).rejects.toMatchObject({
      code: applicationErrorCodes.providerAccessDenied,
    });
    await expect(publicAddresses('10.20.30.40')).rejects.toMatchObject({
      code: applicationErrorCodes.providerAccessDenied,
    });
  });
});
