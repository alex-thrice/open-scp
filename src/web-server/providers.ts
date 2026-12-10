import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import { profileDraftSchema } from '@shared/ipc/workspace';
import type { CatalogCredentialSecret, CatalogTarget } from '@shared/admin-catalog';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import { ftpProfileDraftSchema } from '@shared/models/ftp-profile';
import { createS3ProviderPath, type ProviderPath } from '@shared/models/provider-path';
import { s3Prefix } from '@shared/models/s3-path';
import { s3CredentialsSchema, s3ProfileDraftSchema } from '@shared/models/s3-profile';
import { defaultTransferSettings, transferSettingsSchema } from '@shared/models/transfer-settings';
import { webDavUrlSchema, webDavUsernameSchema } from '@shared/models/webdav-profile';
import { ApplicationError } from '../main/ipc/application-error';
import { FtpConnection } from '../main/providers/ftp/ftp-connection';
import { FtpProvider } from '../main/providers/ftp/ftp-provider';
import type { MultipartRecord } from '../main/providers/s3/multipart-journal';
import { S3Provider } from '../main/providers/s3/s3-provider';
import { ScpConnection } from '../main/providers/scp/scp-connection';
import { ScpProvider } from '../main/providers/scp/scp-provider';
import { SftpConnection } from '../main/providers/sftp/sftp-connection';
import { SftpProvider } from '../main/providers/sftp/sftp-provider';
import { WebDavConnection } from '../main/providers/webdav/webdav-connection';
import { WebDavProvider } from '../main/providers/webdav/webdav-provider';
import {
  corporateAgents,
  publicAgents,
  resolveCorporateAddress,
  resolvePublicAddress,
} from './outbound';

export type RemoteProvider = SftpProvider | ScpProvider | FtpProvider | WebDavProvider | S3Provider;

const sshEndpoint = z.object({
  kind: z.enum(['sftp', 'scp']).default('sftp'),
  host: profileDraftSchema.shape.host,
  port: profileDraftSchema.shape.port,
});
const passwordLogin = {
  password: z.string().min(1).max(65536),
  initialDirectory: absoluteRemotePathSchema.default('/'),
  timeout: profileDraftSchema.shape.timeout.default(20000),
};
const sshLogin = sshEndpoint.extend({
  ...passwordLogin,
  username: profileDraftSchema.shape.username,
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u),
  keepalive: profileDraftSchema.shape.keepalive.default(10000),
});
const corporateSshLogin = sshLogin.extend({ username: webDavUsernameSchema });
const sftpOptions = z.object({
  transferSettings: transferSettingsSchema.default(defaultTransferSettings),
});
const ftpLogin = z.object({
  ...passwordLogin,
  kind: z.literal('ftp'),
  host: ftpProfileDraftSchema.shape.host,
  port: ftpProfileDraftSchema.shape.port,
  username: ftpProfileDraftSchema.shape.username,
});
const davLogin = z.object({
  ...passwordLogin,
  kind: z.literal('webdav'),
  url: webDavUrlSchema,
  username: webDavUsernameSchema,
});
const s3Login = z
  .object({
    ...s3ProfileDraftSchema.shape,
    ...s3CredentialsSchema.shape,
    kind: z.literal('s3'),
    name: s3ProfileDraftSchema.shape.name.default('S3'),
    id: z.uuid().nullable().optional(),
  })
  .refine((value) => value.bucket !== '' || value.initialPrefix === '');

export const remotePath = (provider: RemoteProvider, value: unknown): ProviderPath => {
  const path = absoluteRemotePathSchema.parse(value);
  if (provider.kind !== 's3') return { provider: provider.kind, path };
  if (path === '/') return createS3ProviderPath('', '');
  const slash = path.indexOf('/', 1);
  const bucket = slash === -1 ? path.slice(1) : path.slice(1, slash);
  const key = slash === -1 ? '' : path.slice(slash + 1);
  return createS3ProviderPath(bucket, key);
};

export const displayPath = (path: ProviderPath): string => {
  if (path.provider !== 's3') return path.path;
  return path.bucket ? `/${path.bucket}/${path.key}` : '/';
};

// Корень WebDAV зависит от регистра пути. SFTP и SCP могут указывать на один SSH-хост.
export const remoteEndpoint = (provider: RemoteProvider): string => {
  if (provider.kind === 's3') {
    const { endpoint, region } = provider.profile;
    return 's3:' + (endpoint ? new URL(endpoint).origin : region.toLowerCase());
  }
  if (provider.kind === 'webdav') {
    const root = provider.connection.url('/');
    return 'webdav:' + root.origin + decodeURIComponent(root.pathname).replace(/\/$/u, '');
  }
  const { host, port, username } = provider.connection.profile;
  const protocol = provider.kind === 'ftp' ? 'ftp' : 'ssh';
  return JSON.stringify([protocol, host.toLowerCase().replace(/\.$/u, ''), port, username]);
};

// Ссылка существует только для контракта профиля. Адаптер не обращается к хранилищу Desktop.
const passwordAuth = () => ({
  method: 'password' as const,
  secret: { id: randomUUID(), storage: 'safe-storage' as const },
});

