import type { MatrixClient, UIAuthCallback } from 'matrix-js-sdk';
import { CrossSigningKeyMismatchError } from 'matrix-js-sdk/lib/rust-crypto/CrossSigningIdentity';
import { storePrivateKey } from '../../matrix/client/secretStorageKeys';
import { assertVerifiedSecretStorageKey } from './recoveryInput';
import {
  CRYPTO_NOT_FOUND,
  loadBackupKeyFromSecretStorage,
  refreshOwnIdentity,
} from './unlockWithRecoveryKey';

/**
 * Whether unlocking failed because secret storage holds another identity than the account's.
 * A reset writes its new cross-signing keys into secret storage before it publishes them, so a
 * publish that never happened (its account password prompt closed, the server refusing it)
 * leaves the recovery password opening keys nobody knows.
 */
export const isCrossSigningMismatch = (error: unknown): boolean =>
  error instanceof CrossSigningKeyMismatchError;

/**
 * Gives the account a new identity in place of the one secret storage holds and the server never
 * published, keeping what still works: the secret storage key (the recovery password stays) and
 * the key backup, whose decryption key does not depend on the identity. The backup key is loaded
 * first, so the backup stays readable and in use once the new identity is published. Other
 * sessions of the account have to verify again afterwards.
 */
export async function repairCrossSigning(
  client: Pick<MatrixClient, 'getCrypto' | 'http' | 'getSafeUserId'>,
  keyId: string,
  secretStorageKey: Uint8Array,
  authUploadDeviceSigningKeys: UIAuthCallback<void>
): Promise<void> {
  const crypto = client.getCrypto();
  if (!crypto) throw new Error(CRYPTO_NOT_FOUND);
  await assertVerifiedSecretStorageKey(client, keyId, secretStorageKey);
  storePrivateKey(keyId, secretStorageKey);
  // An account without a backup, or a backup key that no longer matches, has none to keep.
  await loadBackupKeyFromSecretStorage(crypto);
  // The new keys are written under the cached secret storage key, then published. A publish that
  // fails leaves this session holding them, so the server's identity is asked for again.
  try {
    await crypto.bootstrapCrossSigning({ setupNewCrossSigning: true, authUploadDeviceSigningKeys });
  } catch (error) {
    await refreshOwnIdentity(client);
    throw error;
  }
  await crypto.checkKeyBackupAndEnable();
}
