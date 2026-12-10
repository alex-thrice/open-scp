import { aborted } from 'node:util';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import { ApplicationError } from '../../ipc/application-error';
import { cancellableDelay, HttpClient, readHttpBody } from '../../oauth/http-client';
import { webDavCertificateAuthorities } from './tls';

const text = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => !/[\r\n\0]/u.test(value));
const challengeSchema = z.object({
  login: text,
  poll: z.object({ endpoint: text, token: text }),
});
const credentialsSchema = z.object({
  server: text,
  loginName: text.refine((value) => !value.includes(':')),
  appPassword: text,
});
const userSchema = z.object({
  ocs: z.object({
    meta: z.object({ status: z.literal('ok') }),
    data: z.object({
      id: text.refine((id) => !['.', '..'].includes(id) && !/[/\\]/u.test(id)),
    }),
  }),
});

function instanceRoot(address: string): URL {
  const url = URL.parse(address);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\\\r\n\0]/u.test(address) ||
    /%(?:2f|5c|25)/iu.test(url.pathname)
  )
    throw new ApplicationError(codes.providerInvalidPath);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function flowEndpoint(address: string, root: URL): URL {
  const url = URL.parse(address);
  if (
    !url ||
    url.origin !== root.origin ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith(root.pathname) ||
    /%(?:2f|5c|25)/iu.test(url.pathname)
  )
    throw new ApplicationError(codes.providerInvalidPath);
  return url;
}

export async function nextcloudLogin(
  serverUrl: string,
  openBrowser: (url: string) => Promise<void>,
  signal: AbortSignal,
): Promise<{ url: string; username: string; password: string }> {
  const root = instanceRoot(serverUrl);
  const deadline = AbortSignal.timeout(20 * 60 * 1000);
  const lifecycle = AbortSignal.any([signal, deadline]);
  const client = new HttpClient(webDavCertificateAuthorities());
  const request = async (
    url: URL,
    method: 'GET' | 'POST',
    headers: Record<string, string>,
    body?: string,
  ) => {
    const pending = client.start(
      url,
      method,
      { Accept: 'application/json', 'User-Agent': 'OpenSCP', ...headers },
      lifecycle,
    );
    pending.request.end(body);
    return pending.response;
  };
  const readJson = async (response: Awaited<ReturnType<typeof request>>): Promise<unknown> =>
    JSON.parse(await readHttpBody(response, 64 * 1024));

  try {
    const initial = await request(new URL('index.php/login/v2', root), 'POST', {});
    if (initial.statusCode === 404 || initial.statusCode === 405)
      throw new ApplicationError(codes.providerUnsupported);
    if (initial.statusCode === 403) throw new ApplicationError(codes.providerAccessDenied);
    if (initial.statusCode !== 200) throw new ApplicationError(codes.connectionFailed);
    const challenge = challengeSchema.safeParse(
      await readJson(initial).catch((error: unknown) => {
        if (error instanceof SyntaxError) throw new ApplicationError(codes.providerUnsupported);
        throw error;
      }),
    );
    if (!challenge.success) throw new ApplicationError(codes.providerUnsupported);
    const poll = flowEndpoint(challenge.data.poll.endpoint, root);
    const login = flowEndpoint(challenge.data.login, root);
    lifecycle.throwIfAborted();
    await Promise.race([openBrowser(login.href), aborted(lifecycle, client)]);
    lifecycle.throwIfAborted();
    for (;;) {
      const approval = await request(
        poll,
        'POST',
        { 'Content-Type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({ token: challenge.data.poll.token }).toString(),
      );
      if (approval.statusCode === 404) {
        approval.destroy();
        await cancellableDelay(1000, lifecycle);
        continue;
      }
      if (approval.statusCode === 403) throw new ApplicationError(codes.providerAccessDenied);
      if (approval.statusCode !== 200) throw new ApplicationError(codes.connectionFailed);
      const { server, loginName, appPassword } = credentialsSchema.parse(await readJson(approval));
      if (instanceRoot(server).href !== root.href)
        throw new ApplicationError(codes.providerInvalidPath);
      const user = await request(new URL('ocs/v1.php/cloud/user?format=json', root), 'GET', {
        'OCS-APIRequest': 'true',
        Authorization: `Basic ${Buffer.from(`${loginName}:${appPassword}`, 'utf8').toString('base64')}`,
      });
      if (user.statusCode === 401) throw new ApplicationError(codes.authenticationFailed);
      if (user.statusCode === 403) throw new ApplicationError(codes.providerAccessDenied);
      if (user.statusCode !== 200) throw new ApplicationError(codes.connectionFailed);
      const { ocs } = userSchema.parse(await readJson(user));
      lifecycle.throwIfAborted();
      return {
        url: new URL(`remote.php/dav/files/${encodeURIComponent(ocs.data.id)}/`, root).href,
        username: loginName,
        password: appPassword,
      };
    }
  } catch (error) {
    if (signal.aborted) throw new ApplicationError(codes.providerCancelled);
    if (deadline.aborted) throw new ApplicationError(codes.oauthTimeout);
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError(codes.connectionFailed);
  } finally {
    client.close();
  }
}
