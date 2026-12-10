import type { Client, SFTPWrapper } from 'ssh2';
import type { SftpConnectionProfile } from '@shared/models/connection-profile';
import { applicationErrorCodes } from '@shared/errors/application-error';
import { ApplicationError } from '../../ipc/application-error';
import { SshConnection } from '../ssh/ssh-connection';

export type { SshCredentials as SftpCredentials } from '../ssh/ssh-connection';

export class SftpConnection extends SshConnection<SftpConnectionProfile> {
  private controlChannel: SFTPWrapper | undefined;
  private dataChannel: SFTPWrapper | undefined;
  private openingData: Promise<SFTPWrapper> | undefined;

  protected async initialize(client: Client): Promise<void> {
    this.stage = 'opening-sftp';
    await this.openChannel(client, false);
  }

  private openChannel(client: Client, isDataChannel: boolean): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      client.sftp((error, channel) => {
        if (error) {
          reject(new ApplicationError(applicationErrorCodes.connectionFailed));
          return;
        }
        if (this.client !== client || this.state === 'failed') {
          channel.end();
          reject(new ApplicationError(applicationErrorCodes.providerNotConnected));
          return;
        }
        const fail = () => {
          if (this.controlChannel === channel || this.dataChannel === channel)
            this.markFailed(applicationErrorCodes.connectionFailed);
        };
        channel.on('error', fail);
        channel.once('close', fail);
        if (isDataChannel) this.dataChannel = channel;
        else this.controlChannel = channel;
        resolve(channel);
      });
    });
  }

  public control(): SFTPWrapper {
    if (this.state !== 'connected' || this.controlChannel === undefined)
      throw new ApplicationError(applicationErrorCodes.providerNotConnected);
    return this.controlChannel;
  }

  public async data(): Promise<SFTPWrapper> {
    this.control();
    if (this.dataChannel !== undefined) return this.dataChannel;
    const client = this.client;
    if (!client) throw new ApplicationError(applicationErrorCodes.providerNotConnected);
    this.openingData ??= this.openChannel(client, true).finally(() => {
      if (this.client === client) this.openingData = undefined;
    });
    return this.openingData;
  }

  public override disconnect(): void {
    this.controlChannel = undefined;
    this.dataChannel = undefined;
    this.openingData = undefined;
    super.disconnect();
  }
}
