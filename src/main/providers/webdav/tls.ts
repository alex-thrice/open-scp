import { getCACertificates } from 'node:tls';

export function webDavCertificateAuthorities(): string[] {
  return [...new Set([...getCACertificates('default'), ...getCACertificates('system')])];
}
