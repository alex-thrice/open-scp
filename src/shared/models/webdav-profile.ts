import { z } from 'zod';
import { absoluteRemotePathSchema } from './absolute-remote-path';
import type { SecretReference, WebDavConnectionProfile } from './connection-profile';

export const webDavUrlSchema = z
  .string()
  .max(8192)
  .refine((value) => {
    if (!/^https:\/\//iu.test(value) || /[\\?#\s]/u.test(value)) return false;
    try {
      const url = new URL(value);
      if (!url.hostname || url.username || url.password) return false;
      const rawPath = value.slice(value.indexOf('//') + 2).replace(/^[^/]*/u, '');
      const segments = rawPath.split('/').map(decodeURIComponent);
      return (
        segments.every((part) => !part.includes('/')) &&
        absoluteRemotePathSchema.safeParse(segments.join('/') || '/').success
      );
    } catch {
      return false;
    }
  });

export const webDavUsernameSchema = z
  .string()
  .min(1)
  .max(320)
  .regex(/^[^:\r\n\0]+$/u);
export const webDavAuthModeSchema = z.enum(['password', 'browser']);

export const webDavProfileDraftSchema = z
  .strictObject({
    id: z.uuid().nullable(),
    name: z.string().trim().min(1).max(200),
    url: webDavUrlSchema,
    username: webDavUsernameSchema,
    authMode: webDavAuthModeSchema,
    serverUrl: webDavUrlSchema.optional(),
    initialDirectory: absoluteRemotePathSchema,
    timeout: z.number().int().min(1000).max(120000),
  })
  .refine((draft) => (draft.authMode === 'browser') === (draft.serverUrl !== undefined));

export type WebDavProfileDraft = z.infer<typeof webDavProfileDraftSchema>;

export const webDavProfileFromDraft = (
  draft: WebDavProfileDraft,
  id: string,
  secret: SecretReference,
): WebDavConnectionProfile => ({
  id,
  kind: 'webdav',
  name: draft.name,
  url: draft.url,
  username: draft.username,
  ...(draft.serverUrl === undefined ? {} : { serverUrl: draft.serverUrl }),
  initialDirectory: draft.initialDirectory,
  timeout: draft.timeout,
  authentication: { method: draft.authMode, secret },
});
