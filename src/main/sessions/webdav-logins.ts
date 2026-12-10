import { randomUUID } from 'node:crypto';
import { applicationErrorCodes } from '@shared/errors/application-error';
import type { WebDavProfileDraft } from '@shared/models/webdav-profile';
import { ApplicationError } from '../ipc/application-error';

interface LoginCredentials {
  url: string;
  username: string;
  password: string;
}
export type BrowserLogin = (serverUrl: string, signal: AbortSignal) => Promise<LoginCredentials>;

interface LoginAttempt {
  readonly serverUrl: string;
  readonly profileId: string | null;
  readonly controller: AbortController;
  credential?: LoginCredentials & { id: string };
  expiry?: NodeJS.Timeout;
}

export class WebDavLogins {
  private readonly attempts = new Map<string, LoginAttempt>();

  public async start(
    requestId: string,
    profileId: string | null,
    serverUrl: string,
    login: BrowserLogin,
  ) {
    if (this.attempts.has(requestId) || this.attempts.size >= 16)
      throw new ApplicationError(applicationErrorCodes.providerConflict);
    const attempt: LoginAttempt = { profileId, serverUrl, controller: new AbortController() };
    this.attempts.set(requestId, attempt);
    try {
      const credential = await login(serverUrl, attempt.controller.signal);
      if (attempt.controller.signal.aborted)
        throw new ApplicationError(applicationErrorCodes.providerCancelled);
      const credentialId = randomUUID();
      attempt.credential = { ...credential, id: credentialId };
      attempt.expiry = setTimeout(() => this.cancel(requestId), 10 * 60_000).unref();
      return { url: credential.url, username: credential.username, credentialId };
    } catch (error) {
      if (this.attempts.get(requestId) === attempt) this.cancel(requestId);
      throw error;
    }
  }

  public credential(id: string, draft: WebDavProfileDraft) {
    for (const [requestId, attempt] of this.attempts) {
      const credential = attempt.credential;
      if (
        credential?.id === id &&
        attempt.profileId === draft.id &&
        attempt.serverUrl === draft.serverUrl &&
        credential.url === draft.url &&
        credential.username === draft.username &&
        draft.authMode === 'browser'
      )
        return { requestId, password: credential.password, signal: attempt.controller.signal };
    }
    throw new ApplicationError(applicationErrorCodes.credentialRequired);
  }

  public cancel(requestId: string) {
    const attempt = this.attempts.get(requestId);
    if (!attempt) return;
    this.attempts.delete(requestId);
    clearTimeout(attempt.expiry);
    attempt.controller.abort();
  }

  public dispose() {
    for (const id of this.attempts.keys()) this.cancel(id);
  }
}
