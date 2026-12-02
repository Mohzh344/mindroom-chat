import { Method } from 'matrix-js-sdk';
import { calculateKeyCheck, SECRET_STORAGE_ALGORITHM_V1_AES } from 'matrix-js-sdk/lib/secret-storage';
import { vi } from 'vitest';

export const RECOVERY_KEY = new Uint8Array(32).map((_, index) => index * 7 + 1);

export const describeSecretStorageKey = async (key: Uint8Array<ArrayBuffer> = RECOVERY_KEY) => {
  const { iv, mac } = await calculateKeyCheck(key);
  return { algorithm: SECRET_STORAGE_ALGORITHM_V1_AES, iv, mac };
};

const USER_ID = '@me:example.org';
const ACCOUNT_DATA_PATH = `/user/${encodeURIComponent(USER_ID)}/account_data`;
export const DEFAULT_KEY_PATH = `${ACCOUNT_DATA_PATH}/m.secret_storage.default_key`;
export const KEY1_PATH = `${ACCOUNT_DATA_PATH}/m.secret_storage.key.key1`;

export const makeSecretStorageHttp = (defaultKey = 'key1', key1?: unknown) => ({
  getSafeUserId: () => USER_ID,
  http: {
    authedRequest: vi.fn(async (method: Method, path: string): Promise<unknown> => {
      if (method === Method.Get && path === DEFAULT_KEY_PATH) return { key: defaultKey };
      if (method === Method.Get && path === KEY1_PATH) {
        return key1 === undefined ? describeSecretStorageKey() : key1;
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }),
  },
});
