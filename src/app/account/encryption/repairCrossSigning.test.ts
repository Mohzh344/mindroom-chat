import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixError, TokenRefreshError, TokenRefreshLogoutError } from 'matrix-js-sdk';
import {
  CrossSigningIdentity,
  CrossSigningKeyMismatchError,
} from 'matrix-js-sdk/lib/rust-crypto/CrossSigningIdentity';
import {
  DEFAULT_KEY_PATH,
  describeSecretStorageKey,
  KEY1_PATH,
  makeSecretStorageHttp,
  RECOVERY_KEY as KEY,
} from '../../matrix/client/secretStorageKeys.test.shared';
import { UNTRUSTED_SECRET_STORAGE_KEY } from './recoveryInput';
import { isCrossSigningMismatch, repairCrossSigning } from './repairCrossSigning';

const mocks = vi.hoisted(() => ({ storePrivateKey: vi.fn() }));
vi.mock('../../matrix/client/secretStorageKeys', () => ({
  storePrivateKey: mocks.storePrivateKey,
}));

/** The error the Rust crypto stack throws when secret storage holds another identity. */
const MISMATCH =
  "The public key of the imported private key doesn't match the public key that was uploaded to the server";

const makeCrypto = () => ({
  userHasCrossSigningKeys: vi.fn().mockResolvedValue(true),
  loadSessionBackupPrivateKeyFromSecretStorage: vi.fn().mockResolvedValue(undefined),
  bootstrapCrossSigning: vi.fn().mockResolvedValue(undefined),
  checkKeyBackupAndEnable: vi.fn().mockResolvedValue(null),
  bootstrapSecretStorage: vi.fn(),
  resetKeyBackup: vi.fn(),
});

const clientWith = (
  crypto: ReturnType<typeof makeCrypto> | undefined,
  server = makeSecretStorageHttp()
) =>
  ({
    getCrypto: () => crypto,
    ...server,
  }) as unknown as Parameters<typeof repairCrossSigning>[0];

const auth = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SDK cross-signing mismatch classification', () => {
  const makeIdentity = () => {
    const imported = { hasMaster: true, hasSelfSigning: true, hasUserSigning: true };
    const get = vi.fn().mockResolvedValue('stored key');
    const importCrossSigningKeys = vi.fn().mockResolvedValue(imported);
    const device = { verify: vi.fn().mockResolvedValue({}), free: vi.fn() };
    const makeOutgoingRequest = vi.fn().mockResolvedValue(undefined);
    const olmMachine = {
      crossSigningStatus: vi.fn().mockResolvedValue({
        hasMaster: false,
        hasSelfSigning: false,
        hasUserSigning: false,
      }),
      importCrossSigningKeys,
      getDevice: vi.fn().mockResolvedValue(device),
    };
    const identity = new CrossSigningIdentity(
      { debug: vi.fn() } as never,
      olmMachine as never,
      { makeOutgoingRequest } as never,
      { get } as never
    );
    return { identity, get, importCrossSigningKeys, makeOutgoingRequest };
  };

  it('marks a mismatch thrown by the local Rust import', async () => {
    const { identity, importCrossSigningKeys, makeOutgoingRequest } = makeIdentity();
    importCrossSigningKeys.mockRejectedValue(new Error(MISMATCH));

    const error = await identity.bootstrapCrossSigning({}).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(CrossSigningKeyMismatchError);
    expect(isCrossSigningMismatch(error)).toBe(true);
    expect(makeOutgoingRequest).not.toHaveBeenCalled();
  });

  it('passes through an unrelated local import error', async () => {
    const { identity, importCrossSigningKeys } = makeIdentity();
    const error = new Error('Could not import invalid key data');
    importCrossSigningKeys.mockRejectedValue(error);

    await expect(identity.bootstrapCrossSigning({})).rejects.toBe(error);
    expect(isCrossSigningMismatch(error)).toBe(false);
  });

  const serverError = new MatrixError({ error: MISMATCH }, 500);
  const forged = [serverError, new TokenRefreshError(serverError), new Error(MISMATCH)];

  it.each([...forged, new TokenRefreshLogoutError(serverError)])(
    'passes through %s from reading secret storage',
    async (error) => {
      const { identity, get, importCrossSigningKeys } = makeIdentity();
      get.mockRejectedValueOnce(error);

      await expect(identity.bootstrapCrossSigning({})).rejects.toBe(error);
      expect(importCrossSigningKeys).not.toHaveBeenCalled();
      expect(isCrossSigningMismatch(error)).toBe(false);
    }
  );

  it.each(forged)('passes through %s from uploading the device signature', async (error) => {
    const { identity, importCrossSigningKeys, makeOutgoingRequest } = makeIdentity();
    makeOutgoingRequest.mockRejectedValueOnce(error);

    await expect(identity.bootstrapCrossSigning({})).rejects.toBe(error);
    expect(importCrossSigningKeys).toHaveBeenCalledTimes(1);
    expect(isCrossSigningMismatch(error)).toBe(false);
  });
});

