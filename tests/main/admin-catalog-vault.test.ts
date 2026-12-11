import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogCheckGateway } from '../../src/admin-api/catalog-check';
import { createCatalogVault } from '../../src/admin-api/catalog-vault';
import type { CatalogConnection, CatalogCredentialSecret } from '../../src/shared/admin-catalog';

const configured = <T>(value: T | undefined): T => {
  assert(value !== undefined);
  return value;
};

const key = () => randomBytes(32).toString('base64url');

describe('corporate credential vault', () => {
  const credential: CatalogCredentialSecret = {
    kind: 'password',
    username: 'sftp-fixture',
    password: 'synthetic-stage-six-secret',
  };
  const context = { id: randomUUID(), kind: 'password', version: 1 } as const;

  it('encrypts credentials with fresh nonces and authenticates record, version and ciphertext', () => {
    const vault = configured(createCatalogVault(JSON.stringify({ one: key() }), 'one'));
    const envelope = vault.seal(context, credential);
    expect(envelope.iv).not.toEqual(vault.seal(context, credential).iv);
    expect(JSON.stringify(envelope)).not.toContain(credential.password);
    expect(vault.open(context, envelope)).toEqual(credential);
    expect(() => vault.open({ ...context, id: randomUUID() }, envelope)).toThrow(
      'secret is unavailable',
    );
    expect(() => vault.open({ ...context, version: 2 }, envelope)).toThrow('secret is unavailable');
    expect(() =>
      vault.open(context, { ...envelope, tag: randomBytes(16).toString('base64url') }),
    ).toThrow('secret is unavailable');
  });

  it('rotates new writes to the active external key and fails closed if a key is missing', () => {
    const keys = { one: key(), two: key() };
    const envelope = configured(createCatalogVault(JSON.stringify(keys), 'one')).seal(
      context,
      credential,
    );
    const rotating = configured(createCatalogVault(JSON.stringify(keys), 'two'));
    const replacement = rotating.seal({ ...context, version: 2 }, credential);
    const retired = configured(createCatalogVault(JSON.stringify({ two: keys.two }), 'two'));
    expect(rotating.open(context, envelope)).toEqual(credential);
    expect(replacement.keyId).toBe('two');
    expect(retired.open({ ...context, version: 2 }, replacement)).toEqual(credential);
    expect(() => retired.open(context, envelope)).toThrow('secret is unavailable');
    expect(() => createCatalogVault(JSON.stringify(keys), undefined)).toThrow(
      'vault configuration',
    );
    expect(() => createCatalogVault(JSON.stringify({ one: 'short' }), 'one')).toThrow(
      'vault configuration',
    );
  });
});

describe('administrator connection check transport', () => {
  const endpoint = 'https://gateway.example.test/internal/v1/catalog/check';
  const token = key();
  const connection: CatalogConnection = {
    id: randomUUID(),
    credentialId: randomUUID(),
    name: 'SFTP test',
    enabled: true,
    folderId: null,
    target: {
      protocol: 'sftp',
      host: 'server.example.test',
      port: 22,
      fingerprint: 'SHA256:' + 'A'.repeat(43),
    },
  };
  const credential: CatalogCredentialSecret = {
    kind: 'password',
    username: 'check-user',
    password: 'synthetic-stage-six-secret',
  };
  const authorization = 'Bearer test.user.token';

  it.each(['ssh_fingerprint_mismatch', 'tls_validation_failed'])(
    'reports only the allowed gateway code %s',
    async (code) => {
      const transport = vi.fn<typeof fetch>(async () =>
        Response.json({ ok: false, code, details: credential.password }),
      );
      const gateway = configured(createCatalogCheckGateway(endpoint, token, transport));
      await expect(gateway({ connection, credential }, authorization)).resolves.toEqual({
        ok: false,
        code,
      });
      const [url, options] = configured(transport.mock.calls[0]);
      expect(url).toBe(endpoint);
      expect(options).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: authorization,
          'X-OpenSCP-Service-Token': token,
          'Cache-Control': 'no-store',
        },
      });
      expect(JSON.parse(String(options?.body))).toEqual({
        version: 1,
        maxDurationMs: 7000,
        connection,
        credential,
      });
    },
  );

  it('rejects insecure configuration, transport failures and unrecognised error payloads', async () => {
    expect(() => createCatalogCheckGateway(endpoint.replace('https:', 'http:'), token)).toThrow(
      'gateway configuration',
    );
    expect(() => createCatalogCheckGateway(endpoint, undefined)).toThrow('gateway configuration');
    const transport = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error(credential.password))
      .mockResolvedValueOnce(Response.json({ ok: false, code: credential.password }))
      .mockResolvedValueOnce(Response.json({ ok: true, padding: 'x'.repeat(4096) }))
      .mockResolvedValueOnce(new Response(null, { status: 302 }));
    const gateway = configured(createCatalogCheckGateway(endpoint, token, transport));
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(gateway({ connection, credential }, authorization)).rejects.toThrow(
        /^Connection check gateway is unavailable$/u,
      );
    }
  });
});
