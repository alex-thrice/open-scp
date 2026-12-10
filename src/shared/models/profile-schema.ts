import { z } from 'zod';
import type { ConnectionProfile } from './connection-profile';
import { mailruPathSchema } from './mailru-profile';
import { webDavAuthModeSchema, webDavUrlSchema, webDavUsernameSchema } from './webdav-profile';
import { absoluteRemotePathSchema } from './absolute-remote-path';
import { googleProfileDraftSchema } from './google-profile';
import { yandexPathSchema } from './yandex-profile';
import { icloudProfileDraftSchema } from './icloud-profile';

const secretReference = z.strictObject({
  id: z.string().uuid(),
  storage: z.literal('safe-storage'),
});
export const connectionProfileSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        id: z.uuid(),
        name: z.string().trim().min(1).max(200),
        kind: z.literal('webdav'),
        url: webDavUrlSchema,
        username: webDavUsernameSchema,
        serverUrl: webDavUrlSchema.optional(),
        initialDirectory: absoluteRemotePathSchema.optional(),
        timeout: z.number().int().min(1000).max(120000).optional(),
        authentication: z.strictObject({ method: webDavAuthModeSchema, secret: secretReference }),
      })
      .refine((p) => (p.authentication.method === 'browser') === (p.serverUrl !== undefined)),
    icloudProfileDraftSchema.omit({ id: true }).extend({
      id: z.string().uuid(),
      kind: z.literal('icloud'),
      initialDirectory: icloudProfileDraftSchema.shape.initialDirectory.optional(),
      timeout: icloudProfileDraftSchema.shape.timeout.optional(),
    }),
    googleProfileDraftSchema.omit({ id: true }).extend({
      id: z.string().uuid(),
      kind: z.literal('google'),
      remote: googleProfileDraftSchema.shape.remote.optional(),
      initialDirectory: googleProfileDraftSchema.shape.initialDirectory.optional(),
      timeout: googleProfileDraftSchema.shape.timeout.optional(),
    }),
    z.strictObject({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
      kind: z.literal('yandex'),
      initialDirectory: yandexPathSchema.optional(),
      timeout: z.number().int().min(1000).max(120000).optional(),
      accountId: z.string().min(1).max(200).optional(),
      accountName: z.string().min(1).max(320).optional(),
      authentication: z.strictObject({ method: z.literal('oauth'), secret: secretReference }),
    }),
    z.strictObject({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
      kind: z.literal('mailru'),
      username: z.email().max(320),
      initialDirectory: mailruPathSchema.optional(),
      timeout: z.number().int().min(1000).max(120000).optional(),
      authentication: z.strictObject({ method: z.literal('password'), secret: secretReference }),
    }),
    z.strictObject({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
      kind: z.enum(['scp', 'sftp']),
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65535),
      username: z.string().min(1).max(200),
      initialDirectory: z.string().min(1).max(32768).optional(),
      timeout: z.number().int().min(1000).max(120000).optional(),
      keepalive: z.number().int().min(1000).max(120000).optional(),
      authentication: z.discriminatedUnion('method', [
        z.strictObject({ method: z.literal('agent') }),
        z.strictObject({ method: z.literal('password'), secret: secretReference }),
        z.strictObject({
          method: z.literal('private-key'),
          privateKeyPath: z.string().min(1).max(32768),
          passphrase: secretReference.optional(),
        }),
      ]),
    }),
    z.strictObject({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
      kind: z.literal('ftp'),
      host: z
        .string()
        .trim()
        .min(1)
        .max(253)
        .refine((value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')),
      port: z.number().int().min(1).max(65535),
      username: z
        .string()
        .min(1)
        .max(200)
        .refine((value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')),
      initialDirectory: z
        .string()
        .min(1)
        .max(32768)
        .refine(
          (value) =>
            value.startsWith('/') &&
            !value.includes('\0') &&
            !value.includes('\r') &&
            !value.includes('\n'),
        )
        .optional(),
      timeout: z.number().int().min(1000).max(120000).optional(),
      authentication: z.strictObject({
        method: z.literal('password'),
        secret: secretReference,
      }),
    }),
    z.strictObject({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
      kind: z.literal('s3'),
      initialPrefix: z.string().max(1024).optional(),
      accessKeyId: z.string().optional(),
      bucket: z.string().optional(),
      endpoint: z.string().optional(),
      forcePathStyle: z.boolean(),
      region: z.string(),
      secret: secretReference.optional(),
    }),
  ])
  .transform((profile): ConnectionProfile => {
    if (profile.kind === 'webdav') {
      const { serverUrl, initialDirectory, timeout, ...required } = profile;
      return {
        ...required,
        ...(serverUrl === undefined ? {} : { serverUrl }),
        ...(initialDirectory === undefined ? {} : { initialDirectory }),
        ...(timeout === undefined ? {} : { timeout }),
      };
    }
    if (profile.kind === 'google')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        ...(profile.remote === undefined ? {} : { remote: profile.remote }),
        ...(profile.initialDirectory === undefined
          ? {}
          : { initialDirectory: profile.initialDirectory }),
        ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
      };
    if (profile.kind === 'icloud')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        remote: profile.remote,
        ...(profile.initialDirectory === undefined
          ? {}
          : { initialDirectory: profile.initialDirectory }),
        ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
      };
    if (profile.kind === 'yandex')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        authentication: profile.authentication,
        ...(profile.initialDirectory === undefined
          ? {}
          : { initialDirectory: profile.initialDirectory }),
        ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
        ...(profile.accountId === undefined ? {} : { accountId: profile.accountId }),
        ...(profile.accountName === undefined ? {} : { accountName: profile.accountName }),
      };
    if (profile.kind === 'mailru')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        username: profile.username,
        authentication: profile.authentication,
        ...(profile.initialDirectory === undefined
          ? {}
          : { initialDirectory: profile.initialDirectory }),
        ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
      };
    if (profile.kind === 's3')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        forcePathStyle: profile.forcePathStyle,
        region: profile.region,
        ...(profile.initialPrefix === undefined ? {} : { initialPrefix: profile.initialPrefix }),
        ...(profile.accessKeyId === undefined ? {} : { accessKeyId: profile.accessKeyId }),
        ...(profile.bucket === undefined ? {} : { bucket: profile.bucket }),
        ...(profile.endpoint === undefined ? {} : { endpoint: profile.endpoint }),
        ...(profile.secret === undefined ? {} : { secret: profile.secret }),
      };
    if (profile.kind === 'ftp')
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        ...(profile.initialDirectory === undefined
          ? {}
          : { initialDirectory: profile.initialDirectory }),
        ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
        authentication: profile.authentication,
      };
    const authentication = profile.authentication;
    return {
      id: profile.id,
      name: profile.name,
      kind: profile.kind,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      ...(profile.initialDirectory === undefined
        ? {}
        : { initialDirectory: profile.initialDirectory }),
      ...(profile.timeout === undefined ? {} : { timeout: profile.timeout }),
      ...(profile.keepalive === undefined ? {} : { keepalive: profile.keepalive }),
      authentication:
        authentication.method !== 'private-key'
          ? authentication
          : {
              method: 'private-key',
              privateKeyPath: authentication.privateKeyPath,
              ...(authentication.passphrase === undefined
                ? {}
                : { passphrase: authentication.passphrase }),
            },
    };
  });
