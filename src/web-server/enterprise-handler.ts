import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import {
  catalogConnectionSchema,
  catalogCredentialSecretSchema,
  type CatalogCheckResult,
  type CatalogCredentialSecret,
} from '@shared/admin-catalog';
import {
  enterpriseConnectInputSchema,
  type EnterpriseConnectCredentials,
  type EnterpriseResolved,
} from '@shared/enterprise-catalog';
import { serializeApplicationError } from '../main/ipc/application-error';
import {
  EnterpriseAdminError,
  isBearerAuthorization,
  isJson,
  matchesEnterpriseServiceToken,
  type EnterpriseAdmin,
} from './enterprise-admin';
import { closeProvider, createCorporateProvider } from './providers';
import { connectEnterprise, type CorporateTracking, type RemoteOwner } from './remote';

export const enterpriseCatalogPath = '/api/web/enterprise/catalog';
export const enterpriseConnectPath = '/api/web/enterprise/connect';
export const catalogCheckPath = '/internal/v1/catalog/check';

const checkInputSchema = z.strictObject({
  version: z.literal(1),
  maxDurationMs: z.number().int().min(1).max(7000),
  connection: catalogConnectionSchema.strict(),
  credential: catalogCredentialSecretSchema,
});

const reply = (response: ServerResponse, status: number, body: unknown) =>
  response
    .writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    })
    .end(JSON.stringify(body));

const readBody = async (request: IncomingMessage, limit: number): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let length = 0;
  if (!isJson(request.headers['content-type'])) throw new SyntaxError();
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > limit) throw new SyntaxError();
    chunks.push(bytes);
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return JSON.parse(decoder.decode(Buffer.concat(chunks)));
};

const connectionCredential = (
  resolved: EnterpriseResolved,
  supplied: EnterpriseConnectCredentials | undefined,
  response: ServerResponse,
): CatalogCredentialSecret | undefined => {
  const prompt = resolved.userCredentials;
  if (!prompt) {
    if (!supplied) return resolved.credential;
    reply(response, 409, { error: 'credentials_not_expected' });
    return;
  }
  if (!supplied || supplied.scope !== prompt.scope) {
    reply(response, 409, {
      error: 'credentials_required',
      userCredentials: { mode: prompt.mode, scope: prompt.scope },
    });
    return;
  }
  const username = prompt.mode === 'password' ? prompt.username : supplied.username;
  if (!username || (prompt.mode === 'password' && supplied.username !== undefined)) {
    reply(response, 400, { error: 'invalid_request' });
    return;
  }
  return { kind: 'password', username, password: supplied.password };
};

const requestCancellation = (response: ServerResponse) => {
  const controller = new AbortController();
  response.once('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  return controller.signal;
};

export const handleEnterprise = async (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  owner: RemoteOwner,
  admin: EnterpriseAdmin,
  authorizationForSession: () => Promise<string | undefined>,
  operations?: Omit<CorporateTracking, 'authorization'>,
) => {
  response.setHeader('Cache-Control', 'no-store');
  const signal = AbortSignal.any([requestCancellation(response), owner.signal]);
  const abortBody = () => {
    if (!request.complete) request.destroy();
  };
  signal.addEventListener('abort', abortBody, { once: true });
  try {
    const connect = url.pathname === enterpriseConnectPath;
    const method = connect ? 'POST' : 'GET';
    if (request.method !== method) {
      response.setHeader('Allow', method);
      reply(response, 405, { error: 'method_not_allowed' });
      return;
    }
    if (url.search) {
      reply(response, 400, { error: 'invalid_request' });
      return;
    }
    signal.throwIfAborted();
    let input: z.infer<typeof enterpriseConnectInputSchema> | undefined;
    if (connect) {
      try {
        input = enterpriseConnectInputSchema.parse(await readBody(request, 64 * 1024));
      } catch {
        reply(response, 400, { error: 'invalid_request' });
        return;
      }
    }
    const authorization = await authorizationForSession();
    signal.throwIfAborted();
    if (!authorization) {
      response.setHeader('X-OpenSCP-Auth-Required', '1');
      reply(response, 401, { error: 'unauthenticated' });
      return;
    }
    if (!input) {
      const catalog = await admin.catalog(authorization, signal);
      signal.throwIfAborted();
      reply(response, 200, catalog);
      return;
    }
    const resolved = await admin.resolve(input.connectionId, authorization, signal);
    signal.throwIfAborted();
    const credential = connectionCredential(resolved, input.credentials, response);
    if (!credential) return;
    try {
      await connectEnterprise(
        resolved.connection,
        credential,
        response,
        signal,
        owner,
        operations && { ...operations, authorization },
      );
    } catch (error) {
      if (error instanceof EnterpriseAdminError || owner.signal.aborted) throw error;
      const rejectedPassword =
        resolved.userCredentials !== undefined &&
        serializeApplicationError(error).code === codes.authenticationFailed;
      const reason = rejectedPassword ? 'authentication_failed' : 'connection_failed';
      if (!signal.aborted)
        operations?.lifecycle.audit({
          issuer: operations.user.iss,
          subject: operations.user.sub,
          targetId: resolved.connection.id,
          action: 'connect',
          outcome: rejectedPassword ? 'denied' : 'error',
          reason,
        });
      if (response.headersSent) response.destroy();
      else if (!response.destroyed)
        reply(response, rejectedPassword ? 422 : 502, { error: reason });
    }
  } catch (error) {
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (owner.signal.aborted) {
      response.setHeader('X-OpenSCP-Auth-Required', '1');
      reply(response, 401, { error: 'unauthenticated' });
    } else if (error instanceof EnterpriseAdminError && [401, 403].includes(error.status)) {
      reply(response, 403, { error: 'forbidden' });
    } else if (
      error instanceof EnterpriseAdminError &&
      error.status === 404 &&
      url.pathname === enterpriseConnectPath
    ) {
      reply(response, 404, { error: 'connection_not_found' });
    } else {
      reply(response, 503, { error: 'admin_unavailable' });
    }
  } finally {
    signal.removeEventListener('abort', abortBody);
    if (!request.complete) request.resume();
  }
};

const checkFailure = (error: unknown): CatalogCheckResult => {
  const { code } = serializeApplicationError(error);
  if (code === codes.hostKeyChanged) return { ok: false, code: 'ssh_fingerprint_mismatch' };
  if (code === codes.authenticationFailed) return { ok: false, code: 'authentication_failed' };
  if (code === codes.s3Tls) return { ok: false, code: 'tls_validation_failed' };
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; depth += 1) {
    const transportCode: unknown = Reflect.get(cause, 'code');
    if (
      typeof transportCode === 'string' &&
      /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/u.test(transportCode)
    )
      return { ok: false, code: 'tls_validation_failed' };
    cause = cause.cause;
  }
  return { ok: false, code: 'connection_failed' };
};

