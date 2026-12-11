import { randomUUID } from 'node:crypto';
import {
  CatalogError,
  catalogConnectionSchema,
  type CatalogConnection,
  type CatalogInteractiveCredentials,
  type CatalogManager,
  type CatalogTarget,
} from '../shared/admin-catalog';
import type { CatalogCheckGateway } from './catalog-check';
import {
  CatalogRepositoryError,
  type CatalogRepository,
  type ConnectionData,
  type ConnectionRecord,
} from './catalog-repository';
import type { CatalogVault } from './catalog-vault';

const connectionDetails = (record: ConnectionRecord): CatalogConnection => {
  const { id, name, folderId, target, credentialId, userCredentials, enabled, inheritPermissions } =
    record;
  if (
    !target ||
    (credentialId === null) !== (userCredentials !== undefined) ||
    (userCredentials && target.protocol === 's3')
  )
    throw new CatalogError(409, 'connection_unconfigured');
  return {
    id,
    name,
    folderId,
    target,
    credentialId,
    enabled,
    inheritPermissions,
    ...(userCredentials && { userCredentials }),
  };
};

const conflict = () => new CatalogError(409, 'conflict');
const notFound = () => new CatalogError(404, 'not_found');

const repositoryOperation = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof CatalogRepositoryError)) throw error;
    switch (error.code) {
      case 'folder_not_found':
      case 'credential_not_found':
        throw notFound();
      case 'folder_in_use':
        throw new CatalogError(409, 'folder_not_empty');
      case 'credential_in_use':
        throw new CatalogError(409, 'credential_in_use');
      case 'connection_in_use':
      case 'name_conflict':
        throw conflict();
      case 'invalid_catalog_data':
        throw new CatalogError(400, 'invalid_request');
    }
  }
};

interface CatalogManagerOptions {
  repository: CatalogRepository;
  vault?: CatalogVault;
  gateway?: CatalogCheckGateway;
}

