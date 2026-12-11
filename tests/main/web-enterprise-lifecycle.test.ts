// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultFileAuditPolicy } from '@shared/enterprise-operations';
import { createEnterpriseAdmin, EnterpriseAdminError } from '../../src/web-server/enterprise-admin';
import {
  createEnterpriseLifecycle,
  type EnterpriseSessionApi,
} from '../../src/web-server/enterprise-lifecycle';

const user = { iss: 'https://auth.example.test/realms/enterprise', sub: 'subject-a' };
const initialAuthorization = 'Bearer initial-access-token';
const refreshedAuthorization = 'Bearer renewed-access-token';
const active = { active: true, validForMs: 60_000 } as const;

const fixture = () => {
  const api = {
    startSession: vi.fn<EnterpriseSessionApi['startSession']>().mockResolvedValue(active),
    renewSession: vi.fn<EnterpriseSessionApi['renewSession']>().mockResolvedValue(active),
    finishSession: vi.fn<EnterpriseSessionApi['finishSession']>().mockResolvedValue(undefined),
    auditAccess: vi.fn<EnterpriseSessionApi['auditAccess']>().mockResolvedValue(undefined),
  };
  const runtime = createEnterpriseLifecycle(api, Date.now);
  const input = {
    connectionId: randomUUID(),
    user,
    signal: new AbortController().signal,
    initialAuthorization,
    authorize: vi.fn<() => Promise<string | undefined>>().mockResolvedValue(refreshedAuthorization),
    telemetry: vi.fn().mockReturnValue({ terminalOpen: true, transferCount: 2 }),
    revoke: vi.fn(),
  };
  return { api, runtime, input };
};

describe('Web corporate session leases', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it('renews with the refreshed user token, reports terminal/transfers and closes on Admin manual termination', async () => {
    const { api, runtime, input } = fixture();
    const lease = await runtime.start(input);
    const { id, gatewayId, connectionId } = lease.context;
    expect(lease.context).toEqual({ id, gatewayId, connectionId: input.connectionId, user });
    expect(Object.isFrozen(lease.context)).toBe(true);
    expect(Object.isFrozen(lease.context.user)).toBe(true);
    expect(api.startSession).toHaveBeenCalledExactlyOnceWith(
      { id, gatewayId, connectionId },
      initialAuthorization,
      input.signal,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(input.authorize).toHaveBeenCalledOnce();
    expect(api.renewSession).toHaveBeenCalledExactlyOnceWith(
      { id, gatewayId, terminalOpen: true, transferCount: 2 },
      refreshedAuthorization,
      expect.any(AbortSignal),
    );
    api.renewSession.mockResolvedValueOnce({ active: false, reason: 'manual' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lease.check()).toBe(false);
    expect(input.revoke).toHaveBeenCalledExactlyOnceWith('manual');
    expect(api.finishSession).toHaveBeenCalledExactlyOnceWith({ id, gatewayId, reason: 'manual' });
    lease.stop('closed');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.renewSession).toHaveBeenCalledTimes(2);
    expect(api.finishSession).toHaveBeenCalledOnce();
  });

  it('expires locally while a heartbeat is pending and ignores its delayed success', async () => {
    const { api, runtime, input } = fixture();
    api.renewSession.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50_000));
      return active;
    });
    const lease = await runtime.start(input);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(lease.check()).toBe(true);
    expect(api.finishSession).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(lease.check()).toBe(false);
    expect(input.revoke).toHaveBeenCalledExactlyOnceWith('expired');
    expect(api.renewSession.mock.calls[0]?.[2].aborted).toBe(true);
    expect(api.finishSession).toHaveBeenCalledExactlyOnceWith({
      id: lease.context.id,
      gatewayId: lease.context.gatewayId,
      reason: 'expired',
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lease.check()).toBe(false);
    expect(api.finishSession).toHaveBeenCalledOnce();
  });

  it('uses the original lease boundary across outages and denies an operation before the timer fires', async () => {
    const { api, runtime, input } = fixture();
    api.renewSession.mockRejectedValue(new EnterpriseAdminError(503));
    const lease = await runtime.start(input);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lease.check()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.renewSession).toHaveBeenCalledTimes(2);
    vi.setSystemTime(60_000);
    expect(lease.check()).toBe(false);
    expect(input.revoke).toHaveBeenCalledExactlyOnceWith('expired');
  });

  it('fails closed at registration and stops with the explicit logout reason later', async () => {
    const { api, runtime, input } = fixture();
    api.startSession.mockResolvedValueOnce({ active: false, reason: 'revoked' });
    await expect(runtime.start(input)).rejects.toMatchObject({ status: 403 });
    expect(api.renewSession).not.toHaveBeenCalled();
    api.finishSession.mockClear();
    const lease = await runtime.start(input);
    lease.stop('logout');
    expect(lease.check()).toBe(false);
    expect(api.finishSession).toHaveBeenCalledExactlyOnceWith({
      id: lease.context.id,
      gatewayId: lease.context.gatewayId,
      reason: 'logout',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.renewSession).not.toHaveBeenCalled();
  });
});

