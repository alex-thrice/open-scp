import { describe, expect, it } from 'vitest';
import {
  exportWebProfiles,
  mergeWebProfiles,
  parseDesktopProfiles,
  parseDesktopSettings,
} from './profiles';

const profile = {
  id: null,
  name: 'Reports',
  host: 'sftp.example.test',
  port: 2222,
  username: 'reader',
  initialDirectory: '/reports',
  timeout: 20000,
  keepalive: 10000,
  authMode: 'private-key',
  privateKeyPath: '/home/reader/.ssh/id_ed25519',
};

describe('OpenSCP browser import', () => {
  it('round-trips editable profiles without carrying over credentials, paths or internal IDs', () => {
    const input = JSON.stringify({
      version: 1,
      profiles: [{ kind: 'sftp', group: 'Work', profile }],
    });
    const { profiles } = parseDesktopProfiles(input);
    const first = profiles[0];
    if (!first || first.kind !== 'sftp') throw new Error('Expected an SFTP profile');
    const output = exportWebProfiles(profiles, ['Work', 'Empty']);
    expect(output).not.toContain(profile.privateKeyPath);
    expect(output).not.toContain(first.id);
    const imported = parseDesktopProfiles(output);
    expect(imported.folders).toEqual(['Work', 'Empty']);
    expect(imported.passwordRequired).toBe(0);
    expect(mergeWebProfiles(profiles, imported.profiles)).toEqual(profiles);
    expect(mergeWebProfiles(profiles, [{ ...first, port: 22 }])).toHaveLength(2);
  });
  it('round-trips five protocols and skips the four desktop-only providers in a mixed v1 archive', () => {
    const base = { id: null, name: 'Cloud', initialDirectory: '/', timeout: 20000 };
    const archive = {
      version: 1,
      folders: ['Work', 'Empty'],
      profiles: [
        { kind: 'sftp', group: 'work', profile },
        { kind: 'scp', group: 'Work', profile },
        {
          kind: 'ftp',
          group: 'Work',
          profile: { ...base, host: 'ftp.example.test', port: 21, username: 'reader' },
        },
        {
          kind: 'webdav',
          group: '',
          profile: {
            id: null,
            name: 'Documents',
            url: 'https://example.test/dav/',
            username: 'reader',
            authMode: 'browser',
            serverUrl: 'https://example.test/',
            initialDirectory: '/',
            timeout: 20000,
          },
        },
        {
          kind: 's3',
          group: '',
          profile: {
            id: null,
            name: 'Objects',
            region: 'us-east-1',
            endpoint: 'https://s3.example.test',
            bucket: 'files',
            initialPrefix: 'input/',
            accessKeyId: 'example',
            forcePathStyle: true,
          },
        },
        { kind: 'google', group: '', profile: { ...base, remote: 'google' } },
        { kind: 'icloud', group: '', profile: { ...base, remote: 'icloud' } },
        { kind: 'mailru', group: '', profile: { ...base, username: 'reader@example.test' } },
        { kind: 'yandex', group: '', profile: base },
      ],
    };
    const imported = parseDesktopProfiles(JSON.stringify(archive));
    expect(imported).toMatchObject({
      skipped: 4,
      passwordRequired: 3,
      folders: ['Work', 'Empty'],
    });
    expect(imported.profiles.map((item) => item.kind)).toEqual([
      'sftp',
      'scp',
      'ftp',
      'webdav',
      's3',
    ]);
    expect(imported.profiles[0]?.group).toBe('Work');
    const output = exportWebProfiles(imported.profiles, imported.folders);
    expect(output).not.toContain(profile.privateKeyPath);
    expect(output).not.toContain('serverUrl');
    const reimported = parseDesktopProfiles(output);
    expect(reimported.passwordRequired).toBe(0);
    expect(mergeWebProfiles(imported.profiles, reimported.profiles)).toEqual(imported.profiles);
  });

  it('rejects injected credentials before importing any profile', () => {
    const entry = { kind: 'sftp', group: '', profile };
    const profiles = [entry, { ...entry, profile: { ...profile, password: 'secret' } }];
    expect(() => parseDesktopProfiles(JSON.stringify({ version: 1, profiles }))).toThrow();
  });

  it('accepts only the selected desktop preferences and validates their values', () => {
    const appearance = { theme: 'system', density: 'compact', showHidden: false };
    const settings = { format: 'openscp-web-settings', version: 1, language: 'ru', appearance };
    expect(parseDesktopSettings(JSON.stringify(settings))).toEqual({ language: 'ru', appearance });
    expect(() => parseDesktopSettings(JSON.stringify({ ...settings, language: 'xx' }))).toThrow();
    expect(() => parseDesktopSettings(JSON.stringify({ ...settings, token: 'secret' }))).toThrow();
  });
});
