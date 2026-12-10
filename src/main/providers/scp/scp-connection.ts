import type { Client } from 'ssh2';
import type { ScpConnectionProfile } from '@shared/models/connection-profile';
import { applicationErrorCodes } from '@shared/errors/application-error';
import {
  ProviderError,
  providerErrorCodes,
  type ProviderOperation,
} from '@shared/providers/provider-error';
import { ApplicationError } from '../../ipc/application-error';
import { SshConnection } from '../ssh/ssh-connection';
import { ScpChannel, scpExit, scpFailure } from './scp-channel';

export const shellWord = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

export class ScpConnection extends SshConnection<ScpConnectionProfile> {
  protected async initialize(client: Client): Promise<void> {
    this.stage = 'opening-scp';
    const command =
      'command -v scp >/dev/null && command -v mktemp >/dev/null && ' +
      "stat -c '%f %s %Y' . >/dev/null && mv --help 2>&1 | grep -q '[-]T' " +
      `|| exit ${scpExit.unsupported}`;
    try {
      const channel = await this.open(client, command, 'connect');
      try {
        if ((await channel.output()).length !== 0)
          throw scpFailure(providerErrorCodes.unsupported, 'connect');
      } finally {
        channel.cancel();
      }
    } catch (error) {
      throw new ApplicationError(
        error instanceof ProviderError && error.code === providerErrorCodes.unsupported
          ? applicationErrorCodes.scpServerUnsupported
          : applicationErrorCodes.connectionFailed,
      );
    }
  }

  public exec(
    command: string,
    operation: ProviderOperation,
    signal?: AbortSignal,
  ): Promise<ScpChannel> {
    if (!this.client || this.state !== 'connected')
      throw scpFailure(providerErrorCodes.notConnected, operation);
    return this.open(this.client, command, operation, signal);
  }

  private open(
    client: Client,
    script: string,
    operation: ProviderOperation,
    signal?: AbortSignal,
  ): Promise<ScpChannel> {
    return ScpChannel.open(
      client,
      `sh -c ${shellWord(`export LC_ALL=C; ${script}`)}`,
      this.profile.timeout ?? 20000,
      operation,
      signal,
    );
  }
}
