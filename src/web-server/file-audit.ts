import { randomUUID } from 'node:crypto';
import {
  fileAuditEventSchema,
  type FileAuditAction,
  type FileAuditConfiguration,
  type FileAuditEvent,
  type FileAuditOutcome,
} from '../shared/enterprise-operations';

export interface FileAuditContext {
  sessionId: string;
  connectionId: string;
  user: FileAuditEvent['user'];
}

export interface FileAuditSide {
  context: FileAuditContext;
  side: FileAuditEvent['side'];
  action?: FileAuditAction;
  sourcePath?: string;
  targetPath?: string;
}

export interface FileAuditOperation {
  action: FileAuditAction;
  startedAt?: string;
  outcome: FileAuditOutcome;
  sizeBytes: number | null;
  errorCode: string | null;
  sides: readonly FileAuditSide[];
}

type Authorize = () => Promise<string | undefined>;

interface AuditTransport {
  readPolicy(authorization: string, signal: AbortSignal): Promise<FileAuditConfiguration>;
  readServicePolicy?(signal: AbortSignal): Promise<FileAuditConfiguration>;
  sendEvents(
    events: readonly FileAuditEvent[],
    signal: AbortSignal,
  ): Promise<{ accepted: string[] }>;
}

interface Options {
  maxEvents?: number;
  maxBytes?: number;
  periodMs?: number;
  now?: () => number;
}

interface QueueEntry {
  event: FileAuditEvent;
  bytes: number;
  attempts: number;
  retryAfter: number;
  expiresAt: number;
}

export interface CorporateFileAuditor {
  trackSource(id: string, authorize: Authorize): () => void;
  record(operation: FileAuditOperation, authorize: Authorize): void;
  check(): Promise<void>;
  flush(): Promise<void>;
  stats(): {
    queued: number;
    bytes: number;
    lost: number;
    revision: number | null;
    available: boolean;
  };
  close(): void;
}

const maxAttempts = 6;
const maxQueueAge = 120_000;
const batchLimit = 25;

const enabledFor = (
  configuration: FileAuditConfiguration,
  action: FileAuditAction,
  outcome: FileAuditOutcome,
) => {
  const { fileAudit } = configuration;
  return (
    fileAudit.enabled && fileAudit.actions.includes(action) && fileAudit.outcomes.includes(outcome)
  );
};

