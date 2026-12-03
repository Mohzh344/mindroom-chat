import * as rust from '@matrix-org/matrix-sdk-crypto-wasm';
import { createClient, Device, MatrixError } from 'matrix-js-sdk';
import { DeviceVerificationStatus, type CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { KeyClaimManager } from 'matrix-js-sdk/lib/rust-crypto/KeyClaimManager';
import { RustCrypto } from 'matrix-js-sdk/lib/rust-crypto/rust-crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { signedModelDevices } from '../matrix/runtimeDeviceTrust';
import { sendModelRequest } from './modelTransport';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('delivers discovery to a healthy device when another signed device has no Olm session', async () => {
  await rust.initAsync();
  const userId = '@mindroom_router:example.org';
  const viewer = await rust.OlmMachine.initialize(
    new rust.UserId('@viewer:example.org'),
    new rust.DeviceId('VIEWER')
  );
  const healthy = await rust.OlmMachine.initialize(
    new rust.UserId(userId),
    new rust.DeviceId('HEALTHY')
  );
  const stale = await rust.OlmMachine.initialize(
    new rust.UserId(userId),
    new rust.DeviceId('STALE')
  );
  const controller = new AbortController();
  let sending: Promise<void> | undefined;
  try {
    const upload = async (machine: rust.OlmMachine) => {
      const request = (await machine.outgoingRequests()).find(
        (item) => item.type === rust.RequestType.KeysUpload
      ) as rust.KeysUploadRequest;
      return JSON.parse(request.body);
    };
    const healthyKeys = await upload(healthy);
    const staleKeys = await upload(stale);
    await viewer.updateTrackedUsers([new rust.UserId(userId)]);
    const query = viewer.queryKeysForUsers([new rust.UserId(userId)]);
    await viewer.markRequestAsSent(
      query.id,
      query.type,
      JSON.stringify({
        device_keys: {
          [userId]: { HEALTHY: healthyKeys.device_keys, STALE: staleKeys.device_keys },
        },
        failures: {},
      })
    );
    const [keyName, keyValue] = Object.entries(healthyKeys.one_time_keys)[0]!;
    // Only the homeserver is simulated: old devices can exhaust their one-time keys.
    const keyClaimManager = new KeyClaimManager(viewer, {
      async makeOutgoingRequest(request: rust.KeysClaimRequest) {
        await viewer.markRequestAsSent(
          request.id,
          request.type,
          JSON.stringify({
            one_time_keys: { [userId]: { HEALTHY: { [keyName]: keyValue } } },
            failures: {},
          })
        );
      },
    } as ConstructorParameters<typeof KeyClaimManager>[1]);
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      getChild() {
        return this;
      },
    };
    const backing = { olmMachine: viewer, keyClaimManager, logger } as unknown as RustCrypto;
    const devices = new Map([
      [
        userId,
        new Map(
          [healthyKeys, staleKeys].map((keys) => [
            keys.device_keys.device_id,
            new Device({
              userId,
              deviceId: keys.device_keys.device_id,
              algorithms: keys.device_keys.algorithms,
              keys: new Map(Object.entries(keys.device_keys.keys)),
            }),
          ])
        ),
      ],
    ]);
    const crypto = {
      getUserDeviceInfo: async () => devices,
      getDeviceVerificationStatus: async () => ({ signedByOwner: true }),
      encryptToDeviceMessages: RustCrypto.prototype.encryptToDeviceMessages.bind(backing),
    } as unknown as CryptoApi;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@viewer:example.org',
      deviceId: 'VIEWER',
    });
    vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto);
    const send = vi.spyOn(mx, 'sendToDevice').mockResolvedValue({});
    const queue = vi.spyOn(mx, 'queueToDevice').mockResolvedValue();
    const recipients = await signedModelDevices(mx, [userId]);
    expect(recipients).toHaveLength(2);
    vi.useFakeTimers();
    sending = sendModelRequest(
      mx,
      recipients,
      { version: 1, request_id: 'discovery' },
      controller.signal,
      () => false
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(send).toHaveBeenCalledTimes(1);
    const [type, messages] = send.mock.calls[0]!;
    expect(type).toBe('m.room.encrypted');
    expect([...messages.get(userId)!.keys()]).toEqual(['HEALTHY']);
    const payload = messages.get(userId)!.get('HEALTHY');
    expect(payload).toHaveProperty('ciphertext');
    expect(JSON.stringify(payload)).not.toContain('discovery');
    expect(queue).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await sending;
    viewer.close();
    healthy.close();
    stale.close();
  }
});

const mockEncryptedClient = async (
  userIds: string[],
  deviceCount: number,
  fetchFn?: typeof fetch
) => {
  const mx = createClient({ baseUrl: 'https://example.org', accessToken: 'test', fetchFn });
  const devices = new Map(
    userIds.map((userId) => [
      userId,
      new Map(
        Array.from({ length: deviceCount }, (_, i) => {
          const deviceId = `D${i}`;
          return [
            deviceId,
            new Device({
              userId,
              deviceId,
              algorithms: ['m.olm.v1.curve25519-aes-sha2'],
              keys: new Map([[`curve25519:${deviceId}`, `key-${i}`]]),
            }),
          ];
        })
      ),
    ])
  );
  const crypto = {
    getUserDeviceInfo: async () => devices,
    getDeviceVerificationStatus: async () => new DeviceVerificationStatus({ signedByOwner: true }),
    encryptToDeviceMessages: vi.fn<CryptoApi['encryptToDeviceMessages']>(
      async (_type, recipients) => ({
        eventType: 'm.room.encrypted',
        batch: recipients.map((r) => ({ ...r, payload: { ciphertext: `cipher-${r.deviceId}` } })),
      })
    ),
  } satisfies Pick<
    CryptoApi,
    'getUserDeviceInfo' | 'getDeviceVerificationStatus' | 'encryptToDeviceMessages'
  >;
  vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto as unknown as CryptoApi);
  return {
    mx,
    recipients: await signedModelDevices(mx, userIds),
    encrypt: crypto.encryptToDeviceMessages,
  };
};

