export interface SecretReference {
  readonly id: string;
  readonly storage: 'safe-storage';
}

interface BaseConnectionProfile {
  readonly id: string;
  readonly name: string;
}

export type SftpAuthentication =
  | {
      readonly method: 'agent';
    }
  | {
      readonly method: 'password';
      readonly secret: SecretReference;
    }
  | {
      readonly method: 'private-key';
      readonly passphrase?: SecretReference;
      readonly privateKeyPath: string;
    };

interface SshProfileFields extends BaseConnectionProfile {
  readonly initialDirectory?: string;
  readonly timeout?: number;
  readonly keepalive?: number;
  readonly authentication: SftpAuthentication;
  readonly host: string;
  readonly port: number;
  readonly username: string;
}

export interface SftpConnectionProfile extends SshProfileFields {
  readonly kind: 'sftp';
}

export interface ScpConnectionProfile extends SshProfileFields {
  readonly kind: 'scp';
}

export type SshConnectionProfile = ScpConnectionProfile | SftpConnectionProfile;

export interface FtpConnectionProfile extends BaseConnectionProfile {
  readonly initialDirectory?: string;
  readonly timeout?: number;
  readonly authentication: {
    readonly method: 'password';
    readonly secret: SecretReference;
  };
  readonly host: string;
  readonly kind: 'ftp';
  readonly port: number;
  readonly username: string;
}

export interface S3ConnectionProfile extends BaseConnectionProfile {
  readonly initialPrefix?: string;
  readonly accessKeyId?: string;
  readonly bucket?: string;
  readonly endpoint?: string;
  readonly forcePathStyle: boolean;
  readonly kind: 's3';
  readonly region: string;
  readonly secret?: SecretReference;
}

export interface MailruConnectionProfile extends BaseConnectionProfile {
  readonly kind: 'mailru';
  readonly username: string;
  readonly initialDirectory?: string;
  readonly timeout?: number;
  readonly authentication: {
    readonly method: 'password';
    readonly secret: SecretReference;
  };
}

export interface WebDavConnectionProfile extends BaseConnectionProfile {
  readonly kind: 'webdav';
  readonly url: string;
  readonly username: string;
  readonly serverUrl?: string;
  readonly initialDirectory?: string;
  readonly timeout?: number;
  readonly authentication: {
    readonly method: 'password' | 'browser';
    readonly secret: SecretReference;
  };
}

export type ConnectionProfile =
  | FtpConnectionProfile
  | GoogleConnectionProfile
  | ICloudConnectionProfile
  | MailruConnectionProfile
  | WebDavConnectionProfile
  | S3ConnectionProfile
  | SshConnectionProfile
  | YandexConnectionProfile;

export const isSshProfile = (
  profile: ConnectionProfile | undefined,
): profile is SshConnectionProfile => profile?.kind === 'scp' || profile?.kind === 'sftp';

export interface YandexConnectionProfile extends BaseConnectionProfile {
  readonly kind: 'yandex';
  readonly initialDirectory?: string;
  readonly timeout?: number;
  readonly accountId?: string;
  readonly accountName?: string;
  readonly authentication: { readonly method: 'oauth'; readonly secret: SecretReference };
}

export interface GoogleConnectionProfile extends BaseConnectionProfile {
  readonly kind: 'google';
  readonly remote?: string;
  readonly initialDirectory?: string;
  readonly timeout?: number;
}

export interface ICloudConnectionProfile extends BaseConnectionProfile {
  readonly kind: 'icloud';
  readonly remote: string;
  readonly initialDirectory?: string;
  readonly timeout?: number;
}