export const createCorporateFileAuditor = (
  transport: AuditTransport,
  { maxEvents = 1024, maxBytes = 2 * 1024 * 1024, periodMs = 5000, now = Date.now }: Options = {},
): CorporateFileAuditor => {
  const sources = new Map<string, Authorize>();
  const queue = new Map<string, QueueEntry>();
  const shutdown = new AbortController();
  let snapshot: FileAuditConfiguration | undefined;
  let queueBytes = 0;
  let lost = 0;
  let available = false;
  let inFlight: Promise<FileAuditConfiguration | undefined> | undefined;
  let delivery: Promise<void> | undefined;
  let queuedCandidates = 0;
  let sending: AbortController | undefined;

  const discard = () => {
    queue.clear();
    queueBytes = 0;
    sending?.abort();
  };

  const update = (configuration: FileAuditConfiguration) => {
    if (snapshot && configuration.revision < snapshot.revision) {
      available = false;
      return undefined;
    }
    snapshot = configuration;
    available = true;
    if (!configuration.fileAudit.enabled) discard();
    return configuration;
  };

  const needsPolicy = () => sources.size > 0 || queue.size > 0 || queuedCandidates > 0;

  const readSettings = async (
    read: (signal: AbortSignal) => Promise<FileAuditConfiguration | undefined>,
  ) => {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
    let abort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      const settings = await Promise.race([read(signal), cancelled]);
      if (settings && !shutdown.signal.aborted) return update(settings);
    } catch {
      return undefined;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
    return undefined;
  };

  const refresh = (authorize?: Authorize): Promise<FileAuditConfiguration | undefined> => {
    if (shutdown.signal.aborted || !needsPolicy()) return Promise.resolve(undefined);
    if (inFlight) return inFlight;
    const source = authorize ?? sources.values().next().value;
    const { readServicePolicy } = transport;
    inFlight = (async () => {
      if (source) {
        const settings = await readSettings(async (signal) => {
          const authorization = await source();
          signal.throwIfAborted();
          if (authorization && needsPolicy()) return transport.readPolicy(authorization, signal);
          return undefined;
        });
        if (settings) return settings;
      }
      // После выхода или отзыва владелец больше не может выдать пользовательский токен.
      if (readServicePolicy && needsPolicy() && !shutdown.signal.aborted) {
        const settings = await readSettings(readServicePolicy);
        if (settings) return settings;
      }
      available = false;
      return undefined;
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const drop = (entry: QueueEntry) => {
    if (queue.delete(entry.event.eventId)) queueBytes -= entry.bytes;
  };

  const countLoss = (amount: number) => {
    if (amount === 0) return;
    lost += amount;
    // Пишем только счётчик. Идентификаторы, пути и причины приёма остаются вне вывода.
    if (lost === amount || Math.floor((lost - amount) / 100) < Math.floor(lost / 100)) {
      console.warn(
        'OpenSCP Web: some corporate file audit events could not be queued or delivered.',
      );
    }
  };

  const expireQueue = () => {
    const currentTime = now();
    let expired = 0;
    for (const entry of queue.values()) {
      if (currentTime < entry.expiresAt) continue;
      drop(entry);
      expired++;
    }
    countLoss(expired);
  };

  const stage = (event: FileAuditEvent) => {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (queue.size >= maxEvents || queueBytes + bytes > maxBytes) {
      countLoss(1);
      return;
    }
    const queuedAt = now();
    queue.set(event.eventId, {
      event,
      bytes,
      attempts: 0,
      retryAfter: queuedAt,
      expiresAt: queuedAt + maxQueueAge,
    });
    queueBytes += bytes;
  };

  const flush = async (): Promise<void> => {
    if (delivery) return delivery;
    expireQueue();
    if (!available || !snapshot?.fileAudit.enabled || shutdown.signal.aborted) return;
    const batch = [...queue.values()]
      .filter((item) => item.retryAfter <= now())
      .slice(0, batchLimit);
    if (!batch.length) return;
    const attempt = new AbortController();
    sending = attempt;
    delivery = (async () => {
      let accepted = new Set<string>();
      try {
        const signal = AbortSignal.any([
          shutdown.signal,
          attempt.signal,
          AbortSignal.timeout(5000),
        ]);
        const acknowledged = await transport.sendEvents(
          batch.map(({ event }) => event),
          signal,
        );
        accepted = new Set(acknowledged.accepted);
      } catch {
        // Неподтверждённые записи остаются в очереди до очередной попытки.
      }
      let failed = 0;
      for (const entry of batch) {
        if (!queue.has(entry.event.eventId)) continue;
        if (accepted.has(entry.event.eventId)) drop(entry);
        else if (++entry.attempts >= maxAttempts) {
          drop(entry);
          failed++;
        } else entry.retryAfter = now() + Math.min(60_000, 1000 * 2 ** (entry.attempts - 1));
      }
      countLoss(failed);
    })().finally(() => {
      delivery = undefined;
      sending = undefined;
    });
    return delivery;
  };

  const check = async () => {
    expireQueue();
    await refresh();
    await flush();
  };
  const timer = setInterval(() => {
    void check();
  }, periodMs);
  timer.unref();

  return {
    trackSource(id, authorize) {
      sources.set(id, authorize);
      void refresh(authorize);
      return () => {
        if (sources.get(id) === authorize) sources.delete(id);
      };
    },

    record({ sides, action, startedAt, outcome, sizeBytes, errorCode }, authorize) {
      if (!sides.length || shutdown.signal.aborted) return;
      const observed = snapshot;
      const expected = observed
        ? sides.filter((side) => enabledFor(observed, side.action ?? action, outcome)).length
        : 0;
      if (observed && expected === 0) return;
      if (queuedCandidates >= maxEvents) {
        countLoss(expected);
        return;
      }
      queuedCandidates++;
      const occurredAt = new Date(now()).toISOString();
      const operationId = randomUUID();
      void refresh(authorize)
        .then((configuration) => {
          if (shutdown.signal.aborted) return;
          if (!configuration) {
            countLoss(expected);
            return;
          }
          for (const { context, side, action: sideAction, sourcePath, targetPath } of sides) {
            const recordedAction = sideAction ?? action;
            if (!enabledFor(configuration, recordedAction, outcome)) continue;
            const event = fileAuditEventSchema.safeParse({
              ...context,
              eventId: randomUUID(),
              operationId,
              occurredAt,
              ...(startedAt && { startedAt }),
              action: recordedAction,
              side,
              policyRevision: configuration.revision,
              sizeBytes,
              outcome,
              errorCode,
              ...(side !== 'destination' && sourcePath !== undefined ? { sourcePath } : {}),
              ...(side !== 'source' && targetPath !== undefined ? { targetPath } : {}),
            });
            if (event.success) stage(event.data);
            else countLoss(1);
          }
          void flush();
        })
        .finally(() => {
          queuedCandidates--;
        });
    },

    check,
    flush,
    stats: () => ({
      queued: queue.size,
      bytes: queueBytes,
      lost,
      revision: snapshot?.revision ?? null,
      available,
    }),

    close() {
      clearInterval(timer);
      shutdown.abort();
      sources.clear();
      discard();
    },
  };
};
