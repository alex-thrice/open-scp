import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectEnterprise, useEnterpriseCatalog } from './enterprise';

const id = '00000000-0000-4000-8000-000000000001';
const catalog = (revision: number) => ({
  revision,
  folders: [],
  connections: [{ id, folderId: null, name: 'Approved', kind: 'sftp', password: 'ignored' }],
});

afterEach(() => vi.unstubAllGlobals());

describe('enterprise Web requests', () => {
  it('loads once on entry, keeps only catalog metadata and refreshes on request', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(catalog(2)))
      .mockResolvedValueOnce(Response.json(catalog(1)));
    vi.stubGlobal('fetch', fetch);

    const inactive = renderHook(() => useEnterpriseCatalog(false));
    expect(fetch).not.toHaveBeenCalled();
    inactive.unmount();

    const { result, rerender } = renderHook(() => useEnterpriseCatalog(true));
    await waitFor(() => {
      expect(result.current.status).toEqual({
        kind: 'ready',
        catalog: {
          revision: 2,
          folders: [],
          connections: [{ id, folderId: null, name: 'Approved', kind: 'sftp' }],
        },
      });
    });
    rerender();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/web/enterprise/catalog',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    );
    await act(() => result.current.refresh());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current.status).toEqual({ kind: 'unavailable' });
  });

  it.each([403, 404, 503])(
    'sends only the connection ID and propagates HTTP %i',
    async (status) => {
      const fetch = vi.fn(async () => new Response(null, { status }));
      vi.stubGlobal('fetch', fetch);
      await expect(connectEnterprise(id, new AbortController().signal)).rejects.toMatchObject({
        status,
      });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        '/api/web/enterprise/connect',
        expect.objectContaining({
          method: 'POST',
          cache: 'no-store',
          body: JSON.stringify({ connectionId: id }),
        }),
      );
    },
  );

  it('reads a valid 409 challenge after an ID-only request and sends only prompted fields', async () => {
    const challenge = { mode: 'password', scope: 's'.repeat(43) };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: 'credentials_required', userCredentials: challenge },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ error: 'authentication_failed' }, { status: 422 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await expect(connectEnterprise(id, signal)).rejects.toMatchObject({ status: 409, challenge });
    const credentials = { scope: challenge.scope, password: 'test-password' };
    await expect(connectEnterprise(id, signal, credentials)).rejects.toMatchObject({
      status: 422,
      code: 'authentication_failed',
    });
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/web/enterprise/connect',
      expect.objectContaining({ body: JSON.stringify({ connectionId: id }) }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/web/enterprise/connect',
      expect.objectContaining({ body: expect.any(String) }),
    );
    expect(JSON.parse(String(fetch.mock.lastCall?.[1]?.body))).toEqual({
      connectionId: id,
      credentials,
    });
  });
});