const probe = async (
  connection: z.infer<typeof catalogConnectionSchema>,
  credential: z.infer<typeof catalogCredentialSecretSchema>,
  signal: AbortSignal,
): Promise<CatalogCheckResult> => {
  signal.throwIfAborted();
  const { provider } = createCorporateProvider(connection.target, credential);
  let cancel: () => void = () => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    await Promise.race([provider.connect({ signal }), cancelled]);
    signal.throwIfAborted();
    return { ok: true };
  } catch (error) {
    return checkFailure(error);
  } finally {
    signal.removeEventListener('abort', cancel);
    await closeProvider(provider).catch(() => undefined);
  }
};

export const handleCatalogCheck = async (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  admin: EnterpriseAdmin,
  serviceToken: string,
) => {
  if (
    request.headers.origin !== undefined ||
    request.headersDistinct['x-openscp-service-token']?.length !== 1 ||
    !matchesEnterpriseServiceToken(
      request.headersDistinct['x-openscp-service-token'][0],
      serviceToken,
    )
  ) {
    reply(response, 403, { error: 'forbidden' });
    request.resume();
    return;
  }
  const authorization = request.headers.authorization;
  if (
    request.headersDistinct.authorization?.length !== 1 ||
    !isBearerAuthorization(authorization)
  ) {
    reply(response, 401, { error: 'unauthenticated' });
    request.resume();
    return;
  }
  if (request.method !== 'POST' || url.search) {
    reply(response, 400, { error: 'invalid_request' });
    request.resume();
    return;
  }
  const signal = AbortSignal.any([requestCancellation(response), AbortSignal.timeout(7000)]);
  const abortBody = () => {
    if (!request.complete) request.destroy();
  };
  signal.addEventListener('abort', abortBody, { once: true });
  try {
    await admin.verifyCatalogChecker(authorization, signal);
    let input: z.infer<typeof checkInputSchema>;
    try {
      input = checkInputSchema.parse(await readBody(request, 256 * 1024));
      if (
        input.connection.userCredentials ||
        input.connection.credentialId === null ||
        (input.connection.target.protocol === 's3') !== (input.credential.kind === 's3')
      ) {
        throw new SyntaxError();
      }
    } catch {
      if (!response.destroyed) reply(response, 400, { error: 'invalid_request' });
      return;
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(input.maxDurationMs)]);
    const result = await probe(input.connection, input.credential, deadline);
    if (!response.destroyed) reply(response, 200, result);
  } catch (error) {
    if (response.destroyed) return;
    if (error instanceof EnterpriseAdminError && error.status === 401)
      reply(response, 401, { error: 'unauthenticated' });
    else if (error instanceof EnterpriseAdminError && error.status === 403)
      reply(response, 403, { error: 'forbidden' });
    else reply(response, 503, { error: 'admin_unavailable' });
  } finally {
    signal.removeEventListener('abort', abortBody);
    if (!request.complete) request.resume();
  }
};
