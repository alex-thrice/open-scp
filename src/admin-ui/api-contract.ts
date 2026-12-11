import { z } from 'zod';

export const roles = ['catalog-admin', 'catalog-checker', 'access-admin', 'audit-reader'] as const;
export type AdminRole = (typeof roles)[number];

const resourceId = z.string().min(1);
export const adminIdentitySchema = z.object({
  issuer: z.string().min(1),
  subject: z.string().min(1),
  roles: z.array(z.enum(roles)),
});

export const catalogSchema = z.object({
  folders: z.array(
    z.object({
      id: resourceId,
      parentId: resourceId.nullable(),
      name: z.string(),
    }),
  ),
  connections: z.array(
    z.object({
      id: resourceId,
      folderId: resourceId.nullable(),
      name: z.string(),
      protocol: z.enum(['sftp', 'scp', 'webdav', 's3', 'ftp']),
      enabled: z.boolean(),
      inheritPermissions: z.boolean().optional(),
      address: z.string().optional(),
      credentialName: z.string().optional(),
      requiresUserCredentials: z.boolean().optional(),
    }),
  ),
});

export const configurationSchema = z.object({ revision: z.number().int().nonnegative() });
export const sessionSchema = z.object({ sessionVersion: z.string().min(1) });
export const logoutSchema = z.object({ location: z.string() });

export const adminPaths = {
  identity: '/api/v1/admin/me',
  catalog: '/api/v1/admin/catalog',
  assignments: '/api/v1/admin/assignments',
  accessTargets: '/api/v1/admin/access/targets',
  effectiveAccess: '/api/v1/admin/access/effective',
  sessions: '/api/v1/admin/sessions',
  accessAudit: '/api/v1/admin/audit',
  fileAudit: '/api/v1/admin/audit/file-operations',
  auditPolicy: '/api/v1/admin/audit/policy',
  configuration: '/api/v1/admin/configuration',
} as const;

export const adminResponses = new Map<string, z.ZodType>([
  [adminPaths.identity, adminIdentitySchema],
  [adminPaths.catalog, catalogSchema],
  [adminPaths.configuration, configurationSchema],
]);
