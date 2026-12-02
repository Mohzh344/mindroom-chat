import { beforeEach, describe, expect, it } from 'vitest';
import { trimTrailingEquals } from 'matrix-js-sdk/lib/secret-storage';
import { clearSecretStorageKeys, cryptoCallbacks, storePrivateKey } from './secretStorageKeys';
import { describeSecretStorageKey, RECOVERY_KEY } from './secretStorageKeys.test.shared';

describe('secret storage key cache', () => {
  beforeEach(() => {
    clearSecretStorageKeys();
  });

  it.each([1, 31, 33])('refuses a %i-byte key through either cache entry point', (length) => {
    const key = new Uint8Array(length);
    const message = 'Secret storage key must be a 32-byte Uint8Array';
    expect(() => storePrivateKey('key1', key)).toThrow(message);
    expect(() => cryptoCallbacks.cacheSecretStorageKey('key1', {}, key)).toThrow(message);
  });

  it('skips cached keys whose supplied description is missing or fails its MAC', async () => {
    const description = await describeSecretStorageKey();
    storePrivateKey('missingMac', RECOVERY_KEY);
    storePrivateKey('wrongKey', new Uint8Array(32));
    const keys = { missingMac: { ...description, mac: undefined }, wrongKey: description };
    await expect(cryptoCallbacks.getSecretStorageKey({ keys })).resolves.toBeUndefined();

    cryptoCallbacks.cacheSecretStorageKey('matchingKey', description, RECOVERY_KEY);
    const matchingKey = {
      ...description,
      iv: trimTrailingEquals(description.iv),
      mac: trimTrailingEquals(description.mac),
    };
    await expect(
      cryptoCallbacks.getSecretStorageKey({ keys: { ...keys, matchingKey } })
    ).resolves.toEqual(['matchingKey', RECOVERY_KEY]);
  });

  it('does not return private key material after an account boundary clears it', async () => {
    const description = await describeSecretStorageKey();
    const request = { keys: { 'shared-key-id': description } };
    storePrivateKey('shared-key-id', RECOVERY_KEY);
    await expect(cryptoCallbacks.getSecretStorageKey(request)).resolves.toEqual([
      'shared-key-id',
      RECOVERY_KEY,
    ]);

    const pending = cryptoCallbacks.getSecretStorageKey(request);
    clearSecretStorageKeys();

    await expect(pending).resolves.toBeUndefined();
    await expect(cryptoCallbacks.getSecretStorageKey(request)).resolves.toBeUndefined();
  });
});
