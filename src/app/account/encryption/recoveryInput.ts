import { ClientPrefix, MatrixError, Method, type MatrixClient } from 'matrix-js-sdk';
import { decodeRecoveryKey, deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api';
import { isRecord } from '../../lib/isRecord';
import {
  PBKDF2_BITS,
  validateSecretStorageKeyDescription,
  validateSecretStoragePassphrase,
  verifySecretStorageKey,
} from '../../matrix/client/secretStorageKeyValidation';

/** `m.secret_storage.key.*` passphrase info (PBKDF2 settings). */
export type SecretStoragePassphraseContent = {
  algorithm: string;
  iterations: number;
  salt: string;
  /** Length of the derived key; the spec default is 256. */
  bits?: number;
};

/**
 * The content of an `m.secret_storage.key.<id>` account data event (spec: "Key storage"). Every
 * field is optional because the event comes from the server unchecked.
 */
export type SecretStorageKeyContent = {
  algorithm?: string;
  name?: string;
  iv?: string;
  mac?: string;
  passphrase?: SecretStoragePassphraseContent;
};

// Thrown in English and translated when shown, so a retained error follows language changes.
export const INVALID_RECOVERY_INPUT = 'Invalid recovery password or key.';
export const UNTRUSTED_SECRET_STORAGE_KEY =
  'The server encryption key description cannot be verified.';

const fetchAccountData = async (
  http: MatrixClient['http'],
  userId: string,
  eventType: string
): Promise<unknown> => {
  try {
    return await http.authedRequest<unknown>(
      Method.Get,
      `/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(eventType)}`,
      undefined,
      undefined,
      { prefix: ClientPrefix.V3 }
    );
  } catch (error) {
    if (
      error instanceof MatrixError &&
      (error.httpStatus === 404 || error.errcode === 'M_NOT_FOUND')
    ) {
      return null;
    }
    throw error;
  }
};

/** Check which key the server currently uses for secret storage without relying on sync. */
export const assertVerifiedSecretStorageKey = async (
  client: Pick<MatrixClient, 'http' | 'getSafeUserId'>,
  keyId: string,
  secretStorageKey: Uint8Array
): Promise<void> => {
  const userId = client.getSafeUserId();
  const defaultKey = await fetchAccountData(client.http, userId, 'm.secret_storage.default_key');
  if (!isRecord(defaultKey) || defaultKey.key !== keyId) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
  const description = await fetchAccountData(client.http, userId, `m.secret_storage.key.${keyId}`);
  if (!(await verifySecretStorageKey(secretStorageKey, description))) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
};

/** A recovery key, or null when `text` is not one (any whitespace is allowed inside the key). */
const decodeKey = (text: string): Uint8Array | null => {
  try {
    return decodeRecoveryKey(text.replace(/\s/g, ''));
  } catch {
    return null;
  }
};

/**
 * Turns what a person typed into the secret storage key it stands for: a base58 recovery key, or
 * else the password the key's passphrase info derives it from (also when the text reads as a
 * recovery key that does not fit, since any text can be chosen as the password). The key is
 * checked against the validated key description; a key that does not match rejects with
 * `INVALID_RECOVERY_INPUT`, while untrusted settings reject with `UNTRUSTED_SECRET_STORAGE_KEY`.
 */
export const keyFromRecoveryInput = async (
  input: string,
  keyContent: unknown
): Promise<Uint8Array> => {
  const trimmed = input.trim();
  if (!trimmed) throw new Error(INVALID_RECOVERY_INPUT);
  if (!validateSecretStorageKeyDescription(keyContent)) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
  const decoded = decodeKey(trimmed);
  if (decoded && (await verifySecretStorageKey(decoded, keyContent))) return decoded;
  const { passphrase } = keyContent;
  if (passphrase !== undefined) {
    if (!validateSecretStoragePassphrase(passphrase)) {
      throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
    }
    const { salt, iterations } = passphrase;
    const derived = await deriveRecoveryKeyFromPassphrase(trimmed, salt, iterations, PBKDF2_BITS);
    if (await verifySecretStorageKey(derived, keyContent)) return derived;
  }
  throw new Error(INVALID_RECOVERY_INPUT);
};