export const readFingerprint = async (
  body: unknown,
  signal: AbortSignal,
  restrictOutbound = false,
) => {
  const { host, port } = sshEndpoint.parse(body);
  const connection = new SftpConnection(
    {
      id: randomUUID(),
      kind: 'sftp',
      name: host,
      host,
      port,
      username: 'probe',
      authentication: passwordAuth(),
    },
    async () => ({}),
    { getHostKey: () => undefined },
    restrictOutbound ? resolvePublicAddress : undefined,
  );
  signal.throwIfAborted();
  const cancel = () => connection.disconnect();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await connection.connect();
    throw new ApplicationError(codes.connectionFailed);
  } catch (error) {
    if (!connection.hostKey || signal.aborted) throw error;
    return connection.hostKey.fingerprint;
  } finally {
    signal.removeEventListener('abort', cancel);
    connection.disconnect();
  }
};

export const createProvider = (
  body: unknown,
  outbound: boolean | 'corporate' = false,
): { provider: RemoteProvider; path: string } => {
  const resolveHost =
    outbound === 'corporate'
      ? resolveCorporateAddress
      : outbound
        ? resolvePublicAddress
        : undefined;
  const agents = outbound === 'corporate' ? corporateAgents : outbound ? publicAgents : undefined;
  const { kind } = z.object({ kind: z.string().default('sftp') }).parse(body);
  const id = randomUUID();
  if (kind === 's3') {
    const {
      endpoint,
      region,
      bucket,
      initialPrefix,
      accessKeyId,
      forcePathStyle,
      secretAccessKey,
      sessionToken,
    } = s3Login.parse(body);
    const records = new Map<string, MultipartRecord>();
    const provider = new S3Provider(
      {
        id,
        name: bucket || 'S3',
        kind,
        region,
        accessKeyId,
        forcePathStyle,
        initialPrefix,
        ...(endpoint && { endpoint }),
        ...(bucket && { bucket }),
      },
      async () => ({ secretAccessKey, ...(sessionToken && { sessionToken }) }),
      {
        list: () => [...records.values()],
        add: (record) => records.set(record.uploadId, record),
        remove: (uploadId) => records.delete(uploadId),
      },
      agents
        ? {
            createRequestHandler: () => ({
              connectionTimeout: 10000,
              socketTimeout: 30000,
              httpAgent: agents.http({ keepAlive: true, maxSockets: 50 }),
              httpsAgent: agents.https({ keepAlive: true, maxSockets: 50 }),
            }),
          }
        : undefined,
    );
    const path = displayPath(createS3ProviderPath(bucket, s3Prefix(initialPrefix)));
    return { provider, path: absoluteRemotePathSchema.parse(path) };
  }
  const authentication = passwordAuth();
  if (kind === 'webdav') {
    const { password, ...fields } = davLogin.parse(body);
    const profile = { ...fields, id, name: fields.url, authentication };
    return {
      provider: new WebDavProvider(
        new WebDavConnection(profile, async () => ({ password }), undefined, agents),
      ),
      path: fields.initialDirectory,
    };
  }
  if (kind === 'ftp') {
    const { password, ...fields } = ftpLogin.parse(body);
    const profile = { ...fields, id, name: fields.host, authentication };
    return {
      provider: new FtpProvider(
        new FtpConnection(profile, async () => ({ password }), undefined, resolveHost),
      ),
      path: fields.initialDirectory,
    };
  }
  const login = outbound === 'corporate' ? corporateSshLogin : sshLogin;
  const { password, fingerprint, ...fields } = login.parse(body);
  const profile = { ...fields, id, name: fields.host, authentication };
  const credentials = async () => ({ password });
  const trust = { getHostKey: () => fingerprint };
  if (fields.kind === 'scp') {
    return {
      provider: new ScpProvider(
        new ScpConnection({ ...profile, kind: 'scp' }, credentials, trust, resolveHost),
      ),
      path: fields.initialDirectory,
    };
  }
  const { transferSettings } = sftpOptions.parse(body);
  const connection = new SftpConnection(
    { ...profile, kind: 'sftp' },
    credentials,
    trust,
    resolveHost,
  );
  return {
    provider: new SftpProvider(connection, () => transferSettings),
    path: fields.initialDirectory,
  };
};

export const createCorporateProvider = (
  target: CatalogTarget,
  credential: CatalogCredentialSecret,
) => {
  const { protocol, ...endpoint } = target;
  if (protocol === 's3' && credential.kind === 's3') {
    return createProvider(
      {
        kind: protocol,
        region: target.region,
        bucket: target.bucket,
        endpoint: target.endpoint ?? '',
        forcePathStyle: target.forcePathStyle ?? false,
        initialPrefix: target.initialPrefix ?? '',
        accessKeyId: credential.accessKeyId,
        secretAccessKey: credential.secretAccessKey,
        sessionToken: credential.sessionToken,
      },
      'corporate',
    );
  }
  if (protocol !== 's3' && credential.kind === 'password') {
    return createProvider(
      {
        ...endpoint,
        kind: protocol,
        username: credential.username,
        password: credential.password,
      },
      'corporate',
    );
  }
  throw new ApplicationError(codes.invalidIpcPayload);
};

export const closeProvider = async (provider: RemoteProvider) => {
  if (provider instanceof S3Provider) {
    for (const { uploadId } of provider.journal.list()) {
      await provider.cleanupUpload(uploadId).catch(() => undefined);
    }
  }
  await provider.disconnect();
};
