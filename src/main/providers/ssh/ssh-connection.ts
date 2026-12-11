import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import type { SshConnectionProfile } from '@shared/models/connection-profile';
import type {
  ProviderConnectionState,
  SshConnectionStage,
} from '@shared/providers/provider-session';
import { applicationErrorCodes, type ApplicationErrorCode } from '@shared/errors/application-error';
import { ApplicationError } from '../../ipc/application-error';

export interface SshCredentials {
  readonly password?: string;
  readonly privateKey?: Buffer;
  readonly passphrase?: string;
  readonly agent?: string;
}

export interface HostKeyStore {
  getHostKey(host: string, port: number): string | undefined;
}

export abstract class SshConnection<Profile extends SshConnectionProfile> {
  public state: ProviderConnectionState = 'disconnected';
  public stage: SshConnectionStage | undefined;
  public failureCode: ApplicationErrorCode | undefined;
  public hostKey: { fingerprint: string; changed: boolean } | undefined;
  protected client: Client | undefined;
  private connecting: Promise<void> | undefined;
  private generation = 0;
  private cancelConnecting: (() => void) | undefined;

  public constructor(
    public readonly profile: Profile,
    private readonly getCredentials: () => Promise<SshCredentials>,
    private readonly knownHosts: HostKeyStore,
    private readonly resolveHost?: (host: string) => Promise<string>,
  ) {}

  protected abstract initialize(client: Client): Promise<void>;

  public connect(): Promise<void> {
    if (this.state === 'connected') return Promise.resolve();
    this.connecting ??= this.establish().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async establish(): Promise<void> {
    this.disconnect();
    const generation = this.generation;
    this.state = 'connecting';
    this.stage = 'starting';
    this.failureCode = undefined;
    this.hostKey = undefined;
    try {
      this.stage = 'resolving-credentials';
      const credentials = await this.getCredentials();
      const address = this.resolveHost
        ? await this.resolveHost(this.profile.host)
        : this.profile.host;
      if (generation !== this.generation)
        throw new ApplicationError(applicationErrorCodes.providerCancelled);
      const client = new Client();
      this.client = client;
      this.stage = 'connecting';
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        this.cancelConnecting = () => {
          if (settled) return;
          settled = true;
          reject(new ApplicationError(applicationErrorCodes.providerCancelled));
        };
        const fail = (error?: Error & { level?: string }): void => {
          if (this.client !== client || (settled && this.state !== 'connected')) return;
          const code =
            this.hostKey !== undefined
              ? this.hostKey.changed
                ? applicationErrorCodes.hostKeyChanged
                : applicationErrorCodes.hostKeyUnknown
              : error?.level === 'client-authentication'
                ? applicationErrorCodes.authenticationFailed
                : error instanceof ApplicationError
                  ? error.code
                  : applicationErrorCodes.connectionFailed;
          this.markFailed(code);
          if (settled) return;
          settled = true;
          reject(new ApplicationError(code));
          client.destroy();
        };
        client.on('error', fail);
        client.on('close', () => fail());
        client.once('ready', () => {
          if (settled || this.client !== client) return;
          void this.initialize(client).then(() => {
            if (settled || this.client !== client) return;
            if (this.state === 'failed') {
              fail();
              return;
            }
            settled = true;
            this.state = 'connected';
            this.stage = 'connected';
            this.failureCode = undefined;
            resolve();
          }, fail);
        });
        client.connect({
          host: address,
          port: this.profile.port,
          username: this.profile.username,
          readyTimeout: this.profile.timeout ?? 20000,
          keepaliveInterval: this.profile.keepalive ?? 10000,
          keepaliveCountMax: 3,
          ...credentials,
          hostVerifier: (key: Buffer): boolean => {
            this.stage = 'verifying-host-key';
            const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')}`;
            const trusted = this.knownHosts.getHostKey(this.profile.host, this.profile.port);
            if (trusted === fingerprint) {
              this.stage = 'authenticating';
              return true;
            }
            this.hostKey = { fingerprint, changed: trusted !== undefined };
            return false;
          },
        });
        if (this.client === client && this.stage === 'connecting') this.stage = 'handshaking';
      });
    } catch (error) {
      if (generation === this.generation)
        this.markFailed(
          error instanceof ApplicationError ? error.code : applicationErrorCodes.connectionFailed,
        );
      throw error;
    } finally {
      if (generation === this.generation) this.cancelConnecting = undefined;
    }
  }

  protected markFailed(code: ApplicationErrorCode): void {
    this.state = 'failed';
    this.failureCode = code;
    this.stage = code === applicationErrorCodes.providerCancelled ? 'cancelled' : 'failed';
  }

  public setDirectoryLoading(isLoading: boolean): void {
    if (this.state === 'connected') this.stage = isLoading ? 'loading-directory' : 'connected';
  }

  public disconnect(): void {
    const wasConnecting = this.state === 'connecting';
    this.generation += 1;
    this.cancelConnecting?.();
    this.cancelConnecting = undefined;
    const client = this.client;
    this.client = undefined;
    this.state = 'disconnected';
    this.stage = wasConnecting ? 'cancelled' : undefined;
    this.failureCode = wasConnecting ? applicationErrorCodes.providerCancelled : undefined;
    client?.destroy();
  }
}
