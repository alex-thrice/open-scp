import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { RequestError, type AdminRequest } from './request';

export interface OperationViewProps {
  request: AdminRequest;
  version: string;
  onSessionExpired: () => void;
}

export const operationError = (error: unknown, fallback: string, onSessionExpired: () => void) => {
  if (error instanceof RequestError) {
    if (error.status === 401) {
      onSessionExpired();
      return '';
    }
    if (error.status === 403) return 'У вас нет права на это действие.';
  }
  return fallback;
};

type LoadResult<Value> =
  { kind: 'loading' } | { kind: 'ready'; value: Value } | { kind: 'error'; message: string };

export const useOperationData = <Value>(
  { request, version, onSessionExpired }: OperationViewProps,
  path: string,
  schema: z.ZodType<Value>,
  interval?: number,
) => {
  const [revision, setRevision] = useState(0);
  const [current, setCurrent] = useState<{ path: string; result: LoadResult<Value> }>();
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await request(path, schema, { version, signal: controller.signal });
        if (!controller.signal.aborted) setCurrent({ path, result: { kind: 'ready', value } });
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = operationError(
          error,
          'Не удалось получить данные из Admin API.',
          onSessionExpired,
        );
        if (message) setCurrent({ path, result: { kind: 'error', message } });
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = interval
      ? window.setInterval(() => {
          if (!document.hidden) void load();
        }, interval)
      : undefined;
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [interval, onSessionExpired, path, request, revision, schema, version]);

  return {
    result: current?.path === path ? current.result : { kind: 'loading' as const },
    refresh: () => setRevision((value) => value + 1),
    replace: (value: Value) => setCurrent({ path, result: { kind: 'ready', value } }),
  };
};

export const date = (value: string | null) =>
  value ? new Date(value).toLocaleString('ru-RU') : '—';
