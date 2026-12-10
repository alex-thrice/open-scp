import { open } from 'node:fs/promises';
import { readTransferSettings } from '@shared/models/transfer-settings';
import {
  readSshTerminalClient,
  type SshTerminalClient,
} from '@shared/models/ssh-terminal-settings';
import { tmpdir } from 'node:os';
import { fileDragRequestSchema, type FileDragRequest } from '@shared/ipc/file-drag';
import { ExternalDragService } from '../external/external-drag-service';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  isSshProfile,
  type ConnectionProfile,
  type FtpConnectionProfile,
  type MailruConnectionProfile,
  type WebDavConnectionProfile,
  type S3ConnectionProfile,
  type SshConnectionProfile,
  type YandexConnectionProfile,
  type GoogleConnectionProfile,
} from '@shared/models/connection-profile';
import type {
  WorkspaceRequest,
  WorkspaceResult,
  WorkspaceSnapshot,
  RemoteDirectoryListing,
} from '@shared/ipc/workspace';
import {
  createLocalProviderPath,
  createRemoteProviderPath,
  createS3ProviderPath,
} from '@shared/models/provider-path';
import { formatS3Path, parseS3Path, s3Prefix, s3Name } from '@shared/models/s3-path';
import { s3CredentialsSchema } from '@shared/models/s3-profile';
import { applicationErrorCodes, getSafeApplicationError } from '@shared/errors/application-error';
import { ApplicationError } from '../ipc/application-error';
import { CredentialService } from '../security/credential-service';
import { ProfileStore } from '../persistence/profile-store';
import type { SshCredentials } from '../providers/ssh/ssh-connection';
import { SftpConnection } from '../providers/sftp/sftp-connection';
import { SftpProvider } from '../providers/sftp/sftp-provider';
import { ScpConnection } from '../providers/scp/scp-connection';
import { ScpProvider } from '../providers/scp/scp-provider';
import { FtpConnection, type FtpCredentials } from '../providers/ftp/ftp-connection';
import { FtpProvider } from '../providers/ftp/ftp-provider';
import { MailruConnection } from '../providers/mailru/mailru-connection';
import { MailruProvider } from '../providers/mailru/mailru-provider';
import { WebDavProvider } from '../providers/webdav/webdav-provider';
import { WebDavConnection } from '../providers/webdav/webdav-connection';
import { WebDavLogins, type BrowserLogin } from './webdav-logins';
import { webDavProfileFromDraft } from '@shared/models/webdav-profile';
import { ICloudConnection } from '../providers/icloud/icloud-connection';
import { ICloudProvider } from '../providers/icloud/icloud-provider';
import { createRcloneLauncher, type RcloneLauncher } from '../providers/icloud/rclone-process';
import { discoverICloudAvailability } from '../providers/icloud/icloud-availability';
import { ICloudConfiguration } from '../providers/icloud/icloud-configuration';
import { GoogleProvider } from '../providers/google/google-provider';
import { GoogleConnection } from '../providers/google/google-connection';
import { discoverGoogleAvailability } from '../providers/google/google-availability';
import { YandexProvider } from '../providers/yandex/yandex-provider';
import { YandexConnection } from '../providers/yandex/yandex-connection';
import {
  YandexAuthorization,
  type YandexConfiguration,
} from '../providers/yandex/yandex-authorization';
import { profileSecretReference } from '@shared/models/profile-credentials';
import { LocalProvider } from '../providers/local/local-provider';
import { ProviderError, providerErrorCodes } from '@shared/providers/provider-error';
import type { LocalDrive } from '@shared/ipc/contracts';
import { TransferEngine, type TransferRequest } from '../transfers/transfer-engine';
import { QueueJournal, type TransferIntent } from '../transfers/queue-journal';
import type { TransferSnapshot } from '@shared/models/transfer-snapshot';
import { S3Provider } from '../providers/s3/s3-provider';
import { SqliteMultipartJournal } from '../providers/s3/multipart-journal';
import { exportProfiles, importProfiles } from '../persistence/profile-library';
import { importKnownHosts } from '../security/known-hosts';
import { Diagnostics } from '../security/diagnostics';
import { appearanceSchema, defaultAppearance, workspaceLayoutSchema } from '@shared/ipc/workspace';
import { ExternalEditService } from '../external/external-edit-service';
import {
  defaultKeyboardShortcuts,
  keyboardShortcutsSchema,
  type KeyboardShortcuts,
} from '@shared/models/keyboard-shortcuts';
import {
  defaultUpdateSettings,
  effectiveUpdateSettings,
  updateSettingsSchema,
  type UpdateSettings,
  type UpdateState,
} from '@shared/models/application-update';

export interface WorkspaceExternalActions {
  readonly rcloneAvailable?: boolean;
  readonly icloudRemotes?: readonly string[];
  readonly googleRemotes?: readonly string[];
  readonly pickRclone?: () => Promise<string | null>;
  readonly icloudLaunch?: RcloneLauncher;
  readonly googleLaunch?: RcloneLauncher;
  readonly yandex?: YandexConfiguration;
  readonly mailruEndpoint?: string;
  readonly webdavLogin?: BrowserLogin;
  readonly webdavFixtureEndpoint?: string;
  readonly dragDirectory?: string;
  readonly checkForUpdates?: () => Promise<void>;
  readonly downloadUpdate?: () => Promise<void>;
  readonly installUpdate?: () => Promise<void>;
  readonly openEditor?: (path: string, configuredPath: string | null) => Promise<void>;
  readonly openLocalFile?: (path: string) => Promise<void>;
  readonly openSshTerminal?: (
    profile: SshConnectionProfile,
    puttyPath: string | null,
    options: { readonly directory: string; readonly windowsClient: SshTerminalClient },
  ) => Promise<void>;
  readonly pickEditor?: () => Promise<string | null>;
  readonly setUpdateSettings?: (settings: UpdateSettings) => Promise<void>;
  readonly updateState?: () => UpdateState;
}

type RemoteProvider =
  | GoogleProvider
  | FtpProvider
  | ICloudProvider
  | MailruProvider
  | WebDavProvider
  | S3Provider
  | ScpProvider
  | SftpProvider
  | YandexProvider;

const isSshProvider = (provider: RemoteProvider): provider is ScpProvider | SftpProvider =>
  provider instanceof ScpProvider || provider instanceof SftpProvider;

const readAppearance = (value: string | undefined) => {
  try {
    const parsed = appearanceSchema.safeParse(JSON.parse(value ?? 'null'));
    return parsed.success ? parsed.data : defaultAppearance;
  } catch {
    return defaultAppearance;
  }
};

const readKeyboardShortcuts = (value: string | undefined): KeyboardShortcuts => {
  try {
    const parsed = keyboardShortcutsSchema.safeParse(JSON.parse(value ?? 'null'));
    return parsed.success ? parsed.data : defaultKeyboardShortcuts;
  } catch {
    return defaultKeyboardShortcuts;
  }
};

const readUpdateSettings = (value: string | undefined): UpdateSettings => {
  try {
    const parsed = updateSettingsSchema.safeParse(JSON.parse(value ?? 'null'));
    return parsed.success ? parsed.data : defaultUpdateSettings;
  } catch {
    return defaultUpdateSettings;
  }
};

const readPathRecord = (value: string | undefined): Record<string, string> => {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          entry[0].length > 0 &&
          entry[0].length <= 32768 &&
          typeof entry[1] === 'string' &&
          entry[1].length > 0 &&
          entry[1].length <= 32768 &&
          !entry[1].includes('\0'),
      ),
    );
  } catch {
    return {};
  }
};

const readWorkspaceLayout = (value: string | undefined) => {
  try {
    const parsed = workspaceLayoutSchema.safeParse(JSON.parse(value ?? 'null'));
    if (!parsed.success) return undefined;
    const workspaceIds = [...new Set(parsed.data.workspaceIds)];
    if (
      workspaceIds.length !== parsed.data.workspaceIds.length ||
      !workspaceIds.includes(parsed.data.activeWorkspaceId)
    )
      return undefined;
    return { ...parsed.data, workspaceIds };
  } catch {
    return undefined;
  }
};

const readRecentPaths = (value: string | undefined): string[] => {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (path): path is string =>
          typeof path === 'string' &&
          path.length > 0 &&
          path.length <= 32768 &&
          !path.includes('\0'),
      )
      .slice(0, 20);
  } catch {
    return [];
  }
};

