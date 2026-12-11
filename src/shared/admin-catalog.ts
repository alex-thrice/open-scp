import { z } from 'zod';
import { absoluteRemotePathSchema } from './models/absolute-remote-path';
import { s3CredentialsSchema, s3EndpointSchema, s3ProfileDraftSchema } from './models/s3-profile';
import { webDavUrlSchema, webDavUsernameSchema } from './models/webdav-profile';

const id = z.uuid();
const name = z.string().trim().min(1).max(200).refine(noControls);
const folderId = id.nullable();

function noControls(value: string) {
  return ![...value].some((character) => character.charCodeAt(0) < 32 || character === '\x7f');
}

const host = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine((value) => {
    if (/[\s/%\\?#@]/u.test(value) || !noControls(value)) return false;
    if (value.includes(':')) {
      if (value.startsWith('[') && !value.endsWith(']')) return false;
      const wrapped = value.startsWith('[') ? value : '[' + value + ']';
      const url = URL.parse('https://' + wrapped + '/');
      return !!url && url.hostname.startsWith('[') && !url.port;
    }

    const dns = value.replace(/\.$/u, '');
    const validLabels = dns
      .split('.')
      .every((label) => /^[\da-z](?:[\da-z-]{0,61}[\da-z])?$/iu.test(label));
    const hostname = URL.parse('https://' + value + '/')?.hostname;
    // Сохраняем один смысл IPv4-адреса между валидацией и сетевым клиентом.
    return validLabels && hostname?.replace(/\.$/u, '') === dns.toLowerCase();
  })
  .transform((value) => (value.startsWith('[') ? value.slice(1, -1) : value));

const httpsAddress = z
  .string()
  .max(8192)
  .refine((value) => {
    const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
    if (!authority || authority.includes('@') || /[\s\\?#]/u.test(value) || !noControls(value))
      return false;
    const url = URL.parse(value);
    return !!url && !!url.hostname && url.protocol === 'https:' && !url.username && !url.password;
  });

const ssh = {
  host,
  port: z.number().int().min(1).max(65535),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u),
  initialDirectory: absoluteRemotePathSchema.optional(),
};

export const catalogTargetSchema = z.discriminatedUnion('protocol', [
  z.strictObject({ protocol: z.literal('sftp'), ...ssh }),
  z.strictObject({ protocol: z.literal('scp'), ...ssh }),
  z.strictObject({
    protocol: z.literal('webdav'),
    url: httpsAddress.pipe(webDavUrlSchema),
    initialDirectory: absoluteRemotePathSchema.optional(),
  }),
  z.strictObject({
    protocol: z.literal('s3'),
    region: s3ProfileDraftSchema.shape.region,
    bucket: s3ProfileDraftSchema.shape.bucket.refine((value) => value !== ''),
    endpoint: httpsAddress.pipe(s3EndpointSchema).optional(),
    forcePathStyle: z.boolean().optional(),
    initialPrefix: s3ProfileDraftSchema.shape.initialPrefix.optional(),
  }),
]);

const username = webDavUsernameSchema.refine(noControls);
const password = z.string().min(1).max(8192);

export const catalogInteractiveCredentialsSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('password'), username }),
  z.strictObject({ mode: z.literal('username-password') }),
]);

export const catalogUserCredentialsInputSchema = z.strictObject({
  username: username.optional(),
  password,
});

export const catalogFolderInputSchema = z.strictObject({ name });
export const catalogFolderSchema = z.object({ id, parentId: z.null(), name });
export const catalogConnectionInputSchema = z.strictObject({
  name,
  folderId,
  credentialId: id.nullable(),
  userCredentials: catalogInteractiveCredentialsSchema.optional(),
  target: catalogTargetSchema,
  enabled: z.boolean(),
  inheritPermissions: z.boolean().optional(),
});
const validCredentialChoice = (input: {
  credentialId: string | null;
  userCredentials?: z.infer<typeof catalogInteractiveCredentialsSchema> | undefined;
}) =>
  input.credentialId === null
    ? input.userCredentials !== undefined
    : input.userCredentials === undefined;

export const catalogConnectionPatchSchema = catalogConnectionInputSchema
  .partial()
  .extend({
    userCredentials: catalogInteractiveCredentialsSchema.nullable().optional(),
    confirmFingerprintChange: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).some((key) => key !== 'confirmFingerprintChange'));
