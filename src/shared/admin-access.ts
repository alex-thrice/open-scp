import { z } from 'zod';

const id = z.uuid();
const externalId = z.string().trim().min(1).max(512);
const time = z.iso.datetime().nullable();

export const catalogPermissionSchema = z.enum(['read', 'edit', 'delete']);
const permissionSet = z
  .array(catalogPermissionSchema)
  .max(3)
  .refine((permissions) => new Set(permissions).size === permissions.length);
const assignmentPermissions = permissionSet.refine((permissions) => permissions.length > 0);

const targetFields = { folderId: id.nullable(), connectionId: id.nullable() };
const hasOneTarget = ({ folderId, connectionId }: CatalogTargetRef) =>
  (folderId === null) !== (connectionId === null);

const assignmentFields = {
  ...targetFields,
  subjectType: z.enum(['user', 'group']),
  externalId,
  permissions: assignmentPermissions,
  validFrom: time,
  validUntil: time,
};

const validInterval = ({
  validFrom,
  validUntil,
}: {
  validFrom: string | null;
  validUntil: string | null;
}) => validFrom === null || validUntil === null || Date.parse(validFrom) < Date.parse(validUntil);

export const catalogAssignmentInputSchema = z
  .strictObject(assignmentFields)
  .refine(hasOneTarget)
  .refine(validInterval);
export const catalogAssignmentSchema = z
  .object({
    id,
    issuer: z.string().min(1).max(2048),
    ...assignmentFields,
  })
  .refine(hasOneTarget)
  .refine(validInterval);
export const catalogAssignmentsSchema = z.object({ items: z.array(catalogAssignmentSchema) });
export const catalogEffectiveRequestSchema = z
  .strictObject({
    subjectId: externalId,
    ...targetFields,
  })
  .refine(hasOneTarget);
export const catalogEffectiveSchema = z.object({
  permissions: permissionSet,
  sources: z.array(
    z.object({
      permission: catalogPermissionSchema,
      assignmentId: id,
      subjectType: assignmentFields.subjectType,
      externalId,
      folderId: id.nullable(),
      validFrom: time,
      validUntil: time,
    }),
  ),
});

export interface CatalogTargetRef {
  folderId: string | null;
  connectionId: string | null;
}

export type CatalogPermission = z.infer<typeof catalogPermissionSchema>;
export type CatalogAssignmentInput = z.infer<typeof catalogAssignmentInputSchema>;
export type CatalogAssignment = z.infer<typeof catalogAssignmentSchema>;
export type CatalogEffective = z.infer<typeof catalogEffectiveSchema>;