export class WorkspaceService {
  private rcloneAvailable: boolean;
  private icloudRemotes: readonly string[];
  private googleRemotes: readonly string[];
  private rcloneAvailabilityVersion = 0;
  private readonly icloudConfiguration: ICloudConfiguration;
  private readonly yandex: YandexAuthorization;
  public readonly transfers: TransferEngine;
  public readonly externalDrags: ExternalDragService;
  private readonly externalEdits: ExternalEditService;
  private readonly sessions = new Map<string, RemoteProvider>();
  private readonly mutating = new Set<string>();
  private readonly currentPaths = new Map<string, string>();
  private readonly currentPathProfiles = new Map<string, string>();
  private readonly pathFallbacks = new Map<string, boolean>();
  private readonly pendingPasswords = new Map<string, string>();
  private readonly profileTests = new Map<string, RemoteProvider>();
  private readonly profileEdits = new Map<
    string,
    { readonly profileId: string; readonly rollback: () => void }
  >();
  private readonly pendingTestHosts = new Map<
    string,
    { readonly profile: SshConnectionProfile; readonly fingerprint: string }
  >();
  private readonly diagnostics = new Diagnostics();
  private readonly webdavLogins = new WebDavLogins();
  public constructor(
    private readonly store: ProfileStore,
    private readonly credentials: CredentialService,
    private readonly listDrives: () => Promise<readonly LocalDrive[]>,
    private readonly pickPrivateKey: () => Promise<string | null>,
    private readonly saveExport?: (
      kind: 'profiles' | 'diagnostics',
      content: string,
    ) => Promise<void>,
    private readonly changeLanguage?: (language: 'en' | 'ru') => void,
    private readonly externalActions: WorkspaceExternalActions = {},
  ) {
    this.rcloneAvailable = externalActions.rcloneAvailable ?? false;
    this.icloudRemotes = externalActions.icloudRemotes ?? [];
    this.googleRemotes = externalActions.googleRemotes ?? [];
    this.icloudConfiguration = new ICloudConfiguration((profile) => {
      const path = this.store.getSetting('rclone-path');
      return this.externalActions.icloudLaunch ?? createRcloneLauncher(profile, () => path);
    });
    this.yandex = new YandexAuthorization(
      store,
      credentials,
      externalActions.yandex ?? {
        clientId: '',
        openBrowser: async () => {
          throw new ApplicationError(applicationErrorCodes.oauthConfiguration);
        },
      },
    );
    this.externalDrags = new ExternalDragService(
      externalActions.dragDirectory ?? join(tmpdir(), 'openscp-drag-files'),
    );
    const journal = new QueueJournal(store);
    this.transfers = new TransferEngine({
      load: () => [],
      save: (records) => journal.save(records),
      resolve: (intent, snapshot) => this.restoreTransfer(intent, snapshot),
    });
    this.externalEdits = new ExternalEditService(
      store,
      this.transfers,
      async (path, configuredPath) => {
        if (!this.externalActions.openEditor)
          throw new ApplicationError(applicationErrorCodes.externalApplicationUnavailable);
        await this.externalActions.openEditor(path, configuredPath);
      },
      async (workspaceId, path) => {
        const provider = this.session(workspaceId);
        if (
          provider.connectionState !== 'connected' ||
          !provider.capabilities.read ||
          !provider.capabilities.write
        )
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        return {
          provider,
          path: this.remotePath(provider, path),
          profileId: this.profile(provider).id,
        };
      },
      async (path) => {
        const provider = new LocalProvider({ rootPath: dirname(path) });
        await provider.connect();
        return provider;
      },
    );
  }
  private async restoreTransfer(
    intent: TransferIntent,
    snapshot: TransferSnapshot,
  ): Promise<TransferRequest> {
    const endpoint = async (
      path: TransferIntent['sourcePath'],
      profileId: string | undefined,
      workspaceId: string,
    ) => {
      if (path.provider === 'local') return this.localProvider(path.path);
      const profile = this.store.list().find((item) => item.id === profileId);
      if (!profile || profile.kind !== path.provider)
        throw new ApplicationError(applicationErrorCodes.providerNotFound);
      const current = this.sessions.get(workspaceId);
      if (current && this.profile(current).id !== profileId)
        throw new ApplicationError(applicationErrorCodes.providerConflict);
      const provider = current ?? this.remoteProvider(profile, workspaceId);
      this.sessions.set(workspaceId, provider);
      return provider;
    };
    return {
      ...intent,
      workspaceId: snapshot.workspaceId,
      direction: snapshot.direction,
      ...(snapshot.destinationWorkspaceId
        ? { destinationWorkspaceId: snapshot.destinationWorkspaceId }
        : {}),
      conflictPolicy: 'ask',
      source: await endpoint(intent.sourcePath, intent.sourceProfileId, snapshot.workspaceId),
      destination: await endpoint(
        intent.destinationPath,
        intent.destinationProfileId,
        snapshot.destinationWorkspaceId ?? snapshot.workspaceId,
      ),
    };
  }
  public snapshot(): WorkspaceSnapshot {
    const { profiles, hasUnsupportedProfiles } = this.store.readProfiles();
    const language = this.store.getSetting('language');
    const rememberPaths = this.shouldRememberPaths();
    const localHistory = rememberPaths
      ? readPathRecord(this.store.getSetting('local-paths-v1'))
      : {};
    const localPaneRoots = rememberPaths
      ? readPathRecord(this.store.getSetting('local-pane-roots-v1'))
      : {};
    const localPanePaths = rememberPaths
      ? readPathRecord(this.store.getSetting('local-pane-paths-v1'))
      : {};
    return {
      appearance: readAppearance(this.store.getSetting('appearance')),
      confirmTabClose: this.store.getSetting('confirm-tab-close') !== 'false',
      keyboardShortcuts: readKeyboardShortcuts(this.store.getSetting('keyboard-shortcuts-v1')),
      updateSettings: readUpdateSettings(this.store.getSetting('update-settings-v1')),
      transferSettings: readTransferSettings(this.store.getSetting('transfer-settings-v1')),
      ...(this.externalActions.updateState
        ? { updateState: this.externalActions.updateState() }
        : {}),
      editorPath: this.store.getSetting('editor-path') || null,
      puttyPath: this.store.getSetting('putty-path') || null,
      sshTerminalClient: readSshTerminalClient(
        this.store.getSetting('ssh-terminal-client'),
        this.store.getSetting('putty-path'),
      ),
      rclonePath: this.store.getSetting('rclone-path') || null,
      rememberPaths,
      workspaceLayout: readWorkspaceLayout(this.store.getSetting('workspace-layout-v1')),
      localPathHistory: localHistory,
      localPaths: Object.fromEntries(
        Object.entries(localPaneRoots).flatMap(([workspaceId, rootPath]) => {
          const rememberedPath = localPanePaths[workspaceId] ?? localHistory[rootPath];
          return rememberedPath ? [[workspaceId, rememberedPath]] : [];
        }),
      ),
      profileFolders: this.store.folders(profiles),
      profileGroups: Object.fromEntries(
        profiles.map((profile) => [profile.id, this.store.getSetting(`group:${profile.id}`) ?? '']),
      ),
      recentPaths: Object.fromEntries(
        profiles.map((profile) => [profile.id, this.recentPaths(profile.id)]),
      ),
      cleanups: profiles
        .filter((profile) => profile.kind === 's3')
        .map((profile) => ({
          profileId: profile.id,
          count: this.journal(profile.id).list().length,
        }))
        .filter(
          (item) =>
            item.count > 0 &&
            ![...this.sessions].some(
              ([workspaceId, provider]) =>
                this.profile(provider).id === item.profileId &&
                (this.hasActiveTransfers(workspaceId) || this.mutating.has(workspaceId)),
            ),
        ),
      profiles,
      hasUnsupportedProfiles,
      icloudRemotes: [...this.icloudRemotes],
      googleRemotes: [...this.googleRemotes],
      rcloneAvailable: this.rcloneAvailable,
      yandexOAuthConfigured: this.yandex.configured,
      yandexAuthorizations: this.yandex.snapshots(profiles),
      language: language === 'en' || language === 'ru' ? language : null,
      sessions: [...this.sessions].map(([workspaceId, provider]) => ({
        workspaceId,
        profileId: this.profile(provider).id,
        name: this.profile(provider).name,
        kind: provider.kind,
        state: provider.connectionState,
        ...(isSshProvider(provider) ||
        provider instanceof FtpProvider ||
        provider instanceof WebDavProvider ||
        provider instanceof ICloudProvider ||
        provider instanceof YandexProvider ||
        provider instanceof GoogleProvider
          ? {
              connectionStage: provider.connection.stage,
              connectionErrorKey: provider.connection.failureCode
                ? getSafeApplicationError(provider.connection.failureCode).messageKey
                : null,
              passwordRequired:
                !(provider instanceof ICloudProvider) &&
                !(provider instanceof GoogleProvider) &&
                provider.connection.profile.authentication.method === 'password' &&
                (provider.connection.failureCode === applicationErrorCodes.credentialRequired ||
                  provider.connection.failureCode === applicationErrorCodes.authenticationFailed ||
                  provider.connection.failureCode ===
                    applicationErrorCodes.mailruWebdavAccessDenied),
              authorizationRequired:
                (provider instanceof YandexProvider &&
                  provider.connection.failureCode === applicationErrorCodes.oauthRequired) ||
                (provider.kind === 'webdav' &&
                  provider.connection.profile.authentication.method === 'browser' &&
                  (provider.connection.failureCode === applicationErrorCodes.authenticationFailed ||
                    provider.connection.failureCode === applicationErrorCodes.credentialRequired)),
              pathFallback: this.pathFallbacks.get(workspaceId) ?? false,
              ...(provider instanceof FtpProvider ? { insecure: true } : {}),
            }
          : {}),
        hostKey: isSshProvider(provider) ? (provider.connection.hostKey ?? null) : null,
        ...(this.currentPaths.get(workspaceId)
          ? { currentPath: this.currentPaths.get(workspaceId) ?? '' }
          : {}),
        capabilities: {
          read: provider.capabilities.read,
          write: provider.capabilities.write,
          rename: provider.capabilities.rename,
          delete: provider.capabilities.delete,
          createDirectory: provider.capabilities.createDirectory,
          serverSideCopy: provider.capabilities.serverSideCopy,
        },
      })),
      transfers: [...this.transfers.snapshots()],
      externalEdits: [...this.externalEdits.snapshots()],
      externalDrags: this.externalDrags.snapshots(),
    };
  }
  private recentPaths(profileId: string): string[] {
    return this.shouldRememberPaths()
      ? readRecentPaths(this.store.getSetting(`recent:${profileId}`))
      : [];
  }
  private shouldRememberPaths(): boolean {
    return this.store.getSetting('remember-paths') !== 'false';
  }
  public dispose(): void {
    this.webdavLogins.dispose();
    this.icloudConfiguration.dispose();
    this.yandex.dispose();
    for (const edit of this.profileEdits.values()) edit.rollback();
    this.profileEdits.clear();
    for (const provider of this.profileTests.values()) void provider.disconnect();
    this.profileTests.clear();
    this.pendingTestHosts.clear();
    this.pendingPasswords.clear();
    this.externalEdits.dispose();
    this.externalDrags.dispose();
    this.transfers.dispose();
    for (const provider of this.sessions.values()) void provider.disconnect();
    this.sessions.clear();
  }
  private session(workspaceId: string): RemoteProvider {
    const provider = this.sessions.get(workspaceId);
    if (!provider) throw new ApplicationError(applicationErrorCodes.providerNotConnected);
    return provider;
  }
  private profile(provider: RemoteProvider): ConnectionProfile {
    return provider instanceof S3Provider ? provider.profile : provider.connection.profile;
  }
  private journal(profileId: string) {
    return new SqliteMultipartJournal(this.store.database, profileId);
  }
  private s3Provider(profile: S3ConnectionProfile): S3Provider {
    return new S3Provider(
      profile,
      async () => {
        if (!profile.secret) throw new ApplicationError(applicationErrorCodes.credentialRequired);
        try {
          const value = s3CredentialsSchema.parse(
            JSON.parse(this.credentials.read(profile.secret.id)),
          );
          return {
            secretAccessKey: value.secretAccessKey,
            ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}),
          };
        } catch {
          throw new ApplicationError(applicationErrorCodes.credentialRequired);
        }
      },
      this.journal(profile.id),
    );
  }
  private ftpProvider(profile: FtpConnectionProfile, workspaceId?: string): FtpProvider {
    return new FtpProvider(
      new FtpConnection(profile, () => this.ftpCredentialsFor(profile, workspaceId)),
    );
  }
  private remoteProvider(profile: ConnectionProfile, workspaceId?: string): RemoteProvider {
    if (profile.kind === 'icloud')
      return new ICloudProvider(
        new ICloudConnection(
          profile,
          this.externalActions.icloudLaunch ??
            createRcloneLauncher(profile, () => this.store.getSetting('rclone-path')),
        ),
      );
    if (profile.kind === 'google')
      return new GoogleProvider(
        new GoogleConnection(
          profile,
          this.externalActions.googleLaunch ??
            createRcloneLauncher(profile, () => this.store.getSetting('rclone-path')),
        ),
      );
    if (profile.kind === 'yandex')
      return new YandexProvider(
        new YandexConnection(profile, this.yandex.vault, this.externalActions.yandex?.apiEndpoint),
      );
    if (profile.kind === 's3') return this.s3Provider(profile);
    if (profile.kind === 'ftp') return this.ftpProvider(profile, workspaceId);
    if (profile.kind === 'webdav')
      return new WebDavProvider(
        new WebDavConnection(
          profile,
          () => this.ftpCredentialsFor(profile, workspaceId),
          this.externalActions.webdavFixtureEndpoint,
        ),
      );
    if (profile.kind === 'mailru')
      return new MailruProvider(
        new MailruConnection(
          profile,
          () => this.ftpCredentialsFor(profile, workspaceId),
          this.externalActions.mailruEndpoint,
        ),
      );
    if (profile.kind === 'scp')
      return new ScpProvider(
        new ScpConnection(profile, () => this.credentialsFor(profile, workspaceId), this.store),
      );
    return new SftpProvider(
      new SftpConnection(profile, () => this.credentialsFor(profile, workspaceId), this.store),
      () => readTransferSettings(this.store.getSetting('transfer-settings-v1')),
    );
  }
  private remotePath(provider: RemoteProvider, path: string) {
    if (provider.kind !== 's3') return createRemoteProviderPath(provider.kind, path);
    try {
      return parseS3Path(path);
    } catch {
      throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
    }
  }
  private async testProfile(
    profileId: string,
    trustFingerprint?: string,
  ): Promise<WorkspaceResult['connectionTest']> {
    if (this.profileTests.has(profileId))
      throw new ApplicationError(applicationErrorCodes.providerConflict);
    const profile = this.store.list().find((item) => item.id === profileId);
    if (!profile) throw new ApplicationError(applicationErrorCodes.providerNotFound);
    const pending = this.pendingTestHosts.get(profileId);
    this.pendingTestHosts.delete(profileId);
    if (trustFingerprint) {
      if (
        !isSshProfile(profile) ||
        !pending ||
        pending.fingerprint !== trustFingerprint ||
        JSON.stringify(pending.profile) !== JSON.stringify(profile)
      )
        throw new ApplicationError(applicationErrorCodes.hostKeyChanged);
      const trusted = this.store.getHostKey(profile.host, profile.port);
      if (trusted !== undefined && trusted !== trustFingerprint)
        throw new ApplicationError(applicationErrorCodes.hostKeyChanged);
      this.store.trustHost(profile.host, profile.port, trustFingerprint);
    }
    const provider = this.remoteProvider(profile);
    this.profileTests.set(profileId, provider);
    try {
      await provider.connect();
      const initialPath =
        profile.kind === 's3'
          ? createS3ProviderPath(
              profile.bucket ?? '',
              profile.initialPrefix ? s3Prefix(profile.initialPrefix) : '',
            )
          : this.remotePath(provider, profile.initialDirectory ?? '/');
      if (initialPath.provider !== 's3') {
        const initial = await provider.stat(initialPath);
        if (initial.kind !== 'directory')
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
      }
      await provider.list(initialPath);
      return { status: 'success' };
    } catch (error) {
      const hostKey = isSshProvider(provider) ? provider.connection.hostKey : undefined;
      if (
        isSshProfile(profile) &&
        error instanceof ApplicationError &&
        error.code === applicationErrorCodes.hostKeyUnknown &&
        hostKey &&
        !hostKey.changed
      ) {
        this.pendingTestHosts.set(profileId, { profile, fingerprint: hostKey.fingerprint });
        return {
          status: 'host-key-required',
          host: profile.host,
          port: profile.port,
          fingerprint: hostKey.fingerprint,
        };
      }
      throw error;
    } finally {
      await provider.disconnect();
      this.profileTests.delete(profileId);
    }
  }
  private async ftpCredentialsFor(
    profile: FtpConnectionProfile | MailruConnectionProfile | WebDavConnectionProfile,
    workspaceId?: string,
  ): Promise<FtpCredentials> {
    const pendingPassword = workspaceId ? this.pendingPasswords.get(workspaceId) : undefined;
    return { password: pendingPassword ?? this.credentials.read(profile.authentication.secret.id) };
  }
  private async credentialsFor(
    profile: SshConnectionProfile,
    workspaceId?: string,
  ): Promise<SshCredentials> {
    const authentication = profile.authentication;
    if (authentication.method === 'password') {
      const pendingPassword = workspaceId ? this.pendingPasswords.get(workspaceId) : undefined;
      return {
        password: pendingPassword ?? this.credentials.read(authentication.secret.id),
      };
    }
    if (authentication.method === 'agent') {
      const agent =
        process.env.SSH_AUTH_SOCK ??
        (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
      if (!agent) throw new ApplicationError(applicationErrorCodes.credentialRequired);
      return { agent };
    }
    if (!isAbsolute(authentication.privateKeyPath))
      throw new ApplicationError(applicationErrorCodes.credentialRequired);
    try {
      const file = await open(authentication.privateKeyPath, 'r');
      let privateKey: Buffer;
      try {
        const stats = await file.stat();
        if (!stats.isFile() || stats.size > 1048576) throw new Error('Invalid key file.');
        const buffer = Buffer.alloc(1048577);
        let length = 0;
        while (length < buffer.length) {
          const result = await file.read(buffer, length, buffer.length - length, length);
          if (result.bytesRead === 0) break;
          length += result.bytesRead;
        }
        if (length > 1048576) throw new Error('Key too large.');
        privateKey = Buffer.from(buffer.subarray(0, length));
        buffer.fill(0);
      } finally {
        await file.close();
      }
      return {
        privateKey,
        ...(authentication.passphrase === undefined
          ? {}
          : { passphrase: this.credentials.read(authentication.passphrase.id) }),
      };
    } catch {
      throw new ApplicationError(applicationErrorCodes.credentialRequired);
    }
  }
  private async listing(
    workspaceId: string,
    requested: string | null,
  ): Promise<RemoteDirectoryListing> {
    const provider = this.session(workspaceId);
    if (provider instanceof S3Provider) {
      const profile = provider.profile;
      const path = this.remotePath(
        provider,
        requested ??
          formatS3Path(
            createS3ProviderPath(
              profile.bucket ?? '',
              profile.initialPrefix ? s3Prefix(profile.initialPrefix) : '',
            ),
          ),
      );
      if (path.provider !== 's3')
        throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
      const entries = await provider.list(path);
      const root = formatS3Path(createS3ProviderPath('', ''));
      const breadcrumbs = profile.bucket ? [] : [{ label: 'S3', path: root }];
      if (path.bucket)
        breadcrumbs.push({
          label: path.bucket,
          path: formatS3Path(createS3ProviderPath(path.bucket, '')),
        });
      let prefix = '';
      const segments = path.key.endsWith('/')
        ? path.key.slice(0, -1).split('/')
        : path.key.split('/');
      if (path.key)
        for (const segment of segments) {
          prefix += `${segment}/`;
          breadcrumbs.push({
            label: segment || '/',
            path: formatS3Path(createS3ProviderPath(path.bucket, prefix)),
          });
        }
      return {
        breadcrumbs,
        currentPath: formatS3Path(path),
        parentPath: breadcrumbs.length > 1 ? (breadcrumbs.at(-2)?.path ?? null) : null,
        entries: entries.map((entry) => ({
          name: entry.name,
          path: entry.path.provider === 's3' ? formatS3Path(entry.path) : '',
          kind: entry.kind,
          ...(entry.s3Kind ? { s3Kind: entry.s3Kind } : {}),
          size: entry.size,
          modifiedAt: entry.modifiedAt ?? null,
          permissions: null,
        })),
      };
    }
    const profile = provider.connection.profile;
    const preferredPath = posix.resolve(
      '/',
      requested ??
        (this.currentPathProfiles.get(workspaceId) === profile.id
          ? this.currentPaths.get(workspaceId)
          : undefined) ??
        this.recentPaths(profile.id)[0] ??
        profile.initialDirectory ??
        '/',
    );
    const candidates = [preferredPath];
    if (requested === null) {
      let parent = preferredPath;
      while (parent !== '/') {
        parent = posix.dirname(parent);
        candidates.push(parent);
      }
      candidates.push(posix.resolve('/', profile.initialDirectory ?? '/'), '/');
    }
    let currentPath = preferredPath;
    let entries: Awaited<ReturnType<SftpProvider['list']>> | undefined;
    let listingError: unknown;
    provider.connection.setDirectoryLoading(true);
    try {
      for (const candidate of [...new Set(candidates)]) {
        try {
          entries = await provider.list(this.remotePath(provider, candidate));
          currentPath = candidate;
          break;
        } catch (error) {
          listingError = error;
          if (
            requested !== null ||
            !(error instanceof ProviderError) ||
            (error.code !== providerErrorCodes.notFound &&
              error.code !== providerErrorCodes.accessDenied)
          )
            throw error;
        }
      }
    } finally {
      provider.connection.setDirectoryLoading(false);
    }
    if (!entries) throw listingError;
    this.pathFallbacks.set(workspaceId, requested === null && currentPath !== preferredPath);
    const breadcrumbs = [{ label: '/', path: '/' }];
    let prefix = '/';
    for (const segment of currentPath.split('/').filter(Boolean)) {
      prefix = posix.join(prefix, segment);
      breadcrumbs.push({ label: segment, path: prefix });
    }
    return {
      currentPath,
      breadcrumbs,
      parentPath: currentPath === '/' ? null : posix.dirname(currentPath),
      entries: entries.map((entry) => ({
        name: entry.name,
        path: entry.path.provider !== 's3' ? entry.path.path : '',
        kind: entry.kind,
        size: entry.size,
        modifiedAt: entry.modifiedAt ?? null,
        permissions: entry.permissions ?? null,
      })),
    };
  }
  private async localDrive(path: string): Promise<LocalDrive> {
    if (!isAbsolute(path)) throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
    const target = resolve(path);
    const drive = (await this.listDrives()).find((item) => {
      const remainder = relative(item.path, target);
      return remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
    });
    if (!drive) throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
    return drive;
  }
  private async localProvider(path: string): Promise<LocalProvider> {
    const drive = await this.localDrive(path);
    const provider = new LocalProvider({ rootPath: drive.path });
    await provider.connect();
    return provider;
  }
  public async filesForDrag(request: FileDragRequest): Promise<string[]> {
    const parsed = fileDragRequestSchema.parse(request);
    if (parsed.source === 'prepared') return this.externalDrags.files(parsed.id);
    const paths = [...new Set(parsed.paths)];
    for (const path of paths) {
      const provider = await this.localProvider(path);
      const entry = await provider.stat(createLocalProviderPath(path));
      if (entry.kind !== 'file')
        throw new ApplicationError(applicationErrorCodes.providerUnsupported);
    }
    return paths.map((path) => resolve(path));
  }

  private hasActiveTransfers(workspaceId: string): boolean {
    return this.transfers.hasActive(workspaceId) || this.externalDrags.hasActive(workspaceId);
  }

  private async refreshRcloneAvailability(): Promise<void> {
    this.rcloneAvailable = false;
    this.icloudRemotes = [];
    this.googleRemotes = [];
    const version = ++this.rcloneAvailabilityVersion;
    const [availability, googleAvailability] = await Promise.all([
      discoverICloudAvailability(
        this.externalActions.icloudLaunch,
        this.store.getSetting('rclone-path'),
      ),
      discoverGoogleAvailability(
        this.externalActions.googleLaunch,
        this.store.getSetting('rclone-path'),
      ),
    ]);
    if (version === this.rcloneAvailabilityVersion) {
      this.rcloneAvailable = availability.available || googleAvailability.available;
      this.icloudRemotes = availability.remotes;
      this.googleRemotes = googleAvailability.remotes;
    }
  }

  public async execute(request: WorkspaceRequest): Promise<WorkspaceResult> {
    const workspaceId = 'workspaceId' in request ? request.workspaceId : undefined;
    const changesFiles = [
      'mkdir',
      'create-file',
      'rename',
      'copy',
      'delete',
      'local-operation',
    ].includes(request.action);
    if (request.action === 'remote-transfer' && this.mutating.has(request.destinationWorkspaceId))
      throw new ApplicationError(applicationErrorCodes.providerConflict);
    if (
      (request.action === 'save-profile' ||
        request.action === 'save-icloud-profile' ||
        request.action === 'save-google-profile' ||
        request.action === 'save-yandex-profile' ||
        request.action === 'save-s3-profile' ||
        request.action === 'save-mailru-profile' ||
        request.action === 'save-webdav-profile' ||
        request.action === 'save-ftp-profile') &&
      request.profile.id &&
      (this.profileTests.has(request.profile.id) ||
        this.yandex.isAuthorizing(request.profile.id) ||
        [...this.sessions].some(
          ([id, provider]) =>
            this.profile(provider).id === request.profile.id &&
            (this.hasActiveTransfers(id) || this.mutating.has(id)),
        ))
    )
      throw new ApplicationError(applicationErrorCodes.providerConflict);
    if (
      (request.action === 'save-profile' ||
        request.action === 'save-icloud-profile' ||
        request.action === 'save-google-profile' ||
        request.action === 'save-yandex-profile' ||
        request.action === 'save-s3-profile' ||
        request.action === 'save-mailru-profile' ||
        request.action === 'save-webdav-profile' ||
        request.action === 'save-ftp-profile') &&
      request.profile.id
    )
      this.pendingTestHosts.delete(request.profile.id);
    if (
      workspaceId &&
      (this.mutating.has(workspaceId) || (changesFiles && this.hasActiveTransfers(workspaceId)))
    )
      throw new ApplicationError(applicationErrorCodes.providerConflict);
    if (workspaceId && changesFiles) this.mutating.add(workspaceId);
    try {
      return await this.executeInternal(request);
    } catch (error) {
      this.diagnostics.record(error);
      throw error;
    } finally {
      if (workspaceId && changesFiles) this.mutating.delete(workspaceId);
    }
  }
  private async executeInternal(request: WorkspaceRequest): Promise<WorkspaceResult> {
    let listing: RemoteDirectoryListing | null = null;
    let deletion: WorkspaceResult['deletion'];
    let privateKeyPath: string | null = null;
    let selectedPath: string | null | undefined;
    let document: string | undefined;
    let importSummary: WorkspaceResult['importSummary'];
    let savedProfileId: string | undefined;
    let profileEditId: string | undefined;
    let connectionTest: WorkspaceResult['connectionTest'];
    let icloudConfiguration: WorkspaceResult['icloudConfiguration'];
    let webdavLogin: WorkspaceResult['webdavLogin'];
    switch (request.action) {
      case 'begin-profile-edit': {
        if (
          this.profileEdits.size >= 16 ||
          [...this.profileEdits.values()].some((edit) => edit.profileId === request.profileId)
        )
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        profileEditId = randomUUID();
        this.profileEdits.set(profileEditId, {
          profileId: request.profileId,
          rollback: this.store.createRollbackPoint(request.profileId),
        });
        break;
      }
      case 'finish-profile-edit': {
        const edit = this.profileEdits.get(request.editId);
        if (!edit || this.profileTests.has(edit.profileId))
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        if (request.result === 'cancel') {
          this.yandex.cancel(edit.profileId);
          this.yandex.vault.changed(edit.profileId);
          this.pendingTestHosts.delete(edit.profileId);
          edit.rollback();
        }
        this.profileEdits.delete(request.editId);
        break;
      }
      case 'prepare-file-drag': {
        const provider = this.session(request.workspaceId);
        await this.externalDrags.prepare(
          request.workspaceId,
          [...new Set(request.paths)].map((path) => ({
            provider,
            path: this.remotePath(provider, path),
          })),
        );
        break;
      }
      case 'dismiss-file-drag':
        this.externalDrags.dismiss(request.id);
        break;
      case 'clear-transfer-history':
        this.transfers.clearHistory();
        break;
      case 'set-confirm-tab-close':
        this.store.setSetting('confirm-tab-close', request.enabled ? 'true' : 'false');
        break;
      case 'set-keyboard-shortcuts':
        this.store.setSetting('keyboard-shortcuts-v1', JSON.stringify(request.shortcuts));
        break;
      case 'set-update-settings':
        {
          const settings = effectiveUpdateSettings(
            request.settings,
            this.externalActions.updateState?.().automaticUpdateSupported ?? true,
          );
          this.store.setSetting('update-settings-v1', JSON.stringify(settings));
          await this.externalActions.setUpdateSettings?.(settings);
        }
        break;
      case 'set-transfer-settings':
        this.store.setSetting('transfer-settings-v1', JSON.stringify(request.settings));
        break;
      case 'check-for-updates':
        await this.externalActions.checkForUpdates?.();
        break;
      case 'download-update':
        await this.externalActions.downloadUpdate?.();
        break;
      case 'install-update':
        await this.externalActions.installUpdate?.();
        break;
      case 'set-putty-path':
        this.store.setSetting('putty-path', request.path ?? '');
        break;
      case 'set-ssh-terminal-client':
        this.store.setSetting('ssh-terminal-client', request.client);
        break;
      case 'set-rclone-path': {
        if (request.path && !isAbsolute(request.path))
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
        if (
          this.icloudConfiguration.active ||
          [...this.sessions].some(
            ([workspaceId, provider]) =>
              (provider.kind === 'icloud' || provider.kind === 'google') &&
              (this.hasActiveTransfers(workspaceId) || this.mutating.has(workspaceId)),
          ) ||
          [...this.profileTests.values()].some(
            (provider) => provider.kind === 'icloud' || provider.kind === 'google',
          )
        )
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        this.store.setSetting('rclone-path', request.path ?? '');
        await this.refreshRcloneAvailability();
        break;
      }
      case 'refresh-rclone':
        await this.refreshRcloneAvailability();
        break;
      case 'start-icloud-configuration':
        icloudConfiguration = await this.icloudConfiguration.start(
          request.id,
          request.remote,
          request.appleId,
          request.password,
        );
        if (icloudConfiguration.status === 'complete') await this.refreshRcloneAvailability();
        break;
      case 'continue-icloud-configuration':
        icloudConfiguration = await this.icloudConfiguration.continue(request.id, request.answer);
        if (icloudConfiguration.status === 'complete') await this.refreshRcloneAvailability();
        break;
      case 'cancel-icloud-configuration':
        await this.icloudConfiguration.cancel(request.id);
        await this.refreshRcloneAvailability();
        break;
      case 'set-editor-path':
        if (request.path && !isAbsolute(request.path))
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
        this.store.setSetting('editor-path', request.path ?? '');
        break;
      case 'set-remember-paths':
        this.store.setSetting('remember-paths', request.enabled ? 'true' : 'false');
        if (!request.enabled) {
          this.store.setSetting('local-paths-v1', '{}');
          this.store.setSetting('local-pane-roots-v1', '{}');
          this.store.setSetting('local-pane-paths-v1', '{}');
          for (const profile of this.store.list())
            this.store.setSetting(`recent:${profile.id}`, '[]');
        }
        break;
      case 'remember-workspace-layout':
        if (
          new Set(request.layout.workspaceIds).size !== request.layout.workspaceIds.length ||
          !request.layout.workspaceIds.includes(request.layout.activeWorkspaceId)
        )
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        this.store.setSetting('workspace-layout-v1', JSON.stringify(request.layout));
        break;
      case 'remember-local-path': {
        if (!this.shouldRememberPaths()) break;
        const provider = await this.localProvider(request.path);
        const entry = await provider.stat(createLocalProviderPath(request.path));
        if (entry.kind !== 'directory')
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        const drive = await this.localDrive(request.path);
        const history = readPathRecord(this.store.getSetting('local-paths-v1'));
        const paneRoots = readPathRecord(this.store.getSetting('local-pane-roots-v1'));
        const panePaths = readPathRecord(this.store.getSetting('local-pane-paths-v1'));
        history[drive.path] = resolve(request.path);
        paneRoots[request.workspaceId] = drive.path;
        panePaths[request.workspaceId] = resolve(request.path);
        this.store.setSetting('local-paths-v1', JSON.stringify(history));
        this.store.setSetting('local-pane-roots-v1', JSON.stringify(paneRoots));
        this.store.setSetting('local-pane-paths-v1', JSON.stringify(panePaths));
        break;
      }
      case 'edit-file': {
        const remote = this.sessions.get(request.workspaceId);
        if (remote) await this.externalEdits.open(request.workspaceId, request.path);
        else {
          const provider = await this.localProvider(request.path);
          const entry = await provider.stat(createLocalProviderPath(request.path));
          if (entry.kind !== 'file')
            throw new ApplicationError(applicationErrorCodes.providerUnsupported);
          if (!this.externalActions.openEditor)
            throw new ApplicationError(applicationErrorCodes.externalApplicationUnavailable);
          await this.externalActions.openEditor(
            request.path,
            this.store.getSetting('editor-path') || null,
          );
        }
        break;
      }
      case 'resolve-external-edit':
        await this.externalEdits.resolve(request.id, request.resolution);
        break;
      case 'open-local-file': {
        const provider = await this.localProvider(request.path);
        const entry = await provider.stat(createLocalProviderPath(request.path));
        if (entry.kind !== 'file')
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        if (!this.externalActions.openLocalFile)
          throw new ApplicationError(applicationErrorCodes.externalApplicationUnavailable);
        await this.externalActions.openLocalFile(request.path);
        break;
      }
      case 'open-ssh-terminal': {
        const provider = this.session(request.workspaceId);
        if (
          !isSshProvider(provider) ||
          provider.connectionState !== 'connected' ||
          !this.externalActions.openSshTerminal
        )
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        await this.externalActions.openSshTerminal(
          provider.connection.profile,
          this.store.getSetting('putty-path') || null,
          {
            windowsClient: readSshTerminalClient(
              this.store.getSetting('ssh-terminal-client'),
              this.store.getSetting('putty-path'),
            ),
            directory:
              (this.currentPathProfiles.get(request.workspaceId) === provider.connection.profile.id
                ? this.currentPaths.get(request.workspaceId)
                : undefined) ??
              provider.connection.profile.initialDirectory ??
              '/',
          },
        );
        break;
      }
      case 'save-export':
        await this.saveExport?.(
          request.kind,
          request.kind === 'profiles'
            ? exportProfiles(this.store)
            : this.diagnostics.report(this.snapshot()),
        );
        break;
      case 'export-diagnostics':
        document = this.diagnostics.report(this.snapshot());
        break;
      case 'export-profiles':
        document = exportProfiles(this.store);
        break;
      case 'import-profiles': {
        try {
          importSummary = {
            imported: importProfiles(this.store, request.content),
            skipped: 0,
            conflicts: 0,
          };
        } catch {
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        }
        break;
      }
      case 'import-known-hosts':
        importSummary = importKnownHosts(this.store, request.content);
        break;
      case 'set-profile-group': {
        if (!this.store.list().some((profile) => profile.id === request.profileId))
          throw new ApplicationError(applicationErrorCodes.providerNotFound);
        this.store.addFolder(request.group);
        const group =
          this.store
            .folders()
            .find((name) => name.toLocaleLowerCase() === request.group.toLocaleLowerCase()) ??
          request.group;
        this.store.setSetting(`group:${request.profileId}`, group);
        break;
      }
      case 'clone-profile': {
        const profile = this.store.list().find((item) => item.id === request.profileId);
        if (!profile) throw new ApplicationError(applicationErrorCodes.providerNotFound);
        const reference = profileSecretReference(profile);
        if (
          profile.kind === 'yandex' ||
          (profile.kind === 'webdav' && profile.authentication.method === 'browser') ||
          (reference &&
            !this.store.database
              .prepare('SELECT id FROM credentials WHERE id = ? AND profile_id = ?')
              .get(reference.id, profile.id))
        ) {
          const existingIds = new Set(this.store.list().map((item) => item.id));
          importProfiles(
            this.store,
            exportProfiles(this.store, [{ ...profile, name: request.name }]),
          );
          savedProfileId = this.store.list().find((item) => !existingIds.has(item.id))?.id;
          break;
        }
        const clone = this.store.save(
          { ...profile, id: randomUUID(), name: request.name },
          reference ? this.credentials.read(reference.id) : undefined,
        );
        savedProfileId = clone.id;
        this.store.setSetting(
          `group:${clone.id}`,
          this.store.getSetting(`group:${profile.id}`) ?? '',
        );
        break;
      }
      case 'close-session': {
        this.externalDrags.cancelWorkspace(request.workspaceId);
        for (const item of this.transfers.snapshots())
          if (
            item.workspaceId === request.workspaceId ||
            item.destinationWorkspaceId === request.workspaceId
          )
            this.transfers.cancel(item.id);
        // Дождаться завершения отмены перед отключением обоих концов потока.
        const deadline = Date.now() + 30000;
        while (this.hasActiveTransfers(request.workspaceId) && Date.now() < deadline) {
          for (const item of this.transfers.snapshots())
            if (
              (item.workspaceId === request.workspaceId ||
                item.destinationWorkspaceId === request.workspaceId) &&
              item.state === 'requiring-review'
            )
              this.transfers.cancel(item.id);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (this.hasActiveTransfers(request.workspaceId))
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        await this.sessions.get(request.workspaceId)?.disconnect();
        this.pendingPasswords.delete(request.workspaceId);
        this.sessions.delete(request.workspaceId);
        this.currentPaths.delete(request.workspaceId);
        this.currentPathProfiles.delete(request.workspaceId);
        break;
      }
      case 'local-operation': {
        const provider = await this.localProvider(request.path);
        const path = createLocalProviderPath(request.path);
        if (request.operation === 'mkdir') await provider.createDirectory(path);
        else if (request.operation === 'delete') await provider.delete(path, { recursive: true });
        else {
          if (!request.destinationPath)
            throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
          await this.localProvider(request.destinationPath);
          await provider.rename(path, createLocalProviderPath(request.destinationPath), {
            overwrite: false,
          });
        }
        break;
      }
      case 'local-transfer': {
        const source = await this.localProvider(request.sourcePath);
        const destination = await this.localProvider(request.destinationDirectory);
        const sourcePath = resolve(request.sourcePath);
        const destinationPath = resolve(request.destinationDirectory, basename(sourcePath));
        const remainder = relative(sourcePath, destinationPath);
        if (
          remainder === '' ||
          (!remainder.startsWith(`..${sep}`) && remainder !== '..' && !isAbsolute(remainder))
        )
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        this.transfers.enqueue({
          workspaceId: request.workspaceId,
          direction: 'download',
          conflictPolicy: request.conflictPolicy,
          source,
          destination,
          sourcePath: createLocalProviderPath(sourcePath),
          destinationPath: createLocalProviderPath(destinationPath),
        });
        break;
      }
      case 'snapshot':
        break;
      case 'test-profile': {
        connectionTest = await this.testProfile(request.profileId, request.trustFingerprint);
        break;
      }
      case 'save-google-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'google')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        const profile: GoogleConnectionProfile = {
          ...(previous?.kind === 'google' ? previous : {}),
          ...draft,
          id: draft.id ?? randomUUID(),
          kind: 'google',
        };
        savedProfileId = this.store.save(profile).id;
        break;
      }
      case 'save-yandex-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'yandex')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        const profile: YandexConnectionProfile = {
          ...(previous?.kind === 'yandex' ? previous : {}),
          ...draft,
          id: draft.id ?? randomUUID(),
          kind: 'yandex',
          authentication:
            previous?.kind === 'yandex'
              ? previous.authentication
              : { method: 'oauth', secret: { id: randomUUID(), storage: 'safe-storage' } },
        };
        savedProfileId = this.store.save(profile).id;
        break;
      }
      case 'authorize-yandex-profile':
      case 'forget-yandex-authorization': {
        if (
          [...this.sessions].some(
            ([id, provider]) =>
              this.profile(provider).id === request.profileId &&
              (this.hasActiveTransfers(id) || this.mutating.has(id)),
          ) ||
          this.profileTests.has(request.profileId)
        )
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        if (request.action === 'authorize-yandex-profile') this.yandex.authorize(request.profileId);
        else {
          for (const [id, provider] of this.sessions)
            if (this.profile(provider).id === request.profileId) {
              await provider.disconnect();
              this.sessions.delete(id);
            }
          this.yandex.forget(request.profileId);
        }
        break;
      }
      case 'cancel-yandex-authorization':
        this.yandex.cancel(request.profileId);
        break;
      case 'save-s3-profile': {
        const draft = request.profile;
        if (draft.id && this.journal(draft.id).list().length)
          throw new ApplicationError(applicationErrorCodes.s3Cleanup);
        const previous = this.store.list().find((item) => item.id === draft.id);
        if (previous && previous.kind !== 's3')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        let secretAccessKey = request.secretAccessKey;
        let sessionToken = request.sessionToken;
        if (previous?.secret) {
          const old = s3CredentialsSchema.parse(
            JSON.parse(this.credentials.read(previous.secret.id)),
          );
          secretAccessKey ??= old.secretAccessKey;
          sessionToken ??= old.sessionToken;
        }
        if (!secretAccessKey) throw new ApplicationError(applicationErrorCodes.credentialRequired);
        const profile: S3ConnectionProfile = {
          id: draft.id ?? randomUUID(),
          name: draft.name,
          kind: 's3',
          region: draft.region,
          accessKeyId: draft.accessKeyId,
          forcePathStyle: draft.forcePathStyle,
          initialPrefix: draft.initialPrefix,
          ...(draft.bucket ? { bucket: draft.bucket } : {}),
          ...(draft.endpoint ? { endpoint: draft.endpoint } : {}),
        };
        savedProfileId = this.store.save(
          profile,
          JSON.stringify({ secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }),
        ).id;
        break;
      }
      case 'save-icloud-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'icloud')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        savedProfileId = this.store.save({
          ...draft,
          id: draft.id ?? randomUUID(),
          kind: 'icloud',
        }).id;
        break;
      }
      case 'webdav-login': {
        if (!this.externalActions.webdavLogin)
          throw new ApplicationError(applicationErrorCodes.externalApplicationUnavailable);
        webdavLogin = await this.webdavLogins.start(
          request.requestId,
          request.profileId,
          request.serverUrl,
          this.externalActions.webdavLogin,
        );
        break;
      }
      case 'webdav-login-cancel':
        this.webdavLogins.cancel(request.requestId);
        break;
      case 'save-webdav-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'webdav')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        const sameAccount =
          previous &&
          previous.url === draft.url &&
          previous.username === draft.username &&
          previous.authentication.method === draft.authMode &&
          previous.serverUrl === draft.serverUrl;
        const credential = request.webdavCredentialId
          ? this.webdavLogins.credential(request.webdavCredentialId, draft)
          : undefined;
        const password = credential?.password ?? request.password;
        if (
          (!sameAccount && (previous || draft.authMode === 'browser') && password === undefined) ||
          (draft.authMode === 'browser' && request.password !== undefined)
        )
          throw new ApplicationError(applicationErrorCodes.credentialRequired);
        const profile = webDavProfileFromDraft(
          draft,
          draft.id ?? randomUUID(),
          sameAccount
            ? previous.authentication.secret
            : { id: randomUUID(), storage: 'safe-storage' },
        );
        if (previous && password !== undefined) {
          const provider = new WebDavProvider(
            new WebDavConnection(
              profile,
              async () => ({ password }),
              this.externalActions.webdavFixtureEndpoint,
            ),
          );
          this.profileTests.set(profile.id, provider);
          try {
            const options = credential ? { signal: credential.signal } : undefined;
            await provider.connect(options);
            await provider.list(
              createRemoteProviderPath('webdav', draft.initialDirectory),
              options,
            );
          } finally {
            await provider.disconnect();
            this.profileTests.delete(profile.id);
          }
        }
        if (credential?.signal.aborted)
          throw new ApplicationError(applicationErrorCodes.providerCancelled);
        savedProfileId = this.store.save(profile, password).id;
        if (credential) this.webdavLogins.cancel(credential.requestId);
        break;
      }
      case 'save-mailru-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'mailru')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        const profile: MailruConnectionProfile = {
          ...draft,
          id: draft.id ?? randomUUID(),
          kind: 'mailru',
          authentication: {
            method: 'password',
            secret:
              previous?.kind === 'mailru'
                ? previous.authentication.secret
                : { id: randomUUID(), storage: 'safe-storage' },
          },
        };
        savedProfileId = this.store.save(profile, request.password).id;
        break;
      }
      case 'save-ftp-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        if (previous && previous.kind !== 'ftp')
          throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
        const reference =
          previous?.kind === 'ftp'
            ? previous.authentication.secret
            : { id: randomUUID(), storage: 'safe-storage' as const };
        const profile: FtpConnectionProfile = {
          id: draft.id ?? randomUUID(),
          name: draft.name,
          kind: 'ftp',
          host: draft.host,
          port: draft.port,
          username: draft.username,
          initialDirectory: draft.initialDirectory,
          timeout: draft.timeout,
          authentication: { method: 'password', secret: reference },
        };
        savedProfileId = this.store.save(profile, request.password).id;
        break;
      }
      case 'preview-delete': {
        const provider = this.session(request.workspaceId);
        if (!(provider instanceof S3Provider))
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        deletion = await provider.previewDelete(this.remotePath(provider, request.path));
        break;
      }
      case 'cleanup-multipart': {
        const profile = this.store.list().find((item) => item.id === request.profileId);
        if (profile?.kind !== 's3')
          throw new ApplicationError(applicationErrorCodes.providerNotFound);
        for (const [workspaceId, provider] of this.sessions)
          if (
            this.profile(provider).id === profile.id &&
            (this.hasActiveTransfers(workspaceId) || this.mutating.has(workspaceId))
          )
            throw new ApplicationError(applicationErrorCodes.providerConflict);
        const provider = this.s3Provider(profile);
        const records = provider.journal.list();
        try {
          await provider.connect();
          for (const item of records) await provider.cleanupUpload(item.uploadId);
        } finally {
          await provider.disconnect();
        }
        break;
      }
      case 'save-profile': {
        const draft = request.profile;
        const previous = this.store.list().find((profile) => profile.id === draft.id);
        const existing = isSshProfile(previous) ? previous : undefined;
        const authentication = existing?.authentication;
        const reference = { id: randomUUID(), storage: 'safe-storage' as const };
        if (draft.authMode === 'private-key' && !isAbsolute(draft.privateKeyPath))
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
        const profile: SshConnectionProfile = {
          id: draft.id ?? randomUUID(),
          name: draft.name,
          kind: request.kind ?? existing?.kind ?? 'sftp',
          host: draft.host,
          port: draft.port,
          username: draft.username,
          initialDirectory: draft.initialDirectory,
          timeout: draft.timeout,
          keepalive: draft.keepalive,
          authentication:
            draft.authMode === 'agent'
              ? { method: 'agent' }
              : draft.authMode === 'password'
                ? {
                    method: 'password',
                    secret:
                      authentication?.method === 'password' ? authentication.secret : reference,
                  }
                : {
                    method: 'private-key',
                    privateKeyPath: draft.privateKeyPath,
                    ...(authentication?.method === 'private-key' && authentication.passphrase
                      ? { passphrase: authentication.passphrase }
                      : {}),
                  },
        };
        savedProfileId = this.store.save(profile, request.secret).id;
        break;
      }
      case 'delete-profile': {
        this.yandex.cancel(request.profileId);
        if (this.profileTests.has(request.profileId))
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        this.pendingTestHosts.delete(request.profileId);
        if (this.journal(request.profileId).list().length > 0)
          throw new ApplicationError(applicationErrorCodes.s3Cleanup);
        for (const [workspaceId, provider] of this.sessions)
          if (this.profile(provider).id === request.profileId) {
            if (this.hasActiveTransfers(workspaceId))
              throw new ApplicationError(applicationErrorCodes.providerConflict);
            await provider.disconnect();
            this.sessions.delete(workspaceId);
          }
        this.store.delete(request.profileId);
        break;
      }
      case 'connect': {
        if (this.hasActiveTransfers(request.workspaceId))
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        const profile = this.store.list().find((entry) => entry.id === request.profileId);
        if (!profile) throw new ApplicationError(applicationErrorCodes.providerNotFound);
        let provider = this.sessions.get(request.workspaceId);
        if (
          provider === undefined ||
          JSON.stringify(this.profile(provider)) !== JSON.stringify(profile)
        ) {
          await provider?.disconnect();
          provider = this.remoteProvider(profile, request.workspaceId);
          this.sessions.set(request.workspaceId, provider);
        }
        if (provider instanceof S3Provider) await provider.testConnection();
        else await provider.connect();
        break;
      }
      case 'cancel-connect': {
        const provider = this.session(request.workspaceId);
        if (
          !isSshProvider(provider) &&
          !(provider instanceof FtpProvider) &&
          !(provider instanceof WebDavProvider) &&
          !(provider instanceof GoogleProvider) &&
          !(provider instanceof YandexProvider)
        )
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        this.pendingPasswords.delete(request.workspaceId);
        if (provider instanceof YandexProvider) this.yandex.cancel(provider.connection.profile.id);
        await provider.disconnect();
        break;
      }
      case 'provide-password': {
        const provider = this.session(request.workspaceId);
        const profile =
          isSshProvider(provider) ||
          provider instanceof FtpProvider ||
          provider instanceof WebDavProvider
            ? provider.connection.profile
            : undefined;
        if (!profile || profile.authentication.method !== 'password')
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        this.pendingPasswords.set(request.workspaceId, request.password);
        try {
          await provider.connect();
          if (request.save)
            this.store.replaceCredential(
              profile.id,
              profile.authentication.secret.id,
              request.password,
            );
        } finally {
          this.pendingPasswords.delete(request.workspaceId);
        }
        break;
      }
      case 'trust-host': {
        const provider = this.session(request.workspaceId);
        if (!isSshProvider(provider))
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        const pending = provider.connection.hostKey;
        if (!pending || pending.changed || pending.fingerprint !== request.fingerprint)
          throw new ApplicationError(applicationErrorCodes.hostKeyChanged);
        this.store.trustHost(
          provider.connection.profile.host,
          provider.connection.profile.port,
          pending.fingerprint,
        );
        break;
      }
      case 'disconnect':
        if (this.hasActiveTransfers(request.workspaceId))
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        this.externalDrags.cancelWorkspace(request.workspaceId);
        this.pendingPasswords.delete(request.workspaceId);
        await this.sessions.get(request.workspaceId)?.disconnect();
        this.sessions.delete(request.workspaceId);
        break;
      case 'list':
        listing = await this.listing(request.workspaceId, request.path);
        this.currentPaths.set(request.workspaceId, listing.currentPath);
        this.currentPathProfiles.set(
          request.workspaceId,
          this.profile(this.session(request.workspaceId)).id,
        );
        if (this.shouldRememberPaths()) {
          const profileId = this.profile(this.session(request.workspaceId)).id;
          const currentPath = listing.currentPath;
          this.store.setSetting(
            `recent:${profileId}`,
            JSON.stringify(
              [
                currentPath,
                ...this.recentPaths(profileId).filter((path) => path !== currentPath),
              ].slice(0, 20),
            ),
          );
        }
        break;
      case 'mkdir': {
        const provider = this.session(request.workspaceId);
        await provider.createDirectory(this.remotePath(provider, request.path));
        break;
      }
      case 'create-file': {
        const remote = this.sessions.get(request.workspaceId);
        const provider = remote ?? (await this.localProvider(request.path));
        const path = remote
          ? this.remotePath(remote, request.path)
          : createLocalProviderPath(request.path);
        if (!provider.capabilities.write)
          throw new ApplicationError(applicationErrorCodes.providerUnsupported);
        const writer = (
          await provider.openWrite(path, { overwrite: false, expectedSize: 0n })
        ).getWriter();
        try {
          await writer.close();
        } finally {
          writer.releaseLock();
        }
        break;
      }
      case 'copy':
      case 'rename': {
        const provider = this.session(request.workspaceId);
        if (request.action === 'copy') {
          if (!(provider instanceof S3Provider))
            throw new ApplicationError(applicationErrorCodes.providerUnsupported);
          await provider.copy(
            this.remotePath(provider, request.path),
            this.remotePath(provider, request.destinationPath),
          );
        } else
          await provider.rename(
            this.remotePath(provider, request.path),
            this.remotePath(provider, request.destinationPath),
          );
        break;
      }
      case 'delete': {
        const provider = this.session(request.workspaceId);
        if (provider instanceof S3Provider) {
          if (!request.confirmationId)
            throw new ApplicationError(applicationErrorCodes.providerConflict);
          await provider.deleteConfirmed(
            this.remotePath(provider, request.path),
            request.confirmationId,
          );
        } else
          await provider.delete(this.remotePath(provider, request.path), {
            recursive: request.recursive,
          });
        break;
      }
      case 'transfer': {
        const remote = this.session(request.workspaceId);
        if (remote.connectionState !== 'connected')
          throw new ApplicationError(applicationErrorCodes.providerNotConnected);
        const isUpload = request.direction === 'upload';
        const local = await this.localProvider(
          isUpload ? request.sourcePath : request.destinationDirectory,
        );
        const remoteSource = this.remotePath(
          remote,
          isUpload ? request.destinationDirectory : request.sourcePath,
        );
        const name = isUpload
          ? basename(request.sourcePath)
          : remoteSource.provider === 's3'
            ? s3Name(remoteSource.key)
            : posix.basename(request.sourcePath);
        if (
          !name ||
          name.includes('\\') ||
          name.includes('/') ||
          name.includes('\0') ||
          name === '.' ||
          name === '..'
        )
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
        this.transfers.enqueue({
          workspaceId: request.workspaceId,
          direction: request.direction,
          conflictPolicy: request.conflictPolicy,
          source: isUpload ? local : remote,
          destination: isUpload ? remote : local,
          ...(isUpload
            ? { destinationProfileId: this.profile(remote).id }
            : { sourceProfileId: this.profile(remote).id }),
          sourcePath: isUpload ? createLocalProviderPath(request.sourcePath) : remoteSource,
          destinationPath: isUpload
            ? remoteSource.provider === 's3'
              ? createS3ProviderPath(remoteSource.bucket, `${s3Prefix(remoteSource.key)}${name}`)
              : createRemoteProviderPath(
                  remoteSource.provider,
                  posix.join(request.destinationDirectory, name),
                )
            : createLocalProviderPath(join(request.destinationDirectory, name)),
        });
        break;
      }
      case 'remote-transfer': {
        const source = this.session(request.workspaceId);
        const destination = this.session(request.destinationWorkspaceId);
        if (source.connectionState !== 'connected' || destination.connectionState !== 'connected')
          throw new ApplicationError(applicationErrorCodes.providerNotConnected);
        const sourcePath = this.remotePath(source, request.sourcePath);
        const parent = this.remotePath(destination, request.destinationDirectory);
        const name =
          sourcePath.provider === 's3'
            ? s3Name(sourcePath.key)
            : posix.basename(request.sourcePath);
        if (!name || /[\\/\0]/u.test(name) || name === '.' || name === '..')
          throw new ApplicationError(applicationErrorCodes.providerInvalidPath);
        const destinationPath =
          parent.provider === 's3'
            ? createS3ProviderPath(parent.bucket, `${s3Prefix(parent.key)}${name}`)
            : createRemoteProviderPath(
                parent.provider,
                posix.join(request.destinationDirectory, name),
              );
        const sourceProfile = this.profile(source);
        const targetProfile = this.profile(destination);
        const sameServer =
          sourceProfile.kind === 'webdav' && targetProfile.kind === 'webdav'
            ? new URL(sourceProfile.url).origin === new URL(targetProfile.url).origin
            : (sourceProfile.kind === 'google' && targetProfile.kind === 'google') ||
                (sourceProfile.kind === 'icloud' && targetProfile.kind === 'icloud')
              ? sourceProfile.remote !== undefined && sourceProfile.remote === targetProfile.remote
              : isSshProfile(sourceProfile) && isSshProfile(targetProfile)
                ? sourceProfile.host.toLowerCase() === targetProfile.host.toLowerCase() &&
                  sourceProfile.port === targetProfile.port
                : sourceProfile.kind === 'ftp' && targetProfile.kind === 'ftp'
                  ? sourceProfile.host.toLowerCase() === targetProfile.host.toLowerCase() &&
                    sourceProfile.port === targetProfile.port
                  : sourceProfile.kind === 'mailru' && targetProfile.kind === 'mailru'
                    ? sourceProfile.username.toLowerCase() === targetProfile.username.toLowerCase()
                    : sourceProfile.kind === 's3' &&
                      targetProfile.kind === 's3' &&
                      (sourceProfile.endpoint ?? 'aws') === (targetProfile.endpoint ?? 'aws');
        const original =
          sourcePath.provider === 's3'
            ? formatS3Path(sourcePath)
            : source instanceof WebDavProvider && source.kind === 'webdav'
              ? posix.resolve(
                  decodeURIComponent(source.connection.url(request.sourcePath).pathname),
                )
              : posix.resolve(request.sourcePath);
        const target =
          destinationPath.provider === 's3'
            ? formatS3Path(destinationPath)
            : destination instanceof WebDavProvider && destination.kind === 'webdav'
              ? posix.resolve(
                  decodeURIComponent(destination.connection.url(destinationPath.path).pathname),
                )
              : posix.resolve(destinationPath.path);
        if (
          sameServer &&
          (target === original || target.startsWith(`${original.replace(/\/$/u, '')}/`))
        )
          throw new ApplicationError(applicationErrorCodes.providerConflict);
        this.transfers.enqueue({
          ...request,
          direction: 'remote',
          source,
          destination,
          sourcePath,
          destinationPath,
          sourceProfileId: this.profile(source).id,
          destinationProfileId: this.profile(destination).id,
        });
        break;
      }
      case 'cancel-transfer':
        this.transfers.cancel(request.id);
        break;
      case 'retry-transfer':
        await this.transfers.retry(request.id, request.resume);
        break;
      case 'resolve-conflict':
        await this.transfers.resolveConflict(
          request.id,
          request.policy,
          request.applyToAll,
          request.targetPath,
        );
        break;
      case 'pick-private-key':
        privateKeyPath = await this.pickPrivateKey();
        break;
      case 'pick-editor':
        selectedPath = (await this.externalActions.pickEditor?.()) ?? null;
        break;
      case 'pick-rclone':
        selectedPath = (await this.externalActions.pickRclone?.()) ?? null;
        break;
      case 'set-language':
        this.store.setSetting('language', request.language);
        this.changeLanguage?.(request.language);
        break;
      case 'create-profile-folder':
        this.store.addFolder(request.name);
        break;
      case 'set-appearance':
        this.store.setSetting('appearance', JSON.stringify(request.appearance));
        break;
    }
    return {
      snapshot: this.snapshot(),
      listing,
      privateKeyPath,
      ...(selectedPath !== undefined ? { selectedPath } : {}),
      ...(deletion ? { deletion } : {}),
      ...(document !== undefined ? { document } : {}),
      ...(importSummary ? { importSummary } : {}),
      ...(savedProfileId ? { savedProfileId } : {}),
      ...(profileEditId ? { profileEditId } : {}),
      ...(connectionTest ? { connectionTest } : {}),
      ...(icloudConfiguration ? { icloudConfiguration } : {}),
      ...(webdavLogin ? { webdavLogin } : {}),
    };
  }
}
