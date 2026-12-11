import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import {
  catalogAssignmentInputSchema,
  catalogAssignmentSchema,
  catalogAssignmentsSchema,
  catalogEffectiveRequestSchema,
  catalogEffectiveSchema,
} from '../shared/admin-access';
import { CatalogError } from '../shared/admin-catalog';
import type { AdminPrincipal } from './authorization';
import type { CatalogAccess } from './catalog-access';
import { hasBody, parseBody } from './catalog-routing';

const assignmentPath = '/api/v1/admin/assignments';
const targetsPath = '/api/v1/admin/access/targets';
const effectivePath = '/api/v1/admin/access/effective';
const assignmentId = z.uuid();

export const parseAccessRoute = (path: string) => {
  if (path === assignmentPath) return { action: 'assignments', methods: ['GET', 'POST'] } as const;
  if (path === targetsPath) return { action: 'targets', methods: ['GET'] } as const;
  if (path === effectivePath) return { action: 'effective', methods: ['POST'] } as const;
  const id = /^\/api\/v1\/admin\/assignments\/([^/]+)$/u.exec(path)?.[1];
  if (id) return { action: 'assignment', id, methods: ['PUT', 'DELETE'] } as const;
  return undefined;
};

type AccessRoute = NonNullable<ReturnType<typeof parseAccessRoute>>;

export const runAccessRoute = async (
  request: IncomingMessage,
  route: AccessRoute,
  service: CatalogAccess,
  principal: AdminPrincipal,
  catalogTargets: () => Promise<unknown>,
) => {
  const { issuer } = principal;
  if ((request.method === 'GET' || request.method === 'DELETE') && hasBody(request)) {
    throw new CatalogError(400, 'invalid_request');
  }
  switch (route.action) {
    case 'targets':
      return { status: 200, body: await catalogTargets() };
    case 'effective': {
      const { subjectId, ...target } = await parseBody(request, catalogEffectiveRequestSchema);
      return {
        status: 200,
        body: catalogEffectiveSchema.parse(await service.effective(issuer, subjectId, target)),
      };
    }
    case 'assignments': {
      if (request.method === 'GET') {
        return {
          status: 200,
          body: catalogAssignmentsSchema.parse(await service.assignments(issuer)),
        };
      }
      const input = await parseBody(request, catalogAssignmentInputSchema);
      return {
        status: 201,
        body: catalogAssignmentSchema.parse(await service.saveAssignment(issuer, input)),
      };
    }
    case 'assignment': {
      const parsed = assignmentId.safeParse(route.id);
      if (!parsed.success) throw new CatalogError(400, 'invalid_request');
      if (request.method === 'DELETE') {
        if (!(await service.deleteAssignment(issuer, parsed.data)))
          throw new CatalogError(404, 'not_found');
        return { status: 204 };
      }
      const input = await parseBody(request, catalogAssignmentInputSchema);
      const updated = await service.saveAssignment(issuer, input, parsed.data);
      if (!updated) throw new CatalogError(404, 'not_found');
      return { status: 200, body: catalogAssignmentSchema.parse(updated) };
    }
  }
};
