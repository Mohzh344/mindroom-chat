// @ts-check
import { SECRET_STORAGE_KEY_BYTES, verifySecretStorageKey } from './secretStorageKeyValidation';

/**
 * In-memory cache of secret storage (4S) private keys for the running session, so entering a
 * recovery key once unlocks every secret the crypto stack asks for. The cache is never
 * persisted; logout and account switches clear it with `clearSecretStorageKeys`.
 */

/** @type {Map<string, Uint8Array>} */
const privateKeys = new Map();

/**
 * Remembers the private key for a secret storage key ID.
 * @param {string} keyId
 * @param {Uint8Array} privateKey
 */
export function storePrivateKey(keyId, privateKey) {
  if (!(privateKey instanceof Uint8Array) || privateKey.byteLength !== SECRET_STORAGE_KEY_BYTES)
    throw new Error('Secret storage key must be a 32-byte Uint8Array');
  privateKeys.set(keyId, privateKey);
}

/** Forgets every cached key: call at an account boundary (logout, switch, cache clear). */
export function clearSecretStorageKeys() {
  privateKeys.clear();
}

/**
 * Crypto callbacks for `createClient`: answers secret storage key requests from the cache and
 * caches keys the crypto stack creates or derives. No cached key resolves `undefined`, which the
 * SDK treats as "no key".
 */
export const cryptoCallbacks = {
  /**
   * @param {{ keys: Record<string, unknown> }} request the key IDs the secret may be read with
   * @returns {Promise<[string, Uint8Array] | undefined>}
   */
  async getSecretStorageKey({ keys }) {
    for (const [keyId, keyInfo] of Object.entries(keys)) {
      const privateKey = privateKeys.get(keyId);
      if (
        privateKey &&
        (await verifySecretStorageKey(privateKey, keyInfo)) &&
        // The cache may have been cleared or replaced during verification.
        privateKeys.get(keyId) === privateKey
      ) {
        return [keyId, privateKey];
      }
    }
    return undefined;
  },
  /**
   * @param {string} keyId
   * @param {unknown} _keyInfo
   * @param {Uint8Array} privateKey
   */
  cacheSecretStorageKey(keyId, _keyInfo, privateKey) {
    storePrivateKey(keyId, privateKey);
  },
};
