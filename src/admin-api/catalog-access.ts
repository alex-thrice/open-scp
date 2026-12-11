import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import {
  type CatalogAssignment,
  type CatalogAssignmentInput,
  type CatalogEffective,
  type CatalogPermission,
  type CatalogTargetRef,
} from '../shared/admin-access';
import {
  CatalogError,
  type CatalogFolder,
  type CatalogInteractiveCredentials,
  type CatalogTarget,
} from '../shared/admin-catalog';
import { directoryExternalIdSchema, type DirectoryGroup } from '../shared/admin-directory';
import {
  connectionFields,
  connectionRecord,
  credentialRecord,
  credentialRecordFields,
  type ConnectionRecord,
  type ConnectionRow,
  type CredentialRecord,
  type CredentialRow,
  usableCatalogConnection,
} from './catalog-repository';
import { IdentityDirectoryUnavailable, type IdentityDirectory } from './identity-directory';

interface CatalogConnectionSummary extends Pick<
  ConnectionRecord,
  'id' | 'name' | 'folderId' | 'protocol' | 'enabled'
> {
  requiresUserCredentials?: true;
  inheritPermissions?: boolean;
  address?: string;
  credentialName?: string;
  userCredentials?: CatalogInteractiveCredentials;
  target?: CatalogTarget;
}

interface CatalogSummary {
  folders: CatalogFolder[];
  connections: CatalogConnectionSummary[];
}

interface AccessSnapshot {
  connection: ConnectionRecord;
  credential: CredentialRecord | null;
}

export interface CatalogAccess {
  assignments(issuer: string): Promise<{ items: CatalogAssignment[] }>;
  saveAssignment(
    issuer: string,
    input: CatalogAssignmentInput,
    id?: string,
  ): Promise<CatalogAssignment | null>;
  deleteAssignment(issuer: string, id: string): Promise<boolean>;
  effective(issuer: string, subjectId: string, target: CatalogTargetRef): Promise<CatalogEffective>;
  scopedCatalog(issuer: string, subjectId: string): Promise<CatalogSummary>;
  userCatalog(issuer: string, subjectId: string): Promise<CatalogSummary & { revision: number }>;
  checkAccess(
    issuer: string,
    subjectId: string,
    connectionId: string,
  ): Promise<{ revision: number; allowed: boolean; membershipHash?: string }>;
  resolveAccess(
    issuer: string,
    subjectId: string,
    connectionId: string,
  ): Promise<{ revision: number; snapshot: AccessSnapshot } | null>;
}

const maxGroups = 10_000;
const maxHierarchyDepth = 64;
const pageSize = 100;
const availableTime = 15_000;

const directoryIdentity = async (
  directory: IdentityDirectory,
  issuer: string,
  subjectId: string,
) => {
  const started = Date.now();
  const ensureTime = () => {
    if (Date.now() - started > availableTime) throw new IdentityDirectoryUnavailable();
  };
  if (!directoryExternalIdSchema.safeParse(subjectId).success) return null;
  const user = await directory.resolveSubject(issuer, subjectId);
  if (!user || !user.item.enabled) return null;
  if (user.item.issuer !== issuer || user.item.externalId !== subjectId)
    throw new IdentityDirectoryUnavailable();

  const membership = new Map<string, DirectoryGroup>();
  for (let offset = 0; offset < maxGroups; offset += pageSize) {
    ensureTime();
    const page = await directory.userGroups(subjectId, { offset, limit: pageSize });
    if (
      !page ||
      page.offset !== offset ||
      page.limit !== pageSize ||
      page.items.length > pageSize ||
      (page.hasMore && (page.items.length !== pageSize || offset + pageSize >= maxGroups))
    )
      throw new IdentityDirectoryUnavailable();
    for (const group of page.items) {
      if (group.issuer !== issuer || membership.has(group.externalId))
        throw new IdentityDirectoryUnavailable();
      membership.set(group.externalId, group);
    }
    if (!page.hasMore) break;
  }

  const getGroup = async (groupId: string) => {
    ensureTime();
    const detail = await directory.group(groupId);
    if (!detail || detail.item.externalId !== groupId || detail.item.issuer !== issuer) {
      throw new IdentityDirectoryUnavailable();
    }
    return detail.item;
  };

  const unresolvedHierarchy = (group: DirectoryGroup) =>
    group.parentId === null && group.path !== null && group.path !== '/' + group.name;
  const resolved = new Set<string>();
  for (const entry of membership.values()) {
    const chain = new Set<string>();
    let group: DirectoryGroup | undefined = entry;
    while (group && !resolved.has(group.externalId)) {
      if (chain.size >= maxHierarchyDepth || chain.has(group.externalId))
        throw new IdentityDirectoryUnavailable();
      chain.add(group.externalId);
      if (unresolvedHierarchy(group)) {
        group = await getGroup(group.externalId);
        if (!group.parentId) throw new IdentityDirectoryUnavailable();
      }
      if (!group.parentId) break;
      const parent: DirectoryGroup | undefined = membership.get(group.parentId);
      group = parent ?? (await getGroup(group.parentId));
      if (membership.size >= maxGroups && !membership.has(group.externalId))
        throw new IdentityDirectoryUnavailable();
      membership.set(group.externalId, group);
    }
    for (const id of chain) resolved.add(id);
  }
  ensureTime();
  return [...resolved];
};