export const createCatalogManager = ({
  repository,
  vault,
  gateway,
}: CatalogManagerOptions): CatalogManager => {
  const requireConnection = async (id: string) => {
    const record = await repository.getConnection(id);
    if (!record) throw notFound();
    return record;
  };

  const requireCredential = async (id: string) => {
    const record = await repository.getCredential(id);
    if (!record) throw notFound();
    return record;
  };

  const requireVault = () => {
    if (!vault) throw new CatalogError(503, 'secret_unavailable');
    return vault;
  };

  const ensureCompatible = (
    target: NonNullable<ConnectionData['target']>,
    credential: Awaited<ReturnType<typeof requireCredential>>,
  ) => {
    const requiredKind = target.protocol === 's3' ? 's3' : 'password';
    if (credential.kind !== requiredKind) throw new CatalogError(409, 'incompatible_credentials');
  };

  const requireConfiguredCredentials = async (
    target: CatalogTarget,
    credentialId: string | null,
    userCredentials: CatalogInteractiveCredentials | undefined,
  ) => {
    if (userCredentials) {
      if (credentialId !== null || target.protocol === 's3')
        throw new CatalogError(400, 'invalid_request');
      return;
    }
    if (!credentialId) throw new CatalogError(400, 'invalid_request');
    ensureCompatible(target, await requireCredential(credentialId));
  };

  return {
    createFolder: ({ name }) => repositoryOperation(() => repository.createFolder(name)),
    updateFolder: (id, { name }) =>
      repositoryOperation(async () => {
        const updated = await repository.updateFolder(id, name);
        if (!updated) throw notFound();
        return updated;
      }),
    deleteFolder: (id) =>
      repositoryOperation(async () => {
        if (!(await repository.deleteFolder(id))) throw notFound();
      }),

    createConnection: (input) =>
      repositoryOperation(async () => {
        await requireConfiguredCredentials(input.target, input.credentialId, input.userCredentials);
        return connectionDetails(
          await repository.createConnection({ ...input, protocol: input.target.protocol }),
        );
      }),

    getConnection: async (id) => connectionDetails(await requireConnection(id)),

    updateConnection: (id, patch) =>
      repositoryOperation(async () => {
        const current = await requireConnection(id);
        const target = patch.target ?? current.target;
        const credentialId =
          patch.credentialId === undefined ? current.credentialId : patch.credentialId;
        const userCredentials =
          patch.userCredentials !== undefined
            ? (patch.userCredentials ?? undefined)
            : typeof patch.credentialId === 'string'
              ? undefined
              : current.userCredentials;
        if (!target) throw new CatalogError(409, 'connection_unconfigured');
        const previousFingerprint =
          current.target && 'fingerprint' in current.target
            ? current.target.fingerprint
            : undefined;
        if (
          current.target &&
          'fingerprint' in target &&
          previousFingerprint !== target.fingerprint &&
          patch.confirmFingerprintChange !== true
        ) {
          throw new CatalogError(409, 'fingerprint_confirmation_required');
        }
        await requireConfiguredCredentials(target, credentialId, userCredentials);
        const updated = await repository.updateConnection(id, current.revision, {
          name: patch.name ?? current.name,
          folderId: patch.folderId === undefined ? current.folderId : patch.folderId,
          enabled: patch.enabled ?? current.enabled,
          inheritPermissions: patch.inheritPermissions ?? current.inheritPermissions,
          target,
          protocol: target.protocol,
          credentialId,
          ...(userCredentials && { userCredentials }),
        });
        if (!updated) throw conflict();
        return connectionDetails(updated);
      }),

    deleteConnection: (id) =>
      repositoryOperation(async () => {
        if (!(await repository.deleteConnection(id))) throw notFound();
      }),

    copyConnection: (id, input) =>
      repositoryOperation(async () => {
        const { target } = connectionDetails(await requireConnection(id));
        await requireConfiguredCredentials(target, input.credentialId, input.userCredentials);
        return connectionDetails(
          await repository.createConnection({
            ...input,
            target,
            protocol: target.protocol,
            enabled: false,
          }),
        );
      }),

    listCredentials: () => repository.listCredentials(),

    createCredential: ({ name, secret }) =>
      repositoryOperation(async () => {
        const context = { id: randomUUID(), kind: secret.kind, version: 1 };
        return repository.createCredential({
          ...context,
          name,
          envelope: requireVault().seal(context, secret),
        });
      }),

    updateCredential: (id, { name, secret }) =>
      repositoryOperation(async () => {
        const current = await requireCredential(id);
        let replacement;
        if (secret) {
          if (secret.kind !== current.kind) throw new CatalogError(409, 'incompatible_credentials');
          const context = { id: current.id, kind: current.kind, version: current.version + 1 };
          replacement = requireVault().seal(context, secret);
        }
        const updated = await repository.updateCredential(id, current.revision, {
          name: name ?? current.name,
          ...(replacement ? { replacement } : {}),
        });
        if (!updated) throw conflict();
        return updated;
      }),

    deleteCredential: (id) =>
      repositoryOperation(async () => {
        if (!(await repository.deleteCredential(id))) throw notFound();
      }),

    checkConnection: async (id, userAuthorization) => {
      const snapshot = await repository.getConnectionForCheck(id);
      if (!snapshot) throw notFound();
      const connection = catalogConnectionSchema.parse(connectionDetails(snapshot.connection));
      if (connection.userCredentials) throw new CatalogError(409, 'user_credentials_required');
      if (!connection.enabled) throw new CatalogError(409, 'connection_disabled');
      if (!gateway) throw new CatalogError(503, 'service_unavailable');
      const credential = snapshot.credential;
      if (!credential) throw new CatalogError(409, 'connection_unconfigured');
      ensureCompatible(connection.target, credential);
      const configuredVault = requireVault();
      let secret;
      try {
        secret = configuredVault.open(credential, credential.envelope);
      } catch {
        throw new CatalogError(503, 'secret_unavailable');
      }
      try {
        return await gateway({ connection, credential: secret }, userAuthorization);
      } catch {
        throw new CatalogError(503, 'service_unavailable');
      }
    },
  };
};