export const catalogConnectionCopySchema = z
  .strictObject({
    name,
    folderId,
    credentialId: id.nullable(),
    userCredentials: catalogInteractiveCredentialsSchema.optional(),
  })
  .refine(validCredentialChoice);
export const catalogConnectionSchema = z.object({ id, ...catalogConnectionInputSchema.shape });
export const catalogConnectionCreateSchema = catalogConnectionInputSchema.refine(
  (input) =>
    validCredentialChoice(input) && (!input.userCredentials || input.target.protocol !== 's3'),
);

export const catalogCredentialSecretSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('password'),
    username,
    password,
  }),
  z.strictObject({
    kind: z.literal('s3'),
    accessKeyId: s3ProfileDraftSchema.shape.accessKeyId,
    secretAccessKey: s3CredentialsSchema.shape.secretAccessKey.max(8192),
    sessionToken: z.string().min(1).max(8192).optional(),
  }),
]);
export const catalogCredentialInputSchema = z.strictObject({
  name,
  secret: catalogCredentialSecretSchema,
});
export const catalogCredentialPatchSchema = catalogCredentialInputSchema
  .partial()
  .refine((value) => Object.keys(value).length !== 0);
export const catalogCredentialSchema = z.object({
  id,
  name,
  kind: z.enum(['password', 's3']),
  version: z.number().int().positive(),
});
export const catalogCredentialListSchema = z.object({ items: z.array(catalogCredentialSchema) });

export const catalogCheckResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'ssh_fingerprint_mismatch',
      'tls_validation_failed',
      'authentication_failed',
      'connection_failed',
    ]),
  }),
]);

export type CatalogFolderInput = z.infer<typeof catalogFolderInputSchema>;
export type CatalogFolder = z.infer<typeof catalogFolderSchema>;
export type CatalogTarget = z.infer<typeof catalogTargetSchema>;
export type CatalogProtocol = CatalogTarget['protocol'];
export type CatalogCredentialSecret = z.infer<typeof catalogCredentialSecretSchema>;
export type CatalogCredentialInput = z.infer<typeof catalogCredentialInputSchema>;
export type CatalogCredentialPatch = z.infer<typeof catalogCredentialPatchSchema>;
export type CatalogCredential = z.infer<typeof catalogCredentialSchema>;
export type CatalogInteractiveCredentials = z.infer<typeof catalogInteractiveCredentialsSchema>;
export type CatalogConnectionInput = z.infer<typeof catalogConnectionInputSchema>;
export type CatalogConnectionPatch = z.infer<typeof catalogConnectionPatchSchema>;
export type CatalogConnectionCopyInput = z.infer<typeof catalogConnectionCopySchema>;
export type CatalogConnection = z.infer<typeof catalogConnectionSchema>;
export type CatalogCheckResult = z.infer<typeof catalogCheckResultSchema>;

export interface CatalogManager {
  createFolder(input: CatalogFolderInput): Promise<CatalogFolder>;
  updateFolder(id: string, input: CatalogFolderInput): Promise<CatalogFolder>;
  deleteFolder(id: string): Promise<void>;
  createConnection(input: CatalogConnectionInput): Promise<CatalogConnection>;
  getConnection(id: string): Promise<CatalogConnection>;
  updateConnection(id: string, input: CatalogConnectionPatch): Promise<CatalogConnection>;
  deleteConnection(id: string): Promise<void>;
  copyConnection(id: string, input: CatalogConnectionCopyInput): Promise<CatalogConnection>;
  listCredentials(): Promise<CatalogCredential[]>;
  createCredential(input: CatalogCredentialInput): Promise<CatalogCredential>;
  updateCredential(id: string, input: CatalogCredentialPatch): Promise<CatalogCredential>;
  deleteCredential(id: string): Promise<void>;
  checkConnection(id: string, userBearer: string): Promise<CatalogCheckResult>;
}

export type CatalogErrorCode =
  | 'invalid_request'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'folder_not_empty'
  | 'credential_in_use'
  | 'incompatible_credentials'
  | 'fingerprint_confirmation_required'
  | 'connection_disabled'
  | 'connection_unconfigured'
  | 'user_credentials_required'
  | 'secret_unavailable'
  | 'catalog_unavailable'
  | 'service_unavailable';

export class CatalogError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 503,
    readonly code: CatalogErrorCode,
  ) {
    super(code);
  }
}
