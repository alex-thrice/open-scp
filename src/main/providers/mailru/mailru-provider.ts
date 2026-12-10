import type { MailruConnectionProfile } from '@shared/models/connection-profile';
import { WebDavProvider } from '../webdav/webdav-provider';

export class MailruProvider extends WebDavProvider<MailruConnectionProfile> {}
