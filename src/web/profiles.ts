import { z } from 'zod';
import { appearanceSchema, profileDraftSchema } from '@shared/ipc/workspace';
import { ftpProfileDraftSchema } from '@shared/models/ftp-profile';
import { profileArchiveSchema } from '@shared/models/profile-archive';
import { s3ProfileDraftSchema } from '@shared/models/s3-profile';
import { webDavProfileDraftSchema } from '@shared/models/webdav-profile';

const ssh = profileDraftSchema.shape;
const ftp = ftpProfileDraftSchema.shape;
const webDav = webDavProfileDraftSchema.shape;
const s3 = s3ProfileDraftSchema.shape;

// Project only connection metadata. Desktop credentials, key paths and authentication
// references must not reach IndexedDB, the profile archive or the gateway.
const connectionFields = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['sftp', 'scp']),
    name: ssh.name,
    host: ssh.host,
    port: ssh.port,
    username: ssh.username,
    initialDirectory: ssh.initialDirectory.default('/'),
    timeout: ssh.timeout.default(20000),
    keepalive: ssh.keepalive.default(10000),
  }),
  z.object({
    kind: z.literal('ftp'),
    name: ftp.name,
    host: ftp.host,
    port: ftp.port,
    username: ftp.username,
    initialDirectory: ftp.initialDirectory.default('/'),
    timeout: ftp.timeout.default(20000),
  }),
  z.object({
    kind: z.literal('webdav'),
    name: webDav.name,
    url: webDav.url,
    username: webDav.username,
    initialDirectory: webDav.initialDirectory.default('/'),
    timeout: webDav.timeout.default(20000),
  }),
  z
    .object({
      kind: z.literal('s3'),
      name: s3.name,
      endpoint: s3.endpoint.default(''),
      region: s3.region,
      bucket: s3.bucket.default(''),
      initialPrefix: s3.initialPrefix.default(''),
      // Older desktop records can omit the public identifier. Prompt for it when connecting.
      accessKeyId: s3.accessKeyId.or(z.literal('')).default(''),
      forcePathStyle: s3.forcePathStyle,
    })
    .refine((profile) => profile.bucket !== '' || profile.initialPrefix === ''),
]);

export type WebProfile = z.output<typeof connectionFields> & {
  readonly id: string;
  readonly group: string;
};

export type WebCredentials =
  { password: string } | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export const createWebProfile = (source: unknown, group: string): WebProfile | undefined => {
  const profile = connectionFields.safeParse(source).data;
  if (profile) return { ...profile, id: crypto.randomUUID(), group };
};

const storedIdentity = z.object({ id: z.string().min(1).max(120), group: z.string().max(100) });

export const storedWebProfile = (source: unknown): WebProfile | undefined => {
  const identity = storedIdentity.safeParse(source);
  const fields = connectionFields.safeParse(source);
  if (identity.success && fields.success) return { ...fields.data, ...identity.data };
};

export const describeProfile = (profile: WebProfile) => {
  if (profile.kind === 's3') {
    const location = [profile.bucket, profile.initialPrefix].filter(Boolean).join('/');
    return [profile.endpoint, profile.region, location].filter(Boolean).join(' · ');
  }
  if (profile.kind === 'webdav')
    return [profile.url, profile.username, profile.initialDirectory].join(' · ');
  return (
    profile.username + '@' + profile.host + ':' + profile.port + ' · ' + profile.initialDirectory
  );
};

const desktopSettingsSchema = z
  .strictObject({
    format: z.literal('openscp-web-settings'),
    version: z.literal(1),
    language: z.enum(['en', 'ru']).optional(),
    appearance: appearanceSchema.optional(),
  })
  .refine((settings) => settings.language || settings.appearance);

export const parseDesktopSettings = (text: string) => {
  const { language, appearance } = desktopSettingsSchema.parse(JSON.parse(text.trimStart()));
  return { language, appearance };
};

export const parseDesktopProfiles = (text: string) => {
  if (text.length > 1_048_576) throw new Error('OpenSCP archive exceeds the import limit.');
  const archive = profileArchiveSchema.parse(JSON.parse(text.trimStart()));
  const folders = new Map<string, string>();
  const profiles: WebProfile[] = [];
  let passwordRequired = 0;

  const addFolder = (name: string) => {
    const key = name.toLocaleLowerCase();
    if (name && !folders.has(key)) folders.set(key, name);
    return folders.get(key) ?? '';
  };
  for (const name of archive.folders ?? []) addFolder(name);
  for (const entry of archive.profiles) {
    const item = createWebProfile({ ...entry.profile, kind: entry.kind }, entry.group);
    if (!item) continue;
    if ('authMode' in entry.profile && entry.profile.authMode !== 'password') passwordRequired++;
    profiles.push({ ...item, group: addFolder(entry.group) });
  }
  return {
    profiles,
    folders: [...folders.values()],
    skipped: archive.profiles.length - profiles.length,
    passwordRequired,
  };
};

export const profileKey = (profile: WebProfile) =>
  JSON.stringify([profile.group, connectionFields.parse(profile)]);

export const mergeWebProfiles = (
  existing: readonly WebProfile[],
  incoming: readonly WebProfile[],
) => {
  const seen = new Set(existing.map(profileKey));
  const profiles = [...existing];
  for (const item of incoming) {
    const key = profileKey(item);
    if (!seen.has(key)) {
      profiles.push(item);
      seen.add(key);
    }
  }
  return profiles;
};

export const exportWebProfiles = (profiles: readonly WebProfile[], folders: readonly string[]) => {
  const archive = profileArchiveSchema.parse({
    version: 1,
    folders,
    profiles: profiles.map((item) => {
      const { kind, ...fields } = connectionFields.parse(item);
      const authentication =
        kind === 'sftp' || kind === 'scp'
          ? { authMode: 'password', privateKeyPath: '' }
          : kind === 'webdav'
            ? { authMode: 'password' }
            : {};
      return { kind, group: item.group, profile: { id: null, ...fields, ...authentication } };
    }),
  });
  const text = JSON.stringify(archive, null, 2);
  if (new Blob([text]).size > 1_048_576) throw new Error('Archive exceeds the desktop size limit.');
  return text;
};
