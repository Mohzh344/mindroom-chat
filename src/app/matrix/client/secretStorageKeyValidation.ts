import { decodeBase64 } from 'matrix-js-sdk/lib/base64';
import {
  calculateKeyCheck,
  SECRET_STORAGE_ALGORITHM_V1_AES,
  trimTrailingEquals,
} from 'matrix-js-sdk/lib/secret-storage';
import { isRecord } from '../../lib/isRecord';

export const SECRET_STORAGE_KEY_BYTES = 32;
const SECRET_STORAGE_IV_BYTES = 16;
const SECRET_STORAGE_MAC_BYTES = 32;
const PBKDF2_ALGORITHM = 'm.pbkdf2';
export const PBKDF2_BITS = 256;
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 10_000_000;
const MIN_PBKDF2_SALT_LENGTH = 8;

type ValidatedSecretStorageKeyDescription = {
  algorithm: typeof SECRET_STORAGE_ALGORITHM_V1_AES;
  iv: string;
  mac: string;
  passphrase?: unknown;
};

type ValidatedSecretStoragePassphrase = {
  algorithm: typeof PBKDF2_ALGORITHM;
  salt: string;
  iterations: number;
  bits?: typeof PBKDF2_BITS;
};

const isValidBase64Bytes = (value: unknown, expectedBytes: number): value is string => {
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(expectedBytes / 3) * 4 ||
    value.length % 4 === 1 ||
    (value.endsWith('=') && value.length % 4 !== 0) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return false;
  }
  try {
    return decodeBase64(value).byteLength === expectedBytes;
  } catch {
    return false;
  }
};

export const validateSecretStorageKeyDescription = (
  description: unknown
): description is ValidatedSecretStorageKeyDescription =>
  isRecord(description) &&
  description.algorithm === SECRET_STORAGE_ALGORITHM_V1_AES &&
  isValidBase64Bytes(description.iv, SECRET_STORAGE_IV_BYTES) &&
  isValidBase64Bytes(description.mac, SECRET_STORAGE_MAC_BYTES);

export const validateSecretStoragePassphrase = (
  passphrase: unknown
): passphrase is ValidatedSecretStoragePassphrase => {
  if (!isRecord(passphrase)) return false;
  const { algorithm, salt, iterations, bits } = passphrase;
  return (
    algorithm === PBKDF2_ALGORITHM &&
    typeof salt === 'string' &&
    salt.length >= MIN_PBKDF2_SALT_LENGTH &&
    salt.trim().length > 0 &&
    typeof iterations === 'number' &&
    Number.isSafeInteger(iterations) &&
    iterations >= MIN_PBKDF2_ITERATIONS &&
    iterations <= MAX_PBKDF2_ITERATIONS &&
    (bits === undefined || bits === PBKDF2_BITS)
  );
};

export const verifySecretStorageKey = async (
  key: Uint8Array,
  description: unknown
): Promise<boolean> => {
  if (
    !(key instanceof Uint8Array) ||
    key.byteLength !== SECRET_STORAGE_KEY_BYTES ||
    !validateSecretStorageKeyDescription(description)
  ) {
    return false;
  }
  const { mac } = await calculateKeyCheck(new Uint8Array(key), description.iv);
  return trimTrailingEquals(description.mac) === trimTrailingEquals(mac);
};
