// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/main/persistence/database';
import { ProfileStore } from '../../src/main/persistence/profile-store';
import { exportProfiles, importProfiles } from '../../src/main/persistence/profile-library';
import { CredentialService } from '../../src/main/security/credential-service';
import { WorkspaceService } from '../../src/main/sessions/workspace-service';
import { workspaceRequestSchema, workspaceResultSchema } from '../../src/shared/ipc/workspace';
import type { WebDavProfileDraft } from '../../src/shared/models/webdav-profile';
import {
  fixtureMailruPassword as password,
  fixtureMailruUsername as username,
  startWebDavFixture,
  type WebDavFixture,
} from '../fixtures/webdav-fixture';

const serverUrl = 'https://cloud.example.test/office';
const davRoot = '/office/remote.php/dav/files/u1042';
const url = serverUrl + '/remote.php/dav/files/u1042/';

describe('WebDAV workspace', () => {
  let fixture: WebDavFixture;
  let service: WorkspaceService;
  let store: ProfileStore;
  let credentials: CredentialService;
  let draft: WebDavProfileDraft;
  beforeEach(async () => {
    const database = openDatabase(':memory:');
    credentials = new CredentialService(database, {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value).reverse(),
      decryptString: (value) => Buffer.from(value).reverse().toString(),
    });
    store = new ProfileStore(database, credentials);
    fixture = await startWebDavFixture();
    fixture.entries.set(davRoot, { kind: 'directory', content: Buffer.alloc(0) });
    service = new WorkspaceService(
      store,
      credentials,
      async () => [],
      async () => null,
      undefined,
      undefined,
      {
        webdavFixtureEndpoint: fixture.endpoint,
        webdavLogin: async () => ({ url, username, password }),
      },
    );
    draft = {
      id: randomUUID(),
      name: 'Work',
      url,
      username,
      authMode: 'password',
      initialDirectory: '/',
      timeout: 1000,
    };
  });
  afterEach(async () => {
    service.dispose();
    store.database.close();
    await fixture.close();
  });

  it('connects a password profile, lists a scoped DAV folder and preserves credentials on a failed edit', async () => {
    const saved = await service.execute({
      action: 'save-webdav-profile',
      profile: draft,
      password,
    });
    const profileId = saved.savedProfileId;
    if (!profileId) throw new Error('Expected saved profile');
    expect(workspaceResultSchema.safeParse(saved).success).toBe(true);
    expect((await service.execute({ action: 'test-profile', profileId })).connectionTest).toEqual({
      status: 'success',
    });
    await service.execute({ action: 'connect', workspaceId: 'one', profileId });
    await service.execute({ action: 'mkdir', workspaceId: 'one', path: '/Документы' });
    const result = await service.execute({ action: 'list', workspaceId: 'one', path: '/' });
    expect(result.listing?.entries[0]?.path).toBe('/Документы');
    await expect(
      service.execute({
        action: 'save-webdav-profile',
        profile: { ...draft, url: 'https://elsewhere.test/' },
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' });
    await expect(
      service.execute({ action: 'save-webdav-profile', profile: draft, password: 'rejected' }),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    const previous = store.list()[0];
    if (previous?.kind !== 'webdav') throw new Error('Missing profile');
    expect(previous.url).toBe(url);
    expect(credentials.read(previous.authentication.secret.id)).toBe(password);
  });

  it('prevents a folder from being copied into itself through two URLs for the same account', async () => {
    fixture.overrides.set('PROPFIND /office', { status: 405 });
    fixture.overrides.set('GET /office/ocs/v1.php/cloud/user', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ocs: { meta: { status: 'ok' }, data: { id: 'u1042' } } }),
    });
    for (const [workspaceId, address] of [
      ['site', serverUrl],
      ['dav', url],
    ] as const) {
      const { savedProfileId } = await service.execute({
        action: 'save-webdav-profile',
        profile: { ...draft, id: null, url: address },
        password,
      });
      if (!savedProfileId) throw new Error('Expected saved profile');
      await service.execute({ action: 'connect', workspaceId, profileId: savedProfileId });
    }
    await service.execute({ action: 'mkdir', workspaceId: 'site', path: '/shared' });
    await expect(
      service.execute({
        action: 'remote-transfer',
        workspaceId: 'site',
        destinationWorkspaceId: 'dav',
        sourcePath: '/shared',
        destinationDirectory: '/shared',
        conflictPolicy: 'fail',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_CONFLICT' });
    expect(service.snapshot().transfers).toHaveLength(0);
  });

  it('binds browser credentials to one profile and DAV URL and exports metadata only', async () => {
    draft = { ...draft, authMode: 'browser', serverUrl };
    const result = await service.execute({
      action: 'webdav-login',
      profileId: draft.id,
      serverUrl,
      requestId: randomUUID(),
    });
    expect(JSON.stringify(result)).not.toContain(password);
    if (!result.webdavLogin) throw new Error('Expected browser login');
    const webdavCredentialId = result.webdavLogin.credentialId;
    for (const change of [
      { id: randomUUID() },
      { url: 'https://other.example.test/' },
      { username: 'other' },
      { serverUrl: 'https://other.example.test/' },
    ]) {
      await expect(
        service.execute({
          action: 'save-webdav-profile',
          profile: { ...draft, ...change },
          webdavCredentialId,
        }),
      ).rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' });
    }
    const saved = await service.execute({
      action: 'save-webdav-profile',
      profile: draft,
      webdavCredentialId,
    });
    expect(workspaceResultSchema.safeParse(saved).success).toBe(true);
    await expect(
      service.execute({ action: 'save-webdav-profile', profile: draft, webdavCredentialId }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' });
    await service.execute({
      action: 'connect',
      workspaceId: 'one',
      profileId: saved.savedProfileId ?? '',
    });
    const archive = exportProfiles(store);
    expect(archive).not.toContain(password);
    expect(archive).not.toContain('safe-storage');
    expect(importProfiles(store, archive)).toBe(1);
    const imported = store.list().find((p) => p.id !== draft.id);
    if (!imported) throw new Error('Expected imported profile');
    await expect(
      service.execute({ action: 'connect', workspaceId: 'two', profileId: imported.id }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' });
    expect(service.snapshot().sessions.find((s) => s.workspaceId === 'two')).toMatchObject({
      authorizationRequired: true,
      passwordRequired: false,
    });
  });

  it('discards a cancelled browser result and rejects unsafe endpoint metadata', async () => {
    draft = { ...draft, authMode: 'browser', serverUrl };
    const requestId = randomUUID();
    const result = await service.execute({
      action: 'webdav-login',
      profileId: draft.id,
      serverUrl,
      requestId,
    });
    await service.execute({ action: 'webdav-login-cancel', requestId });
    if (!result.webdavLogin) throw new Error('Expected browser login');
    await expect(
      service.execute({
        action: 'save-webdav-profile',
        profile: draft,
        webdavCredentialId: result.webdavLogin.credentialId,
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' });
    for (const unsafe of [
      'http://example.test/',
      'https://u:pass@example.test/',
      'https://example.test/dav?token=abc',
      'https://example.test/dav/%2e%2e/',
      'https://example.test/dav/x%2fy',
    ]) {
      expect(
        workspaceRequestSchema.safeParse({
          action: 'save-webdav-profile',
          profile: { ...draft, url: unsafe },
        }).success,
      ).toBe(false);
    }
  });
});
