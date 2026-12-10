import type { MailruConnectionProfile } from '@shared/models/connection-profile';
import { WebDavConnection } from '../webdav/webdav-connection';

export class MailruConnection extends WebDavConnection<MailruConnectionProfile> {}
