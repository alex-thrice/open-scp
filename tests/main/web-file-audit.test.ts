// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  defaultFileAuditPolicy,
  type FileAuditConfiguration,
  type FileAuditEvent,
} from '../../src/shared/enterprise-operations';
import {
  createCorporateFileAuditor,
  type FileAuditOperation,
} from '../../src/web-server/file-audit';

const authorize = async () => 'Bearer test-user-token';
const context = () => ({
  sessionId: randomUUID(),
  connectionId: randomUUID(),
  user: { iss: 'https://id.example.test/realms/openscp', sub: 'operator' },
});
const operation = (): FileAuditOperation => ({
  action: 'copy',
  outcome: 'success',
  sizeBytes: 12,
  errorCode: null,
  sides: [
    {
      context: context(),
      side: 'source',
      sourcePath: '/corporate/report.csv',
      targetPath: '/unique-personal-name/private.csv',
    },
  ],
});

const setup = (enabled: boolean, maxEvents = 10) => {
  let now = Date.parse('2026-04-15T10:00:00Z');
  let configuration: FileAuditConfiguration = {
    revision: 1,
    fileAudit: { ...defaultFileAuditPolicy, enabled },
  };
  const readPolicy = vi.fn(async () => configuration);
  const readServicePolicy = vi.fn(async () => configuration);
  const sendEvents = vi.fn(async (events: readonly FileAuditEvent[]) => ({
    accepted: events.map(({ eventId }) => eventId),
  }));
  const auditor = createCorporateFileAuditor(
    { readPolicy, readServicePolicy, sendEvents },
    {
      periodMs: 120_000,
      now: () => now,
      maxEvents,
    },
  );
  const switchPolicy = (enabled: boolean) => {
    configuration = {
      revision: configuration.revision + 1,
      fileAudit: { ...configuration.fileAudit, enabled },
    };
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return { auditor, readPolicy, readServicePolicy, sendEvents, switchPolicy, advance };
};

describe('corporate file audit queue', () => {
  it('creates no queue entry or request for a local operation and leaves audit off until policy changes', async () => {
    const { auditor, readPolicy, sendEvents, switchPolicy } = setup(false);
    try {
      auditor.record({ ...operation(), sides: [] }, authorize);
      expect(readPolicy).not.toHaveBeenCalled();
      auditor.trackSource('one', authorize);
      await auditor.check();
      auditor.record(operation(), authorize);
      await auditor.flush();
      expect(auditor.stats().queued).toBe(0);
      expect(sendEvents).not.toHaveBeenCalled();

      switchPolicy(true);
      await auditor.check();
      auditor.record(operation(), authorize);
      await vi.waitFor(() => expect(sendEvents).toHaveBeenCalledTimes(1));
      const [events] = sendEvents.mock.calls[0] ?? [];
      expect(events).toHaveLength(1);
      expect(events?.[0]).toMatchObject({
        sourcePath: '/corporate/report.csv',
        policyRevision: 2,
        sizeBytes: 12,
        outcome: 'success',
      });
      const wire = JSON.stringify(events);
      expect(wire).not.toContain('unique-personal-name');
      expect(wire).not.toContain(await authorize());
    } finally {
      auditor.close();
    }
  });

  it('pairs corporate sides, retries only unacknowledged IDs and clears the pending queue on disable', async () => {
    const { auditor, sendEvents, switchPolicy, advance } = setup(true);
    try {
      auditor.trackSource('one', authorize);
      await auditor.check();
      const first = operation();
      sendEvents.mockImplementationOnce(async (events) => ({
        accepted: events[0] ? [events[0].eventId] : [],
      }));
      sendEvents.mockRejectedValueOnce(new Error('not delivered'));
      auditor.record(
        {
          ...first,
          sides: [
            ...first.sides,
            { context: context(), side: 'destination', targetPath: '/corporate/destination.csv' },
          ],
        },
        authorize,
      );
      await vi.waitFor(() => expect(auditor.stats().queued).toBe(1));
      const [firstBatch] = sendEvents.mock.calls[0] ?? [];
      expect(firstBatch).toHaveLength(2);
      expect(firstBatch?.[0]?.operationId).toBe(firstBatch?.[1]?.operationId);
      expect(firstBatch?.[0]?.eventId).not.toBe(firstBatch?.[1]?.eventId);
      expect(firstBatch?.[1]?.sourcePath).toBeUndefined();

      advance(1500);
      await auditor.flush();
      expect(sendEvents.mock.calls[1]?.[0]).toEqual([firstBatch?.[1]]);
      expect(auditor.stats().queued).toBe(1);
      switchPolicy(false);
      await auditor.check();
      expect(auditor.stats().queued).toBe(0);
      advance(60000);
      await auditor.flush();
      expect(sendEvents).toHaveBeenCalledTimes(2);
    } finally {
      auditor.close();
    }
  });

  it('records late cancellation after logout with service policy and its original start time', async () => {
    const { auditor, readPolicy, readServicePolicy, sendEvents, advance } = setup(true);
    try {
      const stop = auditor.trackSource('owner', authorize);
      await auditor.check();
      const startedAt = '2026-04-15T10:00:00.000Z';
      advance(3400);
      stop();
      auditor.record({ ...operation(), outcome: 'cancelled', startedAt }, async () => undefined);
      await vi.waitFor(() => expect(sendEvents).toHaveBeenCalledOnce());
      expect(readPolicy).toHaveBeenCalledOnce();
      expect(readServicePolicy).toHaveBeenCalledOnce();
      expect(sendEvents.mock.calls[0]?.[0]).toMatchObject([
        { startedAt, occurredAt: '2026-04-15T10:00:03.400Z', outcome: 'cancelled' },
      ]);
      await auditor.check();
      expect(readServicePolicy).toHaveBeenCalledOnce();
    } finally {
      auditor.close();
    }
  });

  it('revalidates and delivers previously queued events after the last source is removed', async () => {
    const { auditor, readServicePolicy, sendEvents, advance } = setup(true);
    try {
      const stop = auditor.trackSource('last', authorize);
      await auditor.check();
      sendEvents.mockRejectedValueOnce(new Error('delivery unavailable'));
      auditor.record(operation(), authorize);
      await vi.waitFor(() => expect(auditor.stats().queued).toBe(1));
      await auditor.flush();
      stop();
      advance(2000);
      await auditor.check();
      expect(readServicePolicy).toHaveBeenCalledOnce();
      expect(sendEvents.mock.calls[1]?.[0]).toEqual(sendEvents.mock.calls[0]?.[0]);
      expect(auditor.stats().queued).toBe(0);
    } finally {
      auditor.close();
    }
  });

  it('reports lost enabled events during policy failure and expires undelivered data without sources', async () => {
    const { auditor, readPolicy, readServicePolicy, sendEvents, advance } = setup(true);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const stop = auditor.trackSource('last', authorize);
      await auditor.check();
      sendEvents.mockRejectedValueOnce(new Error('delivery unavailable'));
      auditor.record(operation(), authorize);
      await vi.waitFor(() => expect(auditor.stats().queued).toBe(1));
      await auditor.flush();

      readPolicy.mockRejectedValueOnce(new Error('user policy unavailable'));
      readServicePolicy.mockRejectedValue(new Error('service policy unavailable'));
      auditor.record(operation(), authorize);
      await vi.waitFor(() => expect(auditor.stats()).toMatchObject({ queued: 1, lost: 1 }));
      stop();
      advance(5000);
      await auditor.check();
      expect(readServicePolicy).toHaveBeenCalledTimes(2);
      expect(sendEvents).toHaveBeenCalledOnce();

      advance(120_000);
      await auditor.check();
      expect(readServicePolicy).toHaveBeenCalledTimes(2);
      expect(auditor.stats()).toMatchObject({ queued: 0, lost: 2, available: false });
      expect(warning.mock.calls.flat().join(' ')).not.toContain('/corporate');
    } finally {
      auditor.close();
      warning.mockRestore();
    }
  });

  it('counts overflow and never enqueues an event completed after the policy was switched off', async () => {
    const { auditor, sendEvents, switchPolicy } = setup(true, 1);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      auditor.trackSource('one', authorize);
      await auditor.check();
      sendEvents.mockRejectedValue(new Error('unavailable'));
      const example = operation();
      auditor.record(
        {
          ...example,
          sides: [
            ...example.sides,
            { context: context(), side: 'destination', targetPath: '/corporate/dst' },
          ],
        },
        authorize,
      );
      await vi.waitFor(() => expect(auditor.stats()).toMatchObject({ queued: 1, lost: 1 }));
      expect(warning.mock.calls.flat().join(' ')).not.toContain('/corporate');
      switchPolicy(false);
      auditor.record(example, authorize);
      await vi.waitFor(() => expect(auditor.stats().queued).toBe(0));
      expect(sendEvents).toHaveBeenCalledTimes(1);
    } finally {
      auditor.close();
      warning.mockRestore();
    }
  });
});
