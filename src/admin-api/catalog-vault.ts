import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  catalogCredentialSecretSchema,
  type CatalogCredentialSecret,
} from '../shared/admin-catalog';

export interface SecretEnvelope {
  keyId: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface SecretContext {
  id: string;
  kind: CatalogCredentialSecret['kind'];
  version: number;
}

export interface CatalogVault {
  seal(context: SecretContext, secret: CatalogCredentialSecret): SecretEnvelope;
  open(context: SecretContext, envelope: SecretEnvelope): CatalogCredentialSecret;
}

const keyIdPattern = /^[A-Za-z0-9._-]{1,64}$/u;

const decode = (value: string, length?: number): Buffer => {
  const decoded = Buffer.from(value, 'base64url');
  if (
    (length !== undefined && decoded.length !== length) ||
    decoded.toString('base64url') !== value
  ) {
    throw new Error('Invalid vault data');
  }
  return decoded;
};

const contextBytes = (context: SecretContext, keyId: string) =>
  Buffer.from(
    JSON.stringify([
      'openscp-admin:credentials:v1',
      context.id,
      context.kind,
      context.version,
      keyId,
    ]),
  );

export const createCatalogVault = (
  keysJson: string | undefined,
  activeKeyId: string | undefined,
): CatalogVault | undefined => {
  if (keysJson === undefined && activeKeyId === undefined) return undefined;
  const keys = new Map<string, Buffer>();
  let activeKey: Buffer;
  try {
    if (!activeKeyId || !keyIdPattern.test(activeKeyId) || !keysJson || keysJson.length > 4096) {
      throw new Error();
    }
    const value: unknown = JSON.parse(keysJson);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const entries = Object.entries(value);
    if (entries.length === 0 || entries.length > 16) throw new Error();
    for (const [keyId, key] of entries) {
      if (!keyIdPattern.test(keyId) || typeof key !== 'string' || key.length !== 43)
        throw new Error();
      keys.set(keyId, decode(key, 32));
    }
    const selectedKey = keys.get(activeKeyId);
    if (!selectedKey) throw new Error();
    activeKey = selectedKey;
  } catch {
    throw new Error('Invalid Admin credential vault configuration');
  }

  return {
    seal(context, secret) {
      if (secret.kind !== context.kind) throw new Error('Invalid vault data');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', activeKey, iv);
      cipher.setAAD(contextBytes(context, activeKeyId));
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(secret), 'utf8'),
        cipher.final(),
      ]);
      return {
        keyId: activeKeyId,
        iv: iv.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'),
        ciphertext: ciphertext.toString('base64url'),
      };
    },

    open(context, { keyId, iv, tag, ciphertext }) {
      try {
        const key = keys.get(keyId);
        if (!key || !ciphertext || ciphertext.length > 524288) throw new Error();
        const decipher = createDecipheriv('aes-256-gcm', key, decode(iv, 12));
        decipher.setAuthTag(decode(tag, 16));
        decipher.setAAD(contextBytes(context, keyId));
        const plaintext = Buffer.concat([decipher.update(decode(ciphertext)), decipher.final()]);
        const secret = catalogCredentialSecretSchema.parse(JSON.parse(plaintext.toString('utf8')));
        if (secret.kind !== context.kind) throw new Error();
        return secret;
      } catch {
        throw new Error('Credential secret is unavailable');
      }
    },
  };
};
