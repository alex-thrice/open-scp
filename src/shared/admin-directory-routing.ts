import { z } from 'zod';
import {
  directoryDetailSchema,
  directoryExternalIdSchema,
  directoryGroupSchema,
  directoryPageSchema,
  directoryQuerySchema,
  directoryUserSchema,
  type DirectoryQuery,
} from './admin-directory';

const prefix = '/api/v1/admin/directory/';
const matchPath =
  /^\/api\/v1\/admin\/directory\/(users|groups)(?:\/([^/]+)(?:\/(groups|members|children))?)?$/u;
const integer = (digits: number, schema: z.ZodType<number, number>) =>
  z
    .string()
    .regex(/^\d+$/u)
    .max(digits)
    .transform((value) => Number(value))
    .pipe(schema);
const pagination = z.strictObject({
  offset: integer(10, directoryQuerySchema.shape.offset).optional(),
  limit: integer(3, directoryQuerySchema.shape.limit).optional(),
});
const searchablePagination = pagination.extend({ search: directoryQuerySchema.shape.search });

const readPage = (url: URL, searchable: boolean): DirectoryQuery | undefined => {
  const values = Object.fromEntries(url.searchParams);
  if (Object.keys(values).length !== url.searchParams.size) return undefined;
  const parsed = (searchable ? searchablePagination : pagination).safeParse(values);
  if (!parsed.success) return undefined;

  const search = searchable ? values.search?.trim() : undefined;
  return {
    offset: parsed.data.offset ?? 0,
    limit: parsed.data.limit ?? 25,
    ...(search && { search }),
  };
};

export type AdminDirectoryRoute =
  | { operation: 'users' | 'groups'; query: DirectoryQuery }
  | { operation: 'user' | 'group'; externalId: string }
  | {
      operation: 'userGroups' | 'groupMembers' | 'groupChildren';
      externalId: string;
      query: DirectoryQuery;
    }
  | { operation: 'subject' };

export const adminDirectorySchemas = {
  users: directoryPageSchema(directoryUserSchema),
  groups: directoryPageSchema(directoryGroupSchema),
  user: directoryDetailSchema(directoryUserSchema),
  group: directoryDetailSchema(directoryGroupSchema),
  userGroups: directoryPageSchema(directoryGroupSchema),
  groupMembers: directoryPageSchema(directoryUserSchema),
  groupChildren: directoryPageSchema(directoryGroupSchema),
  subject: directoryDetailSchema(directoryUserSchema),
};

const invalid = { kind: 'invalid' } as const;

const allow = (pathname: string, route: AdminDirectoryRoute) => {
  const query = 'query' in route ? route.query : undefined;
  const params = query
    ? new URLSearchParams({
        offset: String(query.offset),
        limit: String(query.limit),
        ...(query.search && { search: query.search }),
      })
    : undefined;
  return { kind: 'allowed' as const, route, target: pathname + (params ? '?' + params : '') };
};

export const parseAdminDirectoryRequest = (url: URL) => {
  if (url.pathname === prefix + 'subject') {
    return url.search ? invalid : allow(url.pathname, { operation: 'subject' });
  }
  const match = matchPath.exec(url.pathname);
  if (!match) return undefined;
  const [, collection, segment, relation] = match;
  if (collection !== 'users' && collection !== 'groups') return undefined;
  const path = prefix + collection;
  if (!segment) {
    const query = readPage(url, true);
    return query ? allow(path, { operation: collection, query }) : invalid;
  }

  let externalId: string;
  try {
    const parsed = directoryExternalIdSchema.safeParse(decodeURIComponent(segment));
    if (!parsed.success) return invalid;
    externalId = parsed.data;
  } catch {
    return invalid;
  }
  const recordPath = path + '/' + encodeURIComponent(externalId);
  if (!relation) {
    return url.search
      ? invalid
      : allow(recordPath, { operation: collection === 'users' ? 'user' : 'group', externalId });
  }

  const operation =
    collection === 'users'
      ? relation === 'groups' && 'userGroups'
      : relation === 'members'
        ? 'groupMembers'
        : relation === 'children' && 'groupChildren';
  if (!operation) return undefined;
  const query = readPage(url, false);
  return query ? allow(recordPath + '/' + relation, { operation, externalId, query }) : invalid;
};
