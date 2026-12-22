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
  public metadataFormat: 'stat' | 'ls' = 'stat';
  public supportsMoveTarget = true;
  public supportsMoveNoClobber = true;

  protected async initialize(client: Client): Promise<void> {
    this.stage = 'opening-scp';
    const command =
      `command -v scp >/dev/null || exit ${scpExit.unsupported}; ` +
      "metadata=$(stat -c '%f %s %Y' . 2>/dev/null) || metadata=''; " +
      'printf \'stat:%s\\n\' "$metadata"; ' +
      "if ls -ldn . >/dev/null 2>&1; then printf 'ls\\n'; else printf 'no-ls\\n'; fi; " +
      'move_help=$(mv --help 2>&1); ' +
      'case "$move_help" in ' +
      "*-T*) printf 'target\\n';; *) printf 'portable\\n';; esac; " +
      'case "$move_help" in ' +
      "*-n*) printf 'no-clobber\\n';; *) printf 'interactive\\n';; esac";
    try {
      const channel = await this.open(client, command, 'connect');
      try {
        const reply = (await channel.output()).toString('utf8');
        const [, metadata, listing, move, noClobber] =
          /^stat:([^\n]*)\n(ls|no-ls)\n(target|portable)\n(no-clobber|interactive)\n$/u.exec(
            reply,
          ) ?? [];
        const hasStat = metadata !== undefined && /^[0-9a-f]{1,8} \d+ -?\d+$/u.test(metadata);
        if (!move || (!hasStat && listing !== 'ls'))
          throw scpFailure(providerErrorCodes.unsupported, 'connect');
        this.metadataFormat = hasStat ? 'stat' : 'ls';
        this.supportsMoveTarget = move === 'target';
        this.supportsMoveNoClobber = noClobber === 'no-clobber';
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
