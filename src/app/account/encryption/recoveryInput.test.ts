import { beforeAll, describe, expect, it } from 'vitest';
import { MatrixError } from 'matrix-js-sdk';
import { deriveRecoveryKeyFromPassphrase, encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api';
import {
  describeSecretStorageKey,
  makeSecretStorageHttp,
  RECOVERY_KEY,
} from '../../matrix/client/secretStorageKeys.test.shared';
import {
  INVALID_RECOVERY_INPUT,
  UNTRUSTED_SECRET_STORAGE_KEY,
  assertVerifiedSecretStorageKey,
  keyFromRecoveryInput,
} from './recoveryInput';

const encoded = encodeRecoveryKey(RECOVERY_KEY) ?? '';
const password = 'correct horse battery';
const passphrase = { algorithm: 'm.pbkdf2', salt: 'test recovery salt', iterations: 100_000 };

const derive = (input: string) =>
  deriveRecoveryKeyFromPassphrase(input, passphrase.salt, passphrase.iterations);

let description: Awaited<ReturnType<typeof describeSecretStorageKey>>;
let derived: Uint8Array<ArrayBuffer>;
let derivedDescription: typeof description;
beforeAll(async () => {
  description = await describeSecretStorageKey();
  derived = await derive(password);
  derivedDescription = await describeSecretStorageKey(derived);
});

describe('assertVerifiedSecretStorageKey', () => {
  it.each([
    ['default key', new MatrixError({}, 404)],
    ['key description', new MatrixError({ errcode: 'M_NOT_FOUND' })],
  ] as const)('refuses a missing %s', async (resource, failure) => {
    const client = makeSecretStorageHttp();
    const request = client.http.authedRequest;
    if (resource === 'key description') request.mockResolvedValueOnce({ key: 'key1' });
    request.mockRejectedValueOnce(failure);

    await expect(
      assertVerifiedSecretStorageKey(client as never, 'key1', RECOVERY_KEY)
    ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
  });

  it('preserves other HTTP failures from account data reads', async () => {
    const client = makeSecretStorageHttp();
    const failure = new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429);
    client.http.authedRequest.mockRejectedValueOnce(failure);

    await expect(
      assertVerifiedSecretStorageKey(client as never, 'key1', RECOVERY_KEY)
    ).rejects.toBe(failure);
  });
});

describe('keyFromRecoveryInput', () => {
  it('decodes a recovery key with whitespace and no passphrase block', async () => {
    const typed = `  ${encoded.replace(/(.{4})/g, '$1 \n ')}  `;
    await expect(keyFromRecoveryInput(typed, description)).resolves.toEqual(RECOVERY_KEY);
  });

  it('derives a 256-bit key from the trimmed password and verifies its MAC', async () => {
    const keyContent = { ...derivedDescription, passphrase };
    await expect(keyFromRecoveryInput(`  ${password}  `, keyContent)).resolves.toEqual(
      derived
    );
    await expect(keyFromRecoveryInput('wrong password', keyContent)).rejects.toThrow(
      INVALID_RECOVERY_INPUT
    );
  });

  it('derives the key from a password that reads as another recovery key', async () => {
    const passwordKey = await derive(encoded);
    const keyContent = { ...(await describeSecretStorageKey(passwordKey)), passphrase };
    await expect(keyFromRecoveryInput(encoded, keyContent)).resolves.toEqual(passwordKey);
  });

  it.each([' \n ', password, encodeRecoveryKey(new Uint8Array(32)) ?? ''])(
    'rejects invalid input for a key-only description: %j',
    async (input) => {
      await expect(keyFromRecoveryInput(input, description)).rejects.toThrow(
        INVALID_RECOVERY_INPUT
      );
    }
  );

  it('rejects a MAC-less description with a one-byte, one-iteration passphrase', async () => {
    await expect(
      keyFromRecoveryInput(password, {
        ...description,
        mac: undefined,
        passphrase: { ...passphrase, iterations: 1, bits: 8 },
      })
    ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
  });

  it.each([
    { algorithm: undefined },
    { algorithm: 'm.unknown' },
    { iv: undefined },
    { iv: 'AA==' },
    { iv: 'invalid-base64' },
    { iv: 'AAAAAAAAAAAAAAAAAAAAAA\n' },
    { mac: undefined },
    { mac: '' },
    { mac: 'AA==' },
  ])('rejects an invalid key description even for base58 input: %j', async (invalid) => {
    await expect(
      keyFromRecoveryInput(encoded, { ...description, ...invalid })
    ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
  });

  it.each([
    { algorithm: 'unknown' },
    { salt: undefined },
    { salt: 'short' },
    { salt: '        ' },
    { bits: 8 },
    { bits: 0 },
    { bits: 128 },
    { bits: null },
    { bits: '256' },
    { iterations: 1 },
    { iterations: 99_999 },
    { iterations: 20_000_000 },
    { iterations: 100_000.5 },
  ])('rejects unsafe passphrase settings despite a valid MAC: %j', async (invalid) => {
    const keyContent = { ...derivedDescription, passphrase: { ...passphrase, ...invalid } };
    await expect(keyFromRecoveryInput(password, keyContent)).rejects.toThrow(
      UNTRUSTED_SECRET_STORAGE_KEY
    );
  });
});