it.each([false, true])(
  'sends Olm batches of 20 directly (retry failed chunk: %s)',
  async (retry) => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({}));
    if (retry) fetchFn.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const userIds = ['@mindroom_one:example.org', '@mindroom_two:example.org'];
    const { mx, recipients } = await mockEncryptedClient(userIds, 11, fetchFn);
    const queue = vi.spyOn(mx, 'queueToDevice').mockResolvedValue();
    const send = vi.spyOn(mx, 'sendToDevice');
    const controller = new AbortController();
    const sending = sendModelRequest(
      mx,
      recipients,
      { request_id: 'discovery' },
      controller.signal,
      () => false
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(2);
      expect(queue).not.toHaveBeenCalled();
      const firstBatch = Object.fromEntries(
        userIds.map((id, i) => [
          id,
          Object.fromEntries(
            Array.from({ length: i === 0 ? 11 : 9 }, (_, n) => [
              `D${n}`,
              { ciphertext: `cipher-D${n}` },
            ])
          ),
        ])
      );
      const secondBatch = {
        [userIds[1]!]: { D9: { ciphertext: 'cipher-D9' }, D10: { ciphertext: 'cipher-D10' } },
      };
      const bodies = () => fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies()).toEqual([{ messages: firstBatch }, { messages: secondBatch }]);
      for (const [url, init] of fetchFn.mock.calls) {
        expect(String(url)).toMatch(/\/sendToDevice\/m\.room\.encrypted\/[^/]+$/);
        expect(init?.method).toBe('PUT');
      }
      await vi.advanceTimersByTimeAsync(250);
      expect(bodies()).toEqual([
        { messages: firstBatch },
        { messages: secondBatch },
        ...(retry ? [{ messages: firstBatch }] : []),
      ]);
    } finally {
      controller.abort();
      await sending;
    }
  }
);

it.each([false, true])('honors the 10s homeserver rate-limit delay (abort: %s)', async (abort) => {
  vi.useFakeTimers();
  const { mx, recipients } = await mockEncryptedClient(['@mindroom_router:example.org'], 1);
  let answered = false;
  const send = vi
    .spyOn(mx, 'sendToDevice')
    .mockRejectedValueOnce(
      new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 10_000 }, 429)
    )
    .mockImplementation(async () => {
      answered = true;
      return {};
    });
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 30_000);
  const sending = sendModelRequest(
    mx,
    recipients,
    { request_id: 'discovery' },
    controller.signal,
    () => answered
  );
  try {
    await vi.advanceTimersByTimeAsync(9_999);
    expect(send).toHaveBeenCalledTimes(1);
    if (abort) {
      controller.abort();
      await sending;
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(1);
    } else {
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(2);
      await sending;
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await sending;
  }
});

it.each([undefined, 0])('backs off during a 10s cooldown with retry_after_ms=%s', async (hint) => {
  vi.useFakeTimers();
  const { mx, recipients } = await mockEncryptedClient(['@mindroom_router:example.org'], 1);
  const started = Date.now();
  const attempts: number[] = [];
  let answered = false;
  vi.spyOn(mx, 'sendToDevice').mockImplementation(async () => {
    const elapsed = Date.now() - started;
    attempts.push(elapsed);
    if (elapsed < 10_000) {
      const retryAfter = hint === undefined ? {} : { retry_after_ms: hint };
      throw new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', ...retryAfter }, 429);
    }
    answered = true;
    return {};
  });
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 20_000);
  const sending = sendModelRequest(
    mx,
    recipients,
    { request_id: 'discovery' },
    controller.signal,
    () => answered
  );
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts).toEqual([0, 2_000, 6_000]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(attempts).toEqual([0, 2_000, 6_000, 14_000]);
    expect(answered).toBe(true);
    await sending;
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await sending;
  }
});

it('sends ready ciphertext immediately and aborts without waiting for a hung device', async () => {
  vi.useFakeTimers();
  const userId = '@mindroom_router:example.org';
  const { mx, recipients, encrypt } = await mockEncryptedClient([userId], 2);
  let finishSlow: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    finishSlow = resolve;
  });
  const encryptNormally = encrypt.getMockImplementation()!;
  encrypt.mockImplementation(async (...args) => {
    if (args[1][0]?.deviceId === 'D1') await slow;
    return encryptNormally(...args);
  });
  const send = vi.spyOn(mx, 'sendToDevice').mockResolvedValue({});
  const controller = new AbortController();
  const sending = sendModelRequest(
    mx,
    recipients,
    { request_id: 'discovery' },
    controller.signal,
    () => false
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect([...send.mock.calls[0]![1].get(userId)!.keys()]).toEqual(['D0']);
    controller.abort();
    await sending;
    finishSlow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
    finishSlow();
    await sending;
  }
});
