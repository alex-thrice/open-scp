import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSession } from './api';
import { usePane } from './pane';
import { restore, save, type SavedPane } from './storage';

vi.mock('./storage', () => ({ restore: vi.fn(), save: vi.fn(async () => undefined) }));
vi.mock('./api', () => ({
  disconnect: vi.fn(async () => undefined),
  listRemote: vi.fn(async () => []),
}));

const id = '00000000-0000-4000-8000-000000000001';
const session = {
  sessionId: 'remote-session',
  path: '/directory',
  kind: 'sftp',
  endpoint: 'enterprise:' + id,
  capabilities: {} as RemoteSession['capabilities'],
} satisfies RemoteSession;
const location = { kind: 'enterprise', connectionId: id } as const;
const layout: SavedPane = { active: 'right', tabs: [{ id: 'right', location }] };
const storageError = vi.fn();

describe('enterprise Web tab restoration', () => {
  beforeEach(() => {
    vi.mocked(restore).mockReset();
    vi.mocked(save).mockClear();
  });

  it('restores a corporate ID without names, paths, or connection targets', async () => {
    vi.mocked(restore).mockResolvedValue(layout);
    const { result } = renderHook(() => usePane('right', storageError, true, true));
    await waitFor(() => expect(result.current.paused).toEqual(location));
    act(() => result.current.attachEnterprise(session, id, 'Finance', 'right'));
    await waitFor(() => {
      expect(result.current.listing?.source).toMatchObject({
        kind: 'remote',
        name: 'Finance',
        connection: location,
      });
      expect(result.current.listing?.path).toBe('/directory');
      expect(vi.mocked(save)).toHaveBeenLastCalledWith('rightPane', layout);
    });
  });

  it('clears a revoked paused connection without interpreting it as personal', async () => {
    vi.mocked(restore).mockResolvedValue(layout);
    const { result } = renderHook(() => usePane('right', storageError, true, true));
    await waitFor(() => expect(result.current.paused).toEqual(location));
    act(() => result.current.forgetPausedEnterprise('right', id));
    expect(result.current.paused).toBeUndefined();
    await waitFor(() =>
      expect(vi.mocked(save)).toHaveBeenLastCalledWith('rightPane', {
        active: 'right',
        tabs: [{ id: 'right' }],
      }),
    );
  });

  it('ignores a saved enterprise ID outside corporate mode', async () => {
    vi.mocked(restore).mockResolvedValue(layout);
    const { result } = renderHook(() => usePane('right', storageError, true));
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.paused).toBeUndefined();
  });
});
