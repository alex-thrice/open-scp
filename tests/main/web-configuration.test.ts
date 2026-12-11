// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseWebConfiguration } from '../../src/web-server/configuration';

const issuer = 'https://id.example.test/auth/realms/openscp';
const auth = { OPENSCP_AUTH_ISSUER: issuer, OPENSCP_AUTH_CLIENT_ID: 'web' };
const adminUrl = 'https://admin.example.test/openscp';
const publicUrl = 'https://web.example.test';
const secret = 'fixture-client-secret';

describe('Web configuration', () => {
  it.each([{}, { OPENSCP_WEB_HOST: '0.0.0.0' }])(
    'mounts standalone Web at /web by default for %o',
    (environment) => {
      expect(parseWebConfiguration(environment)).toEqual({ mode: 'standalone', pathBase: '/web' });
    },
  );

  it('uses the public URL for guest Web when no authentication is configured', () => {
    expect(parseWebConfiguration({ OPENSCP_PUBLIC_URL: publicUrl })).toEqual({
      mode: 'guest',
      pathBase: '/web',
      publicUrl: publicUrl + '/web',
    });
  });

  it('defaults to Keycloak and preserves the exact issuer for the public client', () => {
    expect(parseWebConfiguration({ ...auth, OPENSCP_PUBLIC_URL: publicUrl })).toEqual({
      mode: 'authenticated',
      publicUrl: publicUrl + '/web',
      pathBase: '/web',
      auth: { provider: 'keycloak', issuer, client: { kind: 'public', id: 'web' } },
    });
  });

  it('recognizes the enterprise mode with a confidential client', () => {
    expect(
      parseWebConfiguration({
        ...auth,
        OPENSCP_AUTH_PROVIDER: 'keycloak',
        OPENSCP_AUTH_CLIENT_SECRET: secret,
        OPENSCP_ADMIN_URL: adminUrl,
      }),
    ).toEqual({
      mode: 'enterprise',
      adminUrl,
      pathBase: '/web',
      auth: {
        provider: 'keycloak',
        issuer,
        client: { kind: 'confidential', id: 'web', secret },
      },
    });
  });

  it.each([
    ['/', ''],
    ['/tools/files/', '/tools/files'],
  ])('normalizes the configured path base %s', (configuredPath, pathBase) => {
    const environment = {
      OPENSCP_WEB_PATH_BASE: configuredPath,
      OPENSCP_PUBLIC_URL: publicUrl + configuredPath,
    };
    const settings = { pathBase, publicUrl: publicUrl + pathBase };
    expect(parseWebConfiguration(environment)).toEqual({ mode: 'guest', ...settings });
    expect(parseWebConfiguration({ ...auth, ...environment })).toMatchObject({
      mode: 'authenticated',
      ...settings,
    });
  });

  it.each([{}, auth])('rejects a public URL for a different path base with %o', (environment) => {
    expect(
      parseWebConfiguration({ ...environment, OPENSCP_PUBLIC_URL: publicUrl + '/files' }),
    ).toMatchObject({ mode: 'invalid', message: expect.stringContaining('OPENSCP_PUBLIC_URL') });
  });

  it.each<{ environment: NodeJS.ProcessEnv; fields: string[] }>([
    { environment: { OPENSCP_ADMIN_URL: adminUrl }, fields: ['OPENSCP_ADMIN_URL'] },
    {
      environment: { OPENSCP_PUBLIC_URL: publicUrl, OPENSCP_ADMIN_URL: adminUrl },
      fields: ['OPENSCP_ADMIN_URL'],
    },
    {
      environment: { OPENSCP_PUBLIC_URL: publicUrl, OPENSCP_AUTH_CLIENT_ID: 'web' },
      fields: ['OPENSCP_AUTH_ISSUER'],
    },
    {
      environment: { OPENSCP_AUTH_CLIENT_SECRET: secret },
      fields: ['OPENSCP_AUTH_ISSUER', 'OPENSCP_AUTH_CLIENT_ID'],
    },
    {
      environment: { OPENSCP_AUTH_PROVIDER: 'keycloak' },
      fields: ['OPENSCP_AUTH_ISSUER', 'OPENSCP_AUTH_CLIENT_ID'],
    },
    {
      environment: { OPENSCP_AUTH_ISSUER: issuer, OPENSCP_ADMIN_URL: adminUrl },
      fields: ['OPENSCP_AUTH_CLIENT_ID'],
    },
    {
      environment: { ...auth, OPENSCP_AUTH_PROVIDER: secret },
      fields: ['OPENSCP_AUTH_PROVIDER'],
    },
  ])('rejects invalid settings for $fields', ({ environment, fields }) => {
    const result = parseWebConfiguration(environment);
    expect(result.mode).toBe('invalid');
    if (result.mode !== 'invalid') return;
    for (const field of fields) expect(result.message).toContain(field);
    expect(result.message).not.toContain(secret);
  });

  it.each([
    'OPENSCP_AUTH_PROVIDER',
    'OPENSCP_AUTH_ISSUER',
    'OPENSCP_AUTH_CLIENT_ID',
    'OPENSCP_AUTH_CLIENT_SECRET',
    'OPENSCP_ADMIN_URL',
    'OPENSCP_PUBLIC_URL',
  ])('rejects an explicitly empty %s', (field) => {
    for (const value of ['', ' \t']) {
      expect(parseWebConfiguration({ ...auth, [field]: value })).toMatchObject({
        mode: 'invalid',
        message: expect.stringContaining(field),
      });
    }
  });

  it.each([
    '/realms/openscp',
    'https://id.example.test',
    'https://id.example.test/realms/',
    'https://id.example.test/realms/openscp/',
    'https://id.example.test/realms/open%2fscp',
    'https://id.example.test/realms/openscp?',
    'https://id.example.test/realms/openscp#',
    'http://id.example.test/realms/openscp',
    'https:id.example.test/realms/openscp',
    'https://@id.example.test/realms/openscp',
    `https://user:${secret}@id.example.test/realms/openscp`,
  ])('rejects an invalid issuer %s', (invalidIssuer) => {
    const result = parseWebConfiguration({ ...auth, OPENSCP_AUTH_ISSUER: invalidIssuer });
    expect(result).toMatchObject({
      mode: 'invalid',
      message: expect.stringContaining('OPENSCP_AUTH_ISSUER'),
    });
    expect(result).not.toMatchObject({ message: expect.stringContaining(secret) });
  });

  it.each([
    { field: 'OPENSCP_ADMIN_URL', environment: auth, scenario: 'enterprise' },
    { field: 'OPENSCP_PUBLIC_URL', environment: auth, scenario: 'authenticated' },
    { field: 'OPENSCP_PUBLIC_URL', environment: {}, scenario: 'guest' },
  ])('validates $field in the $scenario configuration', ({ field, environment }) => {
    for (const value of [
      'http://example.test',
      'https:///example.test',
      'https://example.test\\path',
      'https://example.test:invalid',
      'https://example.test?unexpected',
      'https://example.test#',
      `https://user:${secret}@example.test`,
    ]) {
      const result = parseWebConfiguration({ ...environment, [field]: value });
      expect(result).toMatchObject({ mode: 'invalid', message: expect.stringContaining(field) });
      expect(result).not.toMatchObject({ message: expect.stringContaining(secret) });
    }
  });
});
