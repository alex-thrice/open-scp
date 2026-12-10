import { isSshProfile, type ConnectionProfile, type SecretReference } from './connection-profile';

export const profileSecretReference = (profile: ConnectionProfile): SecretReference | undefined => {
  if (profile.kind === 'icloud' || profile.kind === 'google') return undefined;
  if (profile.kind === 's3') return profile.secret;
  if (profile.kind === 'yandex' || profile.kind === 'webdav') return profile.authentication.secret;
  const authentication = profile.authentication;
  if (authentication.method === 'password') return authentication.secret;
  return authentication.method === 'private-key' ? authentication.passphrase : undefined;
};

export const withProfileSecretReference = (
  profile: ConnectionProfile,
  reference: SecretReference,
): ConnectionProfile => {
  if (profile.kind === 'icloud' || profile.kind === 'google') return profile;
  if (profile.kind === 's3') return { ...profile, secret: reference };
  if (profile.kind === 'webdav')
    return { ...profile, authentication: { ...profile.authentication, secret: reference } };
  if (profile.kind === 'yandex')
    return { ...profile, authentication: { method: 'oauth', secret: reference } };
  if (isSshProfile(profile) && profile.authentication.method === 'private-key')
    return { ...profile, authentication: { ...profile.authentication, passphrase: reference } };
  if (profile.authentication.method === 'password')
    return { ...profile, authentication: { method: 'password', secret: reference } };
  return profile;
};
