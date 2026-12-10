import { useEffect, useRef, useState } from 'react';
import { getDesktopFile, readDesktopFile, type DesktopData } from './desktopSource';
import { save, type DesktopSource } from './storage';

const databaseError = (error: unknown) => {
  if (error instanceof DOMException) {
    if (error.name === 'NotFoundError') return 'web.databaseMissing';
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError')
      return 'web.databaseAccess';
    if (error.name === 'QuotaExceededError') return 'web.databaseSize';
    if (error.name === 'NotReadableError') return 'web.databaseBusy';
  }
  return 'web.databaseInvalid';
};

export type DesktopPicker = () => Promise<DesktopSource | undefined> | undefined;

export const useDesktop = (
  initial: DesktopSource | undefined,
  snapshot: DesktopData | undefined,
  onStorageError: () => void,
) => {
  const [source, setSource] = useState(initial);
  const [data, setData] = useState(initial ? undefined : snapshot);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lastRead = useRef<{ modified: number; size: number } | undefined>(undefined);

  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const refresh = async (manual: boolean, pick?: DesktopPicker | File) => {
    if (!manual && pending.current) return;
    const version = ++generation.current;
    pending.current = true;
    if (manual) setBusy(true);
    try {
      const handle = typeof pick === 'function' ? await pick() : source;
      const file = pick instanceof File ? pick : handle && (await getDesktopFile(handle, manual));
      if (!file || generation.current !== version) return;
      if (
        !manual &&
        lastRead.current?.modified === file.lastModified &&
        lastRead.current.size === file.size
      )
        return true;
      setBusy(true);
      const next = await readDesktopFile(file);
      if (generation.current !== version) return;
      if (pick instanceof File) {
        await save('desktopSnapshot', next).catch(onStorageError);
        if (generation.current !== version) return;
        setSource(undefined);
      } else if (pick && handle) {
        await save('desktopDatabase', handle).catch(onStorageError);
        if (generation.current !== version) return;
        setSource(handle);
      }
      lastRead.current = { modified: file.lastModified, size: file.size };
      setData(next);
      setError('');
      return true;
    } catch (reason) {
      if (
        generation.current !== version ||
        (reason instanceof DOMException && reason.name === 'AbortError')
      )
        return;
      if (!pick) {
        lastRead.current = undefined;
        setData(undefined);
      }
      setError(databaseError(reason));
      return false;
    } finally {
      if (generation.current === version) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    if (!source) return;
    const check = () => {
      if (!document.hidden) void refresh(false);
    };
    check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [source]);

  const disconnect = async () => {
    generation.current++;
    pending.current = true;
    setBusy(true);
    try {
      await save('desktopDatabase', null);
      lastRead.current = undefined;
      setData(undefined);
      setSource(undefined);
      setError('');
    } catch {
      onStorageError();
    } finally {
      setBusy(false);
      pending.current = false;
    }
  };
  const isSnapshot = !source && !!data;
  return {
    source,
    data,
    busy,
    error,
    refresh,
    disconnect,
    isSnapshot,
    connected: !!source || isSnapshot,
  };
};

export type Desktop = ReturnType<typeof useDesktop>;
