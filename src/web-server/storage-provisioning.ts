import { createHmac } from 'node:crypto';
import type { Identity } from './keycloak';

export interface StorageProvisioning {
  storageScope: string;
  storageKey: string;
}

export const createStorageProvisioning = (master: string) => {
  const key = Buffer.from(master, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== master) {
    throw new Error('Invalid Web storage secret');
  }
  return (identity: Identity): StorageProvisioning => {
    const principal = JSON.stringify([identity.issuer, identity.subject]);
    return {
      storageScope: createHmac('sha256', key)
        .update('openscp:web:storage:scope:v1\0')
        .update(principal)
        .digest('base64url'),
      storageKey: createHmac('sha256', key)
        .update('openscp:web:storage:key:v1\0')
        .update(principal)
        .digest('base64url'),
    };
  };
};
