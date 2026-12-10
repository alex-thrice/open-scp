import { useEffect, useRef, useState } from 'react';
import type { WorkspaceRunner } from '@renderer/components/useWorkspaceService';
import type { TransferSnapshot } from '@shared/models/transfer-snapshot';
import { errorMessage } from './api';
import { CopyBatch, type CopyProgress } from './copy';
import type { ConflictPolicy } from './storage';

type Decision = 'overwrite' | 'rename' | 'skip';

interface Task {
  readonly batch: CopyBatch;
  snapshot: TransferSnapshot;
  progress?: CopyProgress | undefined;
  error?: string | undefined;
  canOverwrite?: boolean | undefined;
  controller?: AbortController | undefined;
  decide?: ((decision: Decision) => void) | undefined;
  policy?: Decision | undefined;
  permission?: Promise<void>;
  settled?: Promise<void> | undefined;
}

export const useTransfers = (
  defaultPolicy: ConflictPolicy,
  onFinished: (batch: CopyBatch, count?: number) => void,
) => {
  const [, render] = useState(0);
  const tasks = useRef<Task[]>([]);
  const running = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const previous = tasks.current;
      tasks.current = [];
      for (const task of previous) task.controller?.abort();
    };
  }, []);
  const refresh = () => {
    if (mounted.current) render((version) => version + 1);
  };

  const update = (task: Task, changes: Partial<TransferSnapshot>) => {
    task.snapshot = { ...task.snapshot, ...changes };
    refresh();
  };

  const drain = async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (;;) {
        const task = tasks.current.find(({ snapshot }) => snapshot.state === 'queued');
        if (!task) return;
        const controller = new AbortController();
        let finish: (() => void) | undefined;
        task.settled = new Promise<void>((resolve) => {
          finish = resolve;
        });
        task.controller = controller;
        const started = Date.now();
        const previousBytes = task.snapshot.transferredBytes;
        update(task, { state: 'running' });
        let count: number | undefined;
        try {
          await task.permission;
          controller.signal.throwIfAborted();
          count = await task.batch.run({
            signal: controller.signal,
            progress: (progress) => {
              task.progress = progress;
              const elapsed = (Date.now() - started) / 1000;
              const speed =
                elapsed >= 1 ? Math.max(0, Number(progress.bytes - previousBytes)) / elapsed : 0;
              update(task, {
                transferredBytes: progress.bytes,
                totalBytes: progress.size,
                elapsed,
                speed,
                remaining: speed ? Number(progress.size - progress.bytes) / speed : null,
              });
            },
            conflict: (path, sourcePath, canOverwrite) => {
              if (task.policy && (task.policy !== 'overwrite' || canOverwrite))
                return Promise.resolve(task.policy);
              return new Promise<Decision>((resolve, reject) => {
                const signal = controller.signal;
                signal.throwIfAborted();
                const cancel = () => reject(signal.reason);
                signal.addEventListener('abort', cancel, { once: true });
                task.canOverwrite = canOverwrite;
                task.decide = (decision) => {
                  signal.removeEventListener('abort', cancel);
                  resolve(decision);
                };
                update(task, {
                  state: 'requiring-review',
                  conflictPath: path,
                  conflictSourcePath: sourcePath,
                });
              });
            },
          });
          update(task, { state: 'completed', conflictPath: null });
        } catch (error) {
          task.error = controller.signal.aborted ? undefined : errorMessage(error);
          update(task, {
            state: controller.signal.aborted ? 'cancelled' : 'failed',
            conflictPath: null,
          });
        } finally {
          task.controller = undefined;
          task.decide = undefined;
          finish?.();
          task.settled = undefined;
          if (mounted.current) onFinishedRef.current(task.batch, count);
        }
      }
    } finally {
      running.current = false;
    }
  };

  const requestPermission = (task: Task) => {
    task.permission = task.batch.requestWrite();
    void task.permission.catch(() => undefined);
  };

  const enqueue = (batch: CopyBatch) => {
    const sourcePath =
      (batch.entries.length === 1 ? batch.entries[0]?.path : undefined) ?? batch.from.path;
    const label = (source: CopyBatch['from']['source']) =>
      source.kind === 'local' ? source.root.name : source.name;
    const task: Task = {
      batch,
      policy: defaultPolicy === 'ask' ? undefined : defaultPolicy,
      snapshot: {
        id: crypto.randomUUID(),
        workspaceId: 'web',
        sourcePath: label(batch.from.source) + ' · ' + sourcePath,
        destinationPath: label(batch.to.source) + ' · ' + batch.to.path,
        direction: batch.to.source.kind === 'local' ? 'download' : 'upload',
        state: 'queued',
        conflictPolicy: 'ask',
        transferredBytes: 0n,
        totalBytes: 0n,
        elapsed: 0,
        remaining: null,
        speed: 0,
        errorKey: null,
        conflictPath: null,
      },
    };
    requestPermission(task);
    tasks.current.push(task);
    refresh();
    void drain();
  };

  const run: WorkspaceRunner = async (request) => {
    if (request.action === 'clear-transfer-history') {
      tasks.current = tasks.current.filter(
        ({ snapshot }) => !['failed', 'cancelled', 'completed'].includes(snapshot.state),
      );
      refresh();
      return;
    }
    if (!('id' in request)) return;
    const task = tasks.current.find(({ snapshot }) => snapshot.id === request.id);
    if (!task) return;
    if (request.action === 'cancel-transfer') {
      if (task.snapshot.state === 'queued') update(task, { state: 'cancelled' });
      task.controller?.abort();
    } else if (
      request.action === 'retry-transfer' &&
      ['failed', 'cancelled'].includes(task.snapshot.state)
    ) {
      task.error = undefined;
      task.policy = defaultPolicy === 'ask' ? undefined : defaultPolicy;
      requestPermission(task);
      update(task, { state: 'queued', errorKey: null });
      void drain();
    } else if (request.action === 'resolve-conflict' && task.decide) {
      const { policy } = request;
      if (policy !== 'overwrite' && policy !== 'rename' && policy !== 'skip') return;
      if (policy === 'overwrite' && task.canOverwrite === false) return;
      if (request.applyToAll) task.policy = policy;
      const decide = task.decide;
      task.decide = undefined;
      update(task, { state: 'running', conflictPath: null });
      decide(policy);
    }
    return undefined;
  };

  const tasksUsing = (source: CopyBatch['from']['source']) =>
    tasks.current.filter(
      ({ snapshot, batch }) =>
        ['queued', 'running', 'requiring-review'].includes(snapshot.state) &&
        (batch.from.source === source || batch.to.source === source),
    );

  const isUsing = (source: CopyBatch['from']['source']) => tasksUsing(source).length > 0;
  const cancelFor = async (source: CopyBatch['from']['source']) => {
    const affected = tasksUsing(source);
    for (const task of affected) {
      if (task.snapshot.state === 'queued') update(task, { state: 'cancelled' });
      task.controller?.abort();
    }
    await Promise.all(affected.map((task) => task.settled));
  };

  return {
    enqueue,
    run,
    isUsing,
    cancelFor,
    snapshots: tasks.current.map(({ snapshot }) => snapshot),
    details: Object.fromEntries(
      tasks.current.map(({ snapshot, error, progress, canOverwrite }) => [
        snapshot.id,
        {
          error,
          canOverwrite,
          current: progress && {
            path: progress.path,
            bytes: progress.currentBytes,
            size: progress.currentSize,
          },
        },
      ]),
    ),
  };
};
