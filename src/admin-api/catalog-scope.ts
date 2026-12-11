import type { CatalogPermission, CatalogTargetRef } from '../shared/admin-access';
import {
  CatalogError,
  type CatalogInteractiveCredentials,
  type CatalogManager,
  type CatalogTarget,
} from '../shared/admin-catalog';
import type { AdminPrincipal } from './authorization';
import type { CatalogAccess } from './catalog-access';

const folder = (id: string): CatalogTargetRef => ({ folderId: id, connectionId: null });
const connection = (id: string): CatalogTargetRef => ({ folderId: null, connectionId: id });

export const scopeCatalogManager = (
  manager: CatalogManager,
  access: CatalogAccess,
  { issuer, subject, roles }: AdminPrincipal,
): CatalogManager => {
  const requirePermission = async (target: CatalogTargetRef, requested: CatalogPermission) => {
    const { permissions } = await access.effective(issuer, subject, target);
    if (!permissions.includes('read') || !permissions.includes(requested)) {
      throw new CatalogError(403, 'forbidden');
    }
  };
  const requireFolderEdit = async (id: string | null | undefined) => {
    if (id) await requirePermission(folder(id), 'edit');
  };

  return {
    ...manager,
    updateFolder: async (id, input) => {
      await requirePermission(folder(id), 'edit');
      return manager.updateFolder(id, input);
    },
    deleteFolder: async (id) => {
      await requirePermission(folder(id), 'delete');
      return manager.deleteFolder(id);
    },
    createConnection: async (input) => {
      await requireFolderEdit(input.folderId);
      return manager.createConnection(input);
    },
    getConnection: async (id) => {
      await requirePermission(connection(id), 'read');
      return manager.getConnection(id);
    },
    updateConnection: async (id, patch) => {
      await requirePermission(connection(id), 'edit');
      if (
        patch.target !== undefined ||
        patch.credentialId !== undefined ||
        patch.userCredentials !== undefined ||
        patch.folderId !== undefined
      ) {
        let current;
        try {
          current = await manager.getConnection(id);
        } catch (error) {
          if (!(error instanceof CatalogError) || error.code !== 'connection_unconfigured')
            throw error;
        }
        if (patch.folderId !== undefined && patch.folderId !== current?.folderId) {
          await requireFolderEdit(patch.folderId);
        }
        if (
          !roles.includes('catalog-checker') &&
          ((patch.target !== undefined && !sameConnectionTrust(patch.target, current?.target)) ||
            (patch.credentialId !== undefined && patch.credentialId !== current?.credentialId) ||
            (patch.userCredentials !== undefined &&
              !samePrompt(patch.userCredentials ?? undefined, current?.userCredentials)))
        ) {
          throw new CatalogError(403, 'forbidden');
        }
      }
      return manager.updateConnection(id, patch);
    },
    deleteConnection: async (id) => {
      await requirePermission(connection(id), 'delete');
      return manager.deleteConnection(id);
    },
    copyConnection: async (id, input) => {
      await requirePermission(connection(id), 'read');
      await requireFolderEdit(input.folderId);
      return manager.copyConnection(id, input);
    },
    checkConnection: async (id, authorization) => {
      await requirePermission(connection(id), 'read');
      return manager.checkConnection(id, authorization);
    },
  };
};

const samePrompt = (
  left: CatalogInteractiveCredentials | undefined,
  right: CatalogInteractiveCredentials | undefined,
) =>
  left?.mode === right?.mode &&
  (left?.mode !== 'password' || (right?.mode === 'password' && left.username === right.username));

const trustDetails = (target: CatalogTarget) => {
  switch (target.protocol) {
    case 'sftp':
    case 'scp':
      return [target.protocol, target.host, target.port, target.fingerprint];
    case 'webdav':
      return [target.protocol, new URL(target.url).href];
    case 's3':
      return [
        target.protocol,
        target.region,
        target.bucket,
        target.endpoint ? new URL(target.endpoint).origin : null,
        target.forcePathStyle ?? false,
      ];
  }
};

const sameConnectionTrust = (proposed: CatalogTarget, current: CatalogTarget | undefined) =>
  current !== undefined &&
  JSON.stringify(trustDetails(proposed)) === JSON.stringify(trustDetails(current));