describe('repairCrossSigning', () => {
  it('keeps the backup key, then publishes a new identity under the same secret storage key', async () => {
    const crypto = makeCrypto();
    await repairCrossSigning(clientWith(crypto), 'key1', KEY, auth);

    expect(mocks.storePrivateKey).toHaveBeenCalledWith('key1', KEY);
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledWith({
      setupNewCrossSigning: true,
      authUploadDeviceSigningKeys: auth,
    });
    // The backup info is asked for again before the key loads against it, and the backup is
    // enabled once the new identity can trust it.
    const [refresh, enable] = crypto.checkKeyBackupAndEnable.mock.invocationCallOrder;
    const order = [
      mocks.storePrivateKey.mock.invocationCallOrder[0],
      refresh,
      crypto.loadSessionBackupPrivateKeyFromSecretStorage.mock.invocationCallOrder[0],
      crypto.bootstrapCrossSigning.mock.invocationCallOrder[0],
      enable,
    ] as number[];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The password, the secret storage key and the backup stay as they are.
    expect(crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
  });

  it('still repairs the identity when secret storage holds no usable backup key', async () => {
    const crypto = makeCrypto();
    crypto.loadSessionBackupPrivateKeyFromSecretStorage.mockRejectedValue(
      new Error('missing decryption key in secret storage')
    );
    await repairCrossSigning(clientWith(crypto), 'key1', KEY, auth);

    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
    expect(crypto.checkKeyBackupAndEnable).toHaveBeenCalledTimes(2);
  });

  it.each(['a tampered MAC', 'a rotated default key'])(
    'refuses to cache or replace keys with %s',
    async (change) => {
      const rotated = change === 'a rotated default key';
      const description = await describeSecretStorageKey(rotated ? KEY : new Uint8Array(32));
      const server = makeSecretStorageHttp(rotated ? 'key2' : 'key1', description);
      const crypto = makeCrypto();

      await expect(
        repairCrossSigning(clientWith(crypto, server), 'key1', KEY, auth)
      ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
      expect(server.http.authedRequest.mock.calls.map(([, path]) => path)).toEqual(
        rotated ? [DEFAULT_KEY_PATH] : [DEFAULT_KEY_PATH, KEY1_PATH]
      );
      expect(mocks.storePrivateKey).not.toHaveBeenCalled();
      expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    }
  );

  it('fails when publishing the new identity fails', async () => {
    const crypto = makeCrypto();
    crypto.bootstrapCrossSigning.mockRejectedValue(new Error('Authentication cancelled'));

    await expect(repairCrossSigning(clientWith(crypto), 'key1', KEY, auth)).rejects.toThrow(
      'Authentication cancelled'
    );
    // Only the refresh before the key load; the backup is not enabled for an unpublished identity.
    expect(crypto.checkKeyBackupAndEnable).toHaveBeenCalledTimes(1);
    // The unpublished keys this session now holds give way to the server's identity.
    expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith('@me:example.org', true);
  });

  it('fails without a crypto module', async () => {
    await expect(repairCrossSigning(clientWith(undefined), 'key1', KEY, auth)).rejects.toThrow();
  });
});
