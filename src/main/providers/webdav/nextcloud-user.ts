import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import { ApplicationError } from '../../ipc/application-error';
import { HttpClient, readHttpBody } from '../../oauth/http-client';
import { webDavStatusError } from './webdav-transport';

const envelopeSchema = z.object({
  ocs: z.object({
    meta: z.object({ status: z.string(), statuscode: z.coerce.number().int().optional() }),
    data: z.unknown().optional(),
  }),
});
const userSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(8192)
    .refine((id) => !['.', '..'].includes(id) && !/[/\\\r\n\0]/u.test(id)),
});

export async function nextcloudFilesPath(
  client: HttpClient,
  root: URL,
  username: string,
  password: string,
  signal: AbortSignal,
  timeout?: number,
): Promise<string> {
  const pending = client.start(
    new URL('ocs/v1.php/cloud/user?format=json', root),
    'GET',
    {
      Accept: 'application/json',
      'User-Agent': 'OpenSCP',
      'OCS-APIRequest': 'true',
      Authorization: `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`,
    },
    signal,
    timeout,
  );
  pending.request.end();
  const response = await pending.response;
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    response.destroy();
    if ((status >= 300 && status < 400) || [404, 405, 501].includes(status))
      throw new ApplicationError(codes.webdavEndpointNotFound);
    throw new ApplicationError(webDavStatusError(status, 'connect', 'webdav').code);
  }
  const body = await readHttpBody(response, 64 * 1024);
  let ocs;
  try {
    ocs = envelopeSchema.parse(JSON.parse(body)).ocs;
  } catch {
    throw new ApplicationError(codes.webdavEndpointNotFound);
  }
  if (ocs.meta.status !== 'ok') {
    const code = ocs.meta.statuscode;
    if (code === 997 || code === 401) throw new ApplicationError(codes.authenticationFailed);
    if (code === 403) throw new ApplicationError(codes.providerAccessDenied);
    if (code === 429) throw new ApplicationError(codes.providerRateLimited);
    throw new ApplicationError(codes.webdavEndpointNotFound);
  }
  const user = userSchema.safeParse(ocs.data);
  if (!user.success) throw new ApplicationError(codes.webdavEndpointNotFound);
  return `remote.php/dav/files/${encodeURIComponent(user.data.id)}/`;
}