interface AssignmentRow extends Omit<CatalogAssignment, 'validFrom' | 'validUntil'> {
  validFrom: string | Date | null;
  validUntil: string | Date | null;
}

const assignmentFields = `
  id, issuer, subject_type AS "subjectType", external_id AS "externalId", permissions,
  folder_id AS "folderId", connection_id AS "connectionId",
  valid_from AS "validFrom", valid_until AS "validUntil"
`;

const toAssignment = ({
  validFrom,
  validUntil,
  ...assignment
}: AssignmentRow): CatalogAssignment => ({
  ...assignment,
  validFrom: validFrom === null ? null : new Date(validFrom).toISOString(),
  validUntil: validUntil === null ? null : new Date(validUntil).toISOString(),
});

const permissionOrder: readonly CatalogPermission[] = ['read', 'edit', 'delete'];

interface AccessState {
  revision: number;
  groupsResolved: boolean;
}

const requireAccessState = <Result extends AccessState>(result: Result | undefined): Result => {
  if (!result) throw new Error('Missing Admin catalog revision');
  if (!result.groupsResolved) throw new IdentityDirectoryUnavailable();
  return result;
};

const accessScope = `
  WITH state AS (
    SELECT revision,
           ($4::boolean OR NOT EXISTS (
             SELECT 1 FROM openscp_admin.assignments WHERE issuer = $1 AND subject_type = 'group'
           )) AS "groupsResolved"
    FROM openscp_admin.configuration WHERE singleton
  ), grants AS (
    SELECT a.*
    FROM openscp_admin.assignments a
    WHERE a.issuer = $1 AND (SELECT "groupsResolved" FROM state)
      AND $2::text IS NOT NULL AND (
        (a.subject_type = 'user' AND a.external_id = $2) OR
        (a.subject_type = 'group' AND a.external_id = ANY($3::text[]))
      )
      AND (a.valid_from IS NULL OR a.valid_from <= statement_timestamp())
      AND (a.valid_until IS NULL OR a.valid_until > statement_timestamp())
  )
`;

const connectionGrant =
  '(a.connection_id = c.id OR (c.inherit_permissions AND a.folder_id = c.folder_id))';
const readGrant = "a.permissions @> ARRAY['read']::text[]";
const connectionRead = `EXISTS (SELECT 1 FROM grants a WHERE ${connectionGrant} AND ${readGrant})`;
type ScopeValues = [
  issuer: string,
  subjectId: string | null,
  groupIds: string[],
  directoryAvailable: boolean,
];

