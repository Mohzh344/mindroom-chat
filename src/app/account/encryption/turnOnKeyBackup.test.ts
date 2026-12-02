import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientPrefix, Method } from 'matrix-js-sdk';
import {
  DEFAULT_KEY_PATH,
  describeSecretStorageKey,
  KEY1_PATH,
  makeSecretStorageHttp,
  RECOVERY_KEY as KEY,
} from '../../matrix/client/secretStorageKeys.test.shared';
import { UNTRUSTED_SECRET_STORAGE_KEY } from './recoveryInput';
import { BACKUP_ALREADY_EXISTS, BACKUP_NOT_IN_USE, turnOnKeyBackup } from './turnOnKeyBackup';

const mocks = vi.hoisted(() => ({ storePrivateKey: vi.fn(), fetchKeyBackupVersion: vi.fn() }));
vi.mock('../../matrix/client/secretStorageKeys', () => ({
  storePrivateKey: mocks.storePrivateKey,
}));
vi.mock('./keyBackupVersion', () => ({ fetchKeyBackupVersion: mocks.fetchKeyBackupVersion }));

type FakeCrypto = Record<string, ReturnType<typeof vi.fn>>;

/** A crypto module whose backup calls are recorded in order. */
const makeCrypto = (calls: string[]): FakeCrypto => {
  let version = 0;
  let active: string | null = null;
  return {
    resetKeyBackup: vi.fn(async () => {
      version += 1;
      calls.push(`reset:${version}`);
    }),
    checkKeyBackupAndEnable: vi.fn(async () => {
      active = String(version);
      calls.push(`enable:${active}`);
    }),
    getActiveSessionBackupVersion: vi.fn(async () => active),
    deleteKeyBackupVersion: vi.fn(async (deleted: string) => {
      calls.push(`delete:${deleted}`);
      active = null;
    }),
    loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => {
      calls.push('check stored key');
    }),
  };
};

const clientWith = (crypto: FakeCrypto | undefined, server = makeSecretStorageHttp()) =>
  ({ getCrypto: () => crypto, ...server }) as unknown as Parameters<
    typeof turnOnKeyBackup
  >[0];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchKeyBackupVersion.mockReset();
  mocks.fetchKeyBackupVersion.mockResolvedValue(null);
});

describe('turnOnKeyBackup', () => {
  it('caches the secret storage key, then makes a backup every key of this session goes into', async () => {
    const calls: string[] = [];
    mocks.storePrivateKey.mockImplementation(() => void calls.push('cache'));
    await turnOnKeyBackup(clientWith(makeCrypto(calls)), 'key1', KEY);

    expect(mocks.storePrivateKey).toHaveBeenCalledWith('key1', KEY);
    // The first version is turned off by deleting it while active, which makes the SDK forget
    // the keys it uploaded to an earlier backup; the second one then receives all of them.
    expect(calls).toEqual([
      'cache',
      'reset:1',
      'enable:1',
      'delete:1',
      'reset:2',
      'enable:2',
      'check stored key',
    ]);
  });

  it('fails when the key in secret storage does not open the backup', async () => {
    const crypto = makeCrypto([]);
    crypto.loadSessionBackupPrivateKeyFromSecretStorage!.mockRejectedValue(
      new Error('decryption key does not match backup info')
    );

    await expect(turnOnKeyBackup(clientWith(crypto), 'key1', KEY)).rejects.toThrow(
      BACKUP_NOT_IN_USE
    );
  });

  it.each(['a missing MAC', 'a rotated default key'])(
    'refuses to cache a key or create a backup with %s',
    async (change) => {
      const rotated = change === 'a rotated default key';
      const description = await describeSecretStorageKey();
      const server = makeSecretStorageHttp(
        rotated ? 'key2' : 'key1',
        rotated ? description : { ...description, mac: undefined }
      );
      const crypto = makeCrypto([]);

      await expect(turnOnKeyBackup(clientWith(crypto, server), 'key1', KEY)).rejects.toThrow(
        UNTRUSTED_SECRET_STORAGE_KEY
      );
      expect(server.http.authedRequest).toHaveBeenNthCalledWith(
        1,
        Method.Get,
        DEFAULT_KEY_PATH,
        undefined,
        undefined,
        { prefix: ClientPrefix.V3 }
      );
      expect(server.http.authedRequest.mock.calls.map(([, path]) => path)).toEqual(
        rotated ? [DEFAULT_KEY_PATH] : [DEFAULT_KEY_PATH, KEY1_PATH]
      );
      expect(mocks.storePrivateKey).not.toHaveBeenCalled();
      expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
    }
  );

  it('never replaces a backup the account already has', async () => {
    mocks.fetchKeyBackupVersion.mockReset();
    mocks.fetchKeyBackupVersion.mockResolvedValue({ version: '3' });
    const crypto = makeCrypto([]);

    await expect(turnOnKeyBackup(clientWith(crypto), 'key1', KEY)).rejects.toThrow(
      BACKUP_ALREADY_EXISTS
    );
    expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
  });

  it('fails without a crypto module', async () => {
    await expect(turnOnKeyBackup(clientWith(undefined), 'key1', KEY)).rejects.toThrow();
  });
});
