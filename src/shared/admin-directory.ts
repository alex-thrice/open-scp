import { z } from 'zod';

export const directoryExternalIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s/\\?#%]+$/u)
  .refine(
    (value) =>
      value !== '.' &&
      value !== '..' &&
      ![...value].some((char) => char < ' ' || char === '\u007f'),
  );

export const directoryQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  offset: z.number().int().min(0).max(2_147_483_546),
  limit: z.number().int().min(1).max(100),
});

export const directoryUserSchema = z.object({
  issuer: z.string().min(1),
  externalId: directoryExternalIdSchema,
  username: z.string().min(1),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable(),
  enabled: z.boolean(),
});

export const directoryGroupSchema = z.object({
  issuer: z.string().min(1),
  externalId: directoryExternalIdSchema,
  name: z.string().min(1),
  path: z.string().nullable(),
  parentId: directoryExternalIdSchema.nullable(),
});

export const directoryPageSchema = <T extends z.ZodType>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    offset: directoryQuerySchema.shape.offset,
    limit: directoryQuerySchema.shape.limit,
    hasMore: z.boolean(),
    refreshedAt: z.iso.datetime(),
  });

export const directoryDetailSchema = <T extends z.ZodType>(itemSchema: T) =>
  z.object({ item: itemSchema, refreshedAt: z.iso.datetime() });

export type DirectoryQuery = z.infer<typeof directoryQuerySchema>;
export type DirectoryUser = z.infer<typeof directoryUserSchema>;
export type DirectoryGroup = z.infer<typeof directoryGroupSchema>;

export interface DirectoryPage<T> {
  items: T[];
  offset: number;
  limit: number;
  hasMore: boolean;
  refreshedAt: string;
}

export interface DirectoryDetail<T> {
  item: T;
  refreshedAt: string;
}