export const createPostgresCatalogAccess = (
  database: Pool,
  directory?: IdentityDirectory,
): CatalogAccess => {
  const subjectScope = async (issuer: string, subjectId: string): Promise<ScopeValues> => {
    if (!directory) return [issuer, subjectId, [], false];
    const groups = await directoryIdentity(directory, issuer, subjectId);
    return [issuer, groups === null ? null : subjectId, groups ?? [], true];
  };

  const visibleCatalog = async (issuer: string, subjectId: string, activeOnly: boolean) => {
    const result = await database.query<AccessState & CatalogSummary>(
      `
        ${accessScope}, visible_folders AS (
          SELECT f.id, f.name, f.parent_id AS "parentId"
          FROM openscp_admin.folders f
          WHERE EXISTS (SELECT 1 FROM grants a WHERE a.folder_id = f.id AND ${readGrant})
        )
        SELECT state.*,
               COALESCE((
                 SELECT jsonb_agg(f ORDER BY f.name, f.id) FROM visible_folders f
               ), '[]'::jsonb) AS folders,
               COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'id', c.id, 'folderId', f.id, 'name', c.name, 'protocol', c.protocol, 'enabled', c.enabled
                 ) || CASE
                   WHEN c.user_credentials IS NULL THEN '{}'::jsonb
                   WHEN $5::boolean THEN jsonb_build_object('target', c.target, 'userCredentials', c.user_credentials)
                   ELSE '{"requiresUserCredentials":true}'::jsonb
                 END || CASE WHEN $5::boolean THEN '{}'::jsonb ELSE jsonb_strip_nulls(jsonb_build_object(
                   'inheritPermissions', c.inherit_permissions,
                   'address', CASE
                     WHEN c.protocol IN ('sftp', 'scp') THEN
                       (CASE WHEN strpos(c.target->>'host', ':') > 0 THEN '[' || (c.target->>'host') || ']'
                             ELSE c.target->>'host' END) || ':' || (c.target->>'port')
                     WHEN c.protocol = 'webdav' THEN substring(c.target->>'url' FROM '(?i)^https://([^/?#@]+)(?:[/?#]|$)')
                     WHEN c.protocol = 's3' THEN c.target->>'bucket'
                   END,
                   'credentialName', credential.name
                 )) END ORDER BY c.name, c.id)
                 FROM openscp_admin.connections c LEFT JOIN visible_folders f ON f.id = c.folder_id
                 LEFT JOIN openscp_admin.credentials credential ON NOT $5::boolean AND credential.id = c.credential_id
                 WHERE ${connectionRead} AND (NOT $5::boolean OR (${usableCatalogConnection}))
               ), '[]'::jsonb) AS connections
        FROM state
      `,
      [...(await subjectScope(issuer, subjectId)), activeOnly],
    );
    const { revision, folders, connections } = requireAccessState(result.rows[0]);
    return { revision, folders, connections };
  };

  return {
    assignments: async (issuer) => {
      const result = await database.query<AssignmentRow>(
        `SELECT ${assignmentFields} FROM openscp_admin.assignments
         WHERE issuer = $1 ORDER BY subject_type, external_id, id`,
        [issuer],
      );
      return { items: result.rows.map(toAssignment) };
    },

    saveAssignment: async (issuer, input, id) => {
      const {
        subjectType,
        externalId,
        folderId,
        connectionId,
        permissions,
        validFrom,
        validUntil,
      } = input;
      if (directory) {
        if (!directoryExternalIdSchema.safeParse(externalId).success)
          throw new CatalogError(400, 'invalid_request');
        const detail =
          subjectType === 'user'
            ? await directory.resolveSubject(issuer, externalId)
            : await directory.group(externalId);
        if (!detail || detail.item.issuer !== issuer || detail.item.externalId !== externalId) {
          throw new CatalogError(404, 'not_found');
        }
      }
      const values = [
        issuer,
        subjectType,
        externalId,
        folderId,
        connectionId,
        permissions,
        validFrom,
        validUntil,
      ];
      try {
        const result =
          id === undefined
            ? await database.query<AssignmentRow>(
                `INSERT INTO openscp_admin.assignments
                 (issuer, subject_type, external_id, folder_id, connection_id, permissions, valid_from, valid_until)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${assignmentFields}`,
                values,
              )
            : await database.query<AssignmentRow>(
                `UPDATE openscp_admin.assignments
               SET subject_type = $2, external_id = $3, folder_id = $4, connection_id = $5,
                   permissions = $6, valid_from = $7, valid_until = $8
               WHERE issuer = $1 AND id = $9 RETURNING ${assignmentFields}`,
                [...values, id],
              );
        return result.rows[0] ? toAssignment(result.rows[0]) : null;
      } catch (error) {
        if (typeof error !== 'object' || error === null || !('code' in error)) throw error;
        if (error.code === '23503') throw new CatalogError(404, 'not_found');
        if (error.code === '23514' || error.code === '22P02')
          throw new CatalogError(400, 'invalid_request');
        throw error;
      }
    },

    deleteAssignment: async (issuer, id) => {
      const result = await database.query(
        'DELETE FROM openscp_admin.assignments WHERE issuer = $1 AND id = $2',
        [issuer, id],
      );
      return result.rowCount === 1;
    },

    effective: async (issuer, subjectId, { folderId, connectionId }) => {
      const result = await database.query<AccessState & { assignments: AssignmentRow[] }>(
        `
          ${accessScope}
          SELECT state.*, COALESCE((
            SELECT jsonb_agg(item ORDER BY item.id)
            FROM (
              SELECT ${assignmentFields}
              FROM grants a
              WHERE a.folder_id = $5::uuid OR EXISTS (
                SELECT 1 FROM openscp_admin.connections c WHERE c.id = $6::uuid AND ${connectionGrant}
              )
            ) item
          ), '[]'::jsonb) AS assignments
          FROM state
        `,
        [...(await subjectScope(issuer, subjectId)), folderId, connectionId],
      );
      const { assignments } = requireAccessState(result.rows[0]);
      const allowed = new Set(assignments.flatMap((assignment) => assignment.permissions));
      const sources = assignments.map(toAssignment).flatMap((assignment) =>
        assignment.permissions.map((permission) => ({
          permission,
          assignmentId: assignment.id,
          subjectType: assignment.subjectType,
          externalId: assignment.externalId,
          folderId: assignment.folderId,
          validFrom: assignment.validFrom,
          validUntil: assignment.validUntil,
        })),
      );
      return {
        permissions: permissionOrder.filter((permission) => allowed.has(permission)),
        sources,
      };
    },

    scopedCatalog: async (issuer, subjectId) => {
      const { folders, connections } = await visibleCatalog(issuer, subjectId, false);
      return { folders, connections };
    },

    userCatalog: (issuer, subjectId) => visibleCatalog(issuer, subjectId, true),

    checkAccess: async (issuer, subjectId, connectionId) => {
      const scope = await subjectScope(issuer, subjectId);
      const result = await database.query<AccessState & { allowed: boolean }>(
        `
          ${accessScope}
          SELECT state.*, EXISTS (
            SELECT 1 FROM openscp_admin.connections c WHERE c.id = $5
              AND ${connectionRead} AND (${usableCatalogConnection})
          ) AS allowed
          FROM state
        `,
        [...scope, connectionId],
      );
      const { revision, allowed } = requireAccessState(result.rows[0]);
      const membershipHash =
        scope[3] && scope[1] !== null
          ? createHash('sha256')
              .update(JSON.stringify([...scope[2]].sort()))
              .digest('hex')
          : undefined;
      return { revision, allowed, ...(membershipHash === undefined ? {} : { membershipHash }) };
    },

    resolveAccess: async (issuer, subjectId, connectionId) => {
      const result = await database.query<
        AccessState & {
          connection: ConnectionRow | null;
          credential: CredentialRow | null;
        }
      >(
        `
          ${accessScope}
          SELECT state.*, to_jsonb(profile) AS connection, to_jsonb(credential) AS credential
          FROM state
          LEFT JOIN (
            SELECT ${connectionFields} FROM openscp_admin.connections c
            WHERE c.id = $5 AND ${connectionRead} AND (${usableCatalogConnection})
          ) profile ON true
          LEFT JOIN (SELECT ${credentialRecordFields} FROM openscp_admin.credentials) credential
            ON credential.id = profile."credentialId"
        `,
        [...(await subjectScope(issuer, subjectId)), connectionId],
      );
      const { revision, connection, credential } = requireAccessState(result.rows[0]);
      return connection
        ? {
            revision,
            snapshot: {
              connection: connectionRecord(connection),
              credential: credential ? credentialRecord(credential) : null,
            },
          }
        : null;
    },
  };
};
