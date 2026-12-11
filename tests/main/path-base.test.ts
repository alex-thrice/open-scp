import { describe, expect, it } from 'vitest';
import { readPathBase, resolvePathUnderBase, stripPathBase } from '../../src/shared/path-base';

describe('HTTP base paths', () => {
  it('uses the service default unless an explicit path is configured', () => {
    expect(readPathBase(undefined, '/web')).toBe('/web');
    expect(readPathBase('/tools/files/', '/web')).toBe('/tools/files');
    expect(readPathBase('/', '/web')).toBe('');
  });

  it.each(['', 'web', '/web//files', '/web/../files', '/web/./files', '/web?tool=files'])(
    'rejects invalid base path %j',
    (value) => expect(() => readPathBase(value, '/web')).toThrow(),
  );

  it('matches on a path segment boundary and preserves root mode', () => {
    expect(stripPathBase('/web', '/web')).toBe('/');
    expect(stripPathBase('/web/api/remote/list', '/web')).toBe('/api/remote/list');
    expect(stripPathBase('/web-old/api/remote/list', '/web')).toBeUndefined();
    expect(stripPathBase('/api/remote/list', '')).toBe('/api/remote/list');
  });

  it.each([
    'https://files.example.test/admin',
    'https://files.example.test/admin/',
    'https://files.example.test/admin//',
  ])('retains the path in the upstream base URL %s', (url) =>
    expect(resolvePathUnderBase(url, '/v1/catalog?limit=1').href).toBe(
      'https://files.example.test/admin/v1/catalog?limit=1',
    ),
  );
});
