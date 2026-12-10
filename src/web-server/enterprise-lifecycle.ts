import { randomUUID } from 'node:crypto';
import type {
  AccessAuditInput,
  EnterpriseLease,
  EnterpriseSessionKey,
  EnterpriseTelemetry,
  SessionCloseReason,
} from '@shared/enterprise-operations';
import { EnterpriseAdminError } from './enterprise-admin';

export interface EnterpriseSessionApi {
  startSession(
    input: EnterpriseSessionKey & { connectionId: string },
    authorization: string,
    signal: AbortSignal,
  ): Promise<EnterpriseLease>;
  renewSession(
    input: EnterpriseSessionKey & EnterpriseTelemetry,
    authorization: string,
    signal: AbortSignal,
  ): Promise<EnterpriseLease>;
  finishSession(input: EnterpriseSessionKey & { reason: SessionCloseReason }): Promise<void>;
  auditAccess(input: AccessAuditInput): Promise<void>;
}

export interface CorporateSessionContext {
  readonly id: string;
  readonly connectionId: string;
  readonly gatewayId: string;
  readonly user: { readonly iss: string; readonly sub: string };
}

interface StartSession {
  connectionId: string;
  user: CorporateSessionContext['user'];
  signal: AbortSignal;
  initialAuthorization: string;
  authorize: () => Promise<string | undefined>;
  telemetry: () => EnterpriseTelemetry;
  revoke: (reason: SessionCloseReason) => void;
}

export interface CorporateSessionLease {
  readonly context: CorporateSessionContext;
  authorize(): Promise<string | undefined>;
  check(): boolean;
  stop(reason: SessionCloseReason): void;
}

const renewEveryMs = 20_000;
const retryAfterMs = 5_000;

export const createEnterpriseLifecycle = (
  api: EnterpriseSessionApi,
  now = () => performance.now(),
) => {
  const gatewayId = randomUUID();
  const audit = (input: Omit<AccessAuditInput, 'requestId'>) => {
    void api.auditAccess({ ...input, requestId: randomUUID() }).catch(() => undefined);
  };

  const start = async ({
    connectionId,
    user,
    signal,
    initialAuthorization,
    authorize,
    telemetry,
    revoke,
  }: StartSession): Promise<CorporateSessionLease> => {
    const key = { id: randomUUID(), gatewayId };
    const context = Object.freeze({ ...key, connectionId, user: Object.freeze({ ...user }) });
    const lifecycle = new AbortController();
    const operatingSignal = lifecycle.signal;
    let stopped = false;
    let deadline = 0;
    let heartbeat: NodeJS.Timeout | undefined;
    let expiry: NodeJS.Timeout | undefined;

    const stop = (reason: SessionCloseReason) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(expiry);
      clearTimeout(heartbeat);
      lifecycle.abort();
      void api.finishSession({ ...key, reason }).catch(() => undefined);
    };

    const terminate = (reason: SessionCloseReason) => {
      stop(reason);
      revoke(reason);
    };

    const check = () => {
      if (stopped) return false;
      if (deadline > now()) return true;
      terminate('expired');
      return false;
    };

    const schedule = (delay: number) => {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => void renew(), Math.max(1, delay)).unref();
    };
    const expire = () => {
      if (check()) expiry = setTimeout(expire, Math.ceil(deadline - now())).unref();
    };
    const activate = (checkedAt: number, validForMs: number) => {
      // Сетевой обмен входит в срок аренды. Локальная граница не может быть позже
      // границы, которую подтверждает Admin API.
      deadline = checkedAt + validForMs;
      clearTimeout(expiry);
      if (!check()) return false;
      const remaining = deadline - now();
      expiry = setTimeout(expire, Math.ceil(remaining)).unref();
      schedule(Math.min(renewEveryMs, remaining / 2));
      return true;
    };

    const renew = async () => {
      if (!check()) return;
      try {
        const authorization = await authorize();
        if (!check()) return;
        if (!authorization) {
          terminate('expired');
          return;
        }
        const checkedAt = now();
        const result = await api.renewSession(
          { ...key, ...telemetry() },
          authorization,
          operatingSignal,
        );
        if (!check()) return;
        if (result.active) activate(checkedAt, result.validForMs);
        else terminate(result.reason);
      } catch (error) {
        if (!check()) return;
        if (error instanceof EnterpriseAdminError && error.status !== 503) {
          terminate('revoked');
        } else {
          schedule(retryAfterMs);
        }
      }
    };

    try {
      signal.throwIfAborted();
      const checkedAt = now();
      const result = await api.startSession({ ...key, connectionId }, initialAuthorization, signal);
      signal.throwIfAborted();
      if (!result.active) {
        stop(result.reason);
        throw new EnterpriseAdminError(403);
      }
      if (!activate(checkedAt, result.validForMs)) throw new EnterpriseAdminError(503);
      return { context, authorize, check, stop };
    } catch (error) {
      stop(signal.aborted ? 'closed' : 'lost');
      throw error;
    }
  };

  return { gatewayId, start, audit };
};

export type EnterpriseLifecycle = ReturnType<typeof createEnterpriseLifecycle>;
