import { z } from 'zod';
import {
  catalogCredentialSecretSchema,
  catalogFolderSchema,
  catalogInteractiveCredentialsSchema,
  catalogTargetSchema,
  catalogUserCredentialsInputSchema,
} from './admin-catalog';
import { fileAuditPolicySchema } from './enterprise-operations';

const id = z.uuid();
const revision = z.number().int().positive();
const name = z.string().min(1).max(200);
const scope = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const enterpriseCredentialPromptSchema = z.object({
  mode: z.enum(['password', 'username-password']),
  scope,
});
export const enterpriseCredentialsRequiredSchema = z.object({
  error: z.literal('credentials_required'),
  userCredentials: enterpriseCredentialPromptSchema,
});
const connection = z.object({
  id,
  folderId: id.nullable(),
  name,
  kind: z.enum(['sftp', 'scp', 'webdav', 's3']),
  userCredentials: enterpriseCredentialPromptSchema.optional(),
});

export const enterpriseFoldersSchema = z.object({
  revision,
  items: z.array(catalogFolderSchema),
});
export const enterpriseConnectionsSchema = z.object({
  revision,
  items: z.array(connection),
});
export const enterpriseCatalogSchema = z.object({
  revision,
  folders: enterpriseFoldersSchema.shape.items,
  connections: enterpriseConnectionsSchema.shape.items,
});
export const enterpriseIdentitySchema = z.object({ sub: z.string().min(1) });
export const enterpriseConfigurationSchema = z.object({
  revision,
  fileAudit: z.union([fileAuditPolicySchema, z.strictObject({ enabled: z.literal(false) })]),
});
const connectionId = id.transform((value) => value.toLowerCase());
export const enterpriseConnectInputSchema = z.strictObject({
  connectionId,
  credentials: catalogUserCredentialsInputSchema.extend({ scope }).optional(),
});
export const enterpriseConnectActionSchema = z.strictObject({ action: z.literal('connect') });
export const enterpriseAccessRequestSchema = z.strictObject({
  connectionId,
  action: z.literal('connect'),
});
export const enterpriseAccessDecisionSchema = z.object({
  revision,
  allowed: z.boolean(),
  reason: z.literal('permission_denied').optional(),
});
const resolved = {
  revision,
  connection: z.object({ id, name, target: catalogTargetSchema }),
};
export const enterpriseResolveSchema = z.union([
  z.object({
    ...resolved,
    credential: catalogCredentialSecretSchema,
    userCredentials: z.never().optional(),
  }),
  z
    .object({
      ...resolved,
      credential: z.never().optional(),
      userCredentials: z.discriminatedUnion('mode', [
        catalogInteractiveCredentialsSchema.options[0].extend({ scope }),
        catalogInteractiveCredentialsSchema.options[1].extend({ scope }),
      ]),
    })
    .refine((input) => input.connection.target.protocol !== 's3'),
]);

export type EnterpriseCredentialPrompt = z.infer<typeof enterpriseCredentialPromptSchema>;
export type EnterpriseConnectCredentials = NonNullable<
  z.infer<typeof enterpriseConnectInputSchema>['credentials']
>;
export type EnterpriseCatalog = z.infer<typeof enterpriseCatalogSchema>;
export type EnterpriseResolved = z.infer<typeof enterpriseResolveSchema>;