describe('Web corporate lifecycle transport', () => {
  const serviceToken = 'A'.repeat(43);
  const sessionId = randomUUID();
  const gatewayId = randomUUID();
  const connectionId = randomUUID();
  const signal = new AbortController().signal;
  const json = (body: object) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

  it('separates service-only messages from requests authorized by the current user', async () => {
    const transport = vi.fn<typeof fetch>();
    transport
      .mockResolvedValueOnce(json(active))
      .mockResolvedValueOnce(json({ active: false, reason: 'revoked' }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ revision: 1, fileAudit: defaultFileAuditPolicy }))
      .mockResolvedValueOnce(json({ revision: 1, fileAudit: defaultFileAuditPolicy }))
      .mockResolvedValueOnce(json({ accepted: [] }));
    const admin = createEnterpriseAdmin('https://admin.example.test', serviceToken, transport);
    const key = { id: sessionId, gatewayId };
    await admin.startSession({ ...key, connectionId }, initialAuthorization, signal);
    const telemetry = { terminalOpen: true, transferCount: 2 };
    await admin.renewSession({ ...key, ...telemetry }, refreshedAuthorization, signal);
    await admin.finishSession({ ...key, reason: 'revoked' });
    await admin.auditAccess({
      requestId: randomUUID(),
      issuer: user.iss,
      subject: user.sub,
      action: 'login',
      outcome: 'success',
      targetId: null,
      reason: null,
    });
    await admin.fileAuditPolicy(refreshedAuthorization, signal);
    await admin.fileAuditServicePolicy(signal);
    await admin.deliverFileAudit(gatewayId, [], signal);

    expect(
      transport.mock.calls.map(([url, options]) => {
        const headers = new Headers(options?.headers);
        expect(options?.redirect).toBe('error');
        expect(headers.get('X-OpenSCP-Service-Token')).toBe(serviceToken);
        expect(headers.get('Cookie')).toBeNull();
        return [new URL(String(url)).pathname, options?.method, headers.get('Authorization')];
      }),
    ).toEqual([
      ['/internal/v1/sessions/start', 'POST', initialAuthorization],
      ['/internal/v1/sessions/heartbeat', 'POST', refreshedAuthorization],
      ['/internal/v1/sessions/finish', 'POST', null],
      ['/internal/v1/audit/access', 'POST', null],
      ['/api/v1/me/configuration', 'GET', refreshedAuthorization],
      ['/internal/v1/audit/policy', 'GET', null],
      ['/internal/v1/audit/file-operations/batch', 'POST', null],
    ]);
    const sentHeartbeat = transport.mock.calls[1]?.[1]?.body;
    expect(JSON.parse(String(sentHeartbeat))).toEqual({ ...key, ...telemetry });
  });

  it('rejects malformed or oversized leases without disclosing Admin response contents', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        json({ active: true, validForMs: 60_001, error: 'private fixture diagnostic' }),
      );
    const admin = createEnterpriseAdmin('https://admin.example.test', serviceToken, transport);
    await expect(
      admin.startSession({ id: sessionId, gatewayId, connectionId }, initialAuthorization, signal),
    ).rejects.toMatchObject({ status: 503, message: 'Enterprise Admin request failed' });
  });
});
