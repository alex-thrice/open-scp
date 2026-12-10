import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ConnectionProfile } from '@shared/models/connection-profile';
import { connectionProfileSchema } from '@shared/models/profile-schema';
import {
  profileSecretReference,
  withProfileSecretReference,
} from '@shared/models/profile-credentials';
import { CredentialService } from '../security/credential-service';
import { ApplicationError } from '../ipc/application-error';
import { applicationErrorCodes } from '@shared/errors/application-error';

function readStoredProfile(metadata: string): ConnectionProfile | undefined {
  let value: unknown;
  try {
    value = JSON.parse(metadata);
  } catch {
    return undefined;
  }
  return connectionProfileSchema.safeParse(value).data;
}

export class ProfileStore {
  public constructor(
    public readonly database: DatabaseSync,
    private readonly credentials: CredentialService,
  ) {}

  public list(): readonly ConnectionProfile[] {
    return this.readProfiles().profiles;
  }

  public readProfiles() {
    const profiles: ConnectionProfile[] = [];
    let hasUnsupportedProfiles = false;
    for (const row of this.database.prepare('SELECT metadata FROM profiles ORDER BY id').all()) {
      const profile = readStoredProfile(String(row.metadata));
      if (profile) profiles.push(profile);
      else hasUnsupportedProfiles = true;
    }
    profiles.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }),
    );
    return { profiles, hasUnsupportedProfiles };
  }

  private editableMetadata(id: string): string | undefined {
    const row = this.database.prepare('SELECT metadata FROM profiles WHERE id = ?').get(id);
    if (!row) return undefined;
    const metadata = String(row.metadata);
    if (!readStoredProfile(metadata))
      throw new ApplicationError(applicationErrorCodes.providerUnsupported);
    return metadata;
  }

  public save(profile: ConnectionProfile, secret?: string): ConnectionProfile {
    let validated = connectionProfileSchema.parse(profile);
    const ciphertext = secret === undefined ? undefined : this.credentials.encrypt(secret);
    const secretId = randomUUID();
    if (ciphertext !== undefined) {
      const reference = { id: secretId, storage: 'safe-storage' as const };
      validated = withProfileSecretReference(validated, reference);
    }
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.editableMetadata(validated.id);
      this.database
        .prepare(
          'INSERT INTO profiles (id, metadata) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata',
        )
        .run(validated.id, JSON.stringify(validated));
      const references = [profileSecretReference(validated)?.id];
      for (const reference of references) {
        if (reference === undefined || (ciphertext !== undefined && reference === secretId))
          continue;
        const owner = this.database
          .prepare('SELECT profile_id FROM credentials WHERE id = ?')
          .get(reference);
        if (owner !== undefined && owner.profile_id !== validated.id)
          throw new ApplicationError(applicationErrorCodes.credentialRequired);
      }
      for (const row of this.database
        .prepare('SELECT id FROM credentials WHERE profile_id = ?')
        .all(validated.id)) {
        if (!references.includes(String(row.id)))
          this.database.prepare('DELETE FROM credentials WHERE id = ?').run(String(row.id));
      }
      if (ciphertext !== undefined)
        this.database
          .prepare('INSERT INTO credentials VALUES (?, ?, ?)')
          .run(secretId, validated.id, ciphertext);
      this.database.exec('COMMIT');
      return validated;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  public replaceCredential(profileId: string, credentialId: string, value: string): void {
    const profile = this.list().find((item) => item.id === profileId);
    const reference = profile ? profileSecretReference(profile) : undefined;
    if (reference?.id !== credentialId)
      throw new ApplicationError(applicationErrorCodes.credentialRequired);
    const owner = this.database
      .prepare('SELECT profile_id FROM credentials WHERE id = ?')
      .get(credentialId);
    if (owner !== undefined && owner.profile_id !== profileId)
      throw new ApplicationError(applicationErrorCodes.credentialRequired);
    const ciphertext = this.credentials.encrypt(value);
    this.database
      .prepare(
        'INSERT INTO credentials (id, profile_id, ciphertext) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET ciphertext=excluded.ciphertext',
      )
      .run(credentialId, profileId, ciphertext);
  }

  public delete(id: string): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.editableMetadata(id);
      this.deleteRows(id);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private deleteRows(id: string) {
    this.database.prepare('DELETE FROM profiles WHERE id = ?').run(id);
    this.database
      .prepare('DELETE FROM settings WHERE key IN (?, ?)')
      .run(`group:${id}`, `recent:${id}`);
  }

  public createRollbackPoint(id: string): () => void {
    const metadata = this.editableMetadata(id);
    const credentials = this.database
      .prepare('SELECT id, ciphertext FROM credentials WHERE profile_id = ?')
      .all(id)
      .map((row) => {
        if (!(row.ciphertext instanceof Uint8Array))
          throw new ApplicationError(applicationErrorCodes.credentialRequired);
        return { id: String(row.id), ciphertext: Buffer.from(row.ciphertext) };
      });
    const group = this.getSetting(`group:${id}`);
    return () => {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        this.editableMetadata(id);
        if (metadata === undefined) this.deleteRows(id);
        else {
          this.database
            .prepare(
              'INSERT INTO profiles (id, metadata) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata',
            )
            .run(id, metadata);
          const originalIds = credentials.map((entry) => String(entry.id));
          for (const row of this.database
            .prepare('SELECT id FROM credentials WHERE profile_id = ?')
            .all(id)) {
            if (!originalIds.includes(String(row.id)))
              this.database.prepare('DELETE FROM credentials WHERE id = ?').run(String(row.id));
          }
          for (const entry of credentials)
            this.database
              .prepare(
                'INSERT INTO credentials (id, profile_id, ciphertext) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING',
              )
              .run(entry.id, id, entry.ciphertext);
          if (group === undefined)
            this.database.prepare('DELETE FROM settings WHERE key = ?').run(`group:${id}`);
          else this.setSetting(`group:${id}`, group);
        }
        this.database.exec('COMMIT');
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
    };
  }
  public getSetting(key: string): string | undefined {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row === undefined ? undefined : String(row.value);
  }
  public folders(profiles = this.list()): string[] {
    const stored = JSON.parse(this.getSetting('profile-folders') ?? '[]') as string[];
    return [
      ...new Set(
        [
          ...stored,
          ...profiles.map((profile) => this.getSetting(`group:${profile.id}`) ?? ''),
        ].filter(Boolean),
      ),
    ].sort((left, right) => left.localeCompare(right));
  }
  public addFolder(name: string): void {
    if (!name) return;
    const folders = this.folders();
    if (folders.some((folder) => folder.toLocaleLowerCase() === name.toLocaleLowerCase())) return;
    if (folders.length >= 1000) throw new ApplicationError(applicationErrorCodes.invalidIpcPayload);
    this.setSetting('profile-folders', JSON.stringify([...folders, name]));
  }
  public setSetting(key: string, value: string): void {
    this.database
      .prepare(
        'INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, value);
  }
  public getHostKey(host: string, port: number): string | undefined {
    const row = this.database
      .prepare('SELECT fingerprint FROM trusted_hosts WHERE host = ? AND port = ?')
      .get(host.toLowerCase(), port);
    return row === undefined ? undefined : String(row.fingerprint);
  }
  public trustHost(host: string, port: number, fingerprint: string): void {
    this.database
      .prepare('INSERT INTO trusted_hosts VALUES (?, ?, ?) ON CONFLICT(host, port) DO NOTHING')
      .run(host.toLowerCase(), port, fingerprint);
  }
}
