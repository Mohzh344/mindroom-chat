import {
  ClientEvent,
  ConnectionError,
  MatrixError,
  type MatrixClient,
  type ReceivedToDeviceMessage,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { isValidAgentNameForUserId } from './desktopAccessHelpers';
import {
  DESKTOP_DISCONNECT_CONFIRMED_EVENT,
  DESKTOP_DISCONNECT_REQUEST_EVENT,
  DESKTOP_PAIRING_CONFIRMED_EVENT,
  DESKTOP_PAIRING_CONFIRM_EVENT,
  DESKTOP_SETUP_OFFER_EVENT,
  DESKTOP_SETUP_REQUEST_EVENT,
} from './desktopPairingProtocol';
import {
  confirmAgentPairing,
  disconnectAgentPairing,
  requestAgentSetupOffer,
  sendEncryptedToSingleDevice,
} from './desktopOlmTransport';

type MockDevice = {
  userId: string;
  deviceId: string;
  curveKey: string;
  ed25519: string;
  signedByOwner: boolean;
};

type SentPacket = {
  eventType: string;
  targetUserId: string;
  targetDeviceId: string;
  payload: Record<string, unknown>;
};

const createMockMatrix = (devices: MockDevice[]) => {
  const listeners = new Map<string, Set<(payload: ReceivedToDeviceMessage) => void>>();
  const sent: SentPacket[] = [];
  let encryptEventType = 'm.room.encrypted';

  const onSentHandlers: Array<(packet: SentPacket) => void> = [];

  const crypto = {
    getUserDeviceInfo: vi.fn(async (users: string[]) => {
      const result = new Map<string, Map<string, unknown>>();
      for (const userId of users) {
        const map = new Map<string, unknown>();
        for (const d of devices.filter((entry) => entry.userId === userId)) {
          map.set(d.deviceId, {
            getIdentityKey: () => d.curveKey,
            getFingerprint: () => d.ed25519,
          });
        }
        result.set(userId, map);
      }
      return result;
    }),
    getDeviceVerificationStatus: vi.fn(async (userId: string, deviceId: string) => {
      const found = devices.find((d) => d.userId === userId && d.deviceId === deviceId);
      return found ? { signedByOwner: found.signedByOwner } : null;
    }),
    encryptToDeviceMessages: vi.fn(
      async (
        eventType: string,
        targets: Array<{ userId: string; deviceId: string }>,
        content: Record<string, unknown>
      ) => ({
        eventType: encryptEventType,
        batch: targets.map((t) => ({
          userId: t.userId,
          deviceId: t.deviceId,
          payload: { __innerType: eventType, __innerContent: content },
        })),
      })
    ),
  };

  const mx = {
    getUserId: () => '@bas:mindroom.chat',
    getDeviceId: () => 'CHAT_DEV',
    getCrypto: () => crypto,
    on: vi.fn((event: string, listener: (payload: ReceivedToDeviceMessage) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    }),
    removeListener: vi.fn((event: string, listener: (payload: ReceivedToDeviceMessage) => void) => {
      listeners.get(event)?.delete(listener);
    }),
    makeTxnId: vi.fn(() => 'test-transaction'),
    queueToDevice: vi.fn(),
    sendToDevice: vi.fn(
      async (
        _eventType: string,
        messages: Map<
          string,
          Map<string, { __innerType: string; __innerContent: Record<string, unknown> }>
        >
      ) => {
        for (const [userId, devices] of messages) {
          for (const [deviceId, payload] of devices) {
            const packet: SentPacket = {
              eventType: payload.__innerType,
              targetUserId: userId,
              targetDeviceId: deviceId,
              payload: payload.__innerContent,
            };
            sent.push(packet);
            onSentHandlers.forEach((fn) => fn(packet));
          }
        }
        return {};
      }
    ),
  } as unknown as MatrixClient;

  const emitToDevice = (payload: ReceivedToDeviceMessage) => {
    for (const listener of [...(listeners.get(ClientEvent.ReceivedToDeviceMessage) ?? [])]) {
      listener(payload);
    }
  };

  const onSent = (fn: (packet: SentPacket) => void) => {
    onSentHandlers.push(fn);
  };

  return {
    mx,
    crypto,
    sent,
    emitToDevice,
    onSent,
    listenerCount: () => listeners.get(ClientEvent.ReceivedToDeviceMessage)?.size ?? 0,
    setEncryptEventType: (t: string) => {
      encryptEventType = t;
    },
  };
};

const AGENT_USER = '@mindroom_general:mindroom.chat';
const AGENT_DEVICE: MockDevice = {
  userId: AGENT_USER,
  deviceId: 'AGENT_DEV_1',
  curveKey: 'curve-agent-1',
  ed25519: 'ed25519-agent-1',
  signedByOwner: true,
};
const UNSIGNED_AGENT_DEVICE: MockDevice = {
  userId: AGENT_USER,
  deviceId: 'AGENT_UNSIGNED',
  curveKey: 'curve-unsigned',
  ed25519: 'ed25519-unsigned',
  signedByOwner: false,
};
const OTHER_USER_DEVICE: MockDevice = {
  userId: '@attacker:evil.example',
  deviceId: 'EVIL_DEV',
  curveKey: 'curve-evil',
  ed25519: 'ed25519-evil',
  signedByOwner: true,
};

describe('desktopOlmTransport', () => {
  it('requests setup offer over Olm and resolves verified controller identity', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
      const nonce = packet.payload.nonce as string;
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: {
            v: 1,
            nonce,
            agent_name: 'general',
            eligible: true,
            homeserver: 'https://mindroom.chat',
            user_id: '@bas:mindroom.chat',
            code: 'offer-token-1',
            cloudflare_access: false,
          },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });

    const result = await requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {});

    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]?.eventType).toBe(DESKTOP_SETUP_REQUEST_EVENT);
    expect(env.sent[0]?.payload).toMatchObject({ v: 1, agent_name: 'general' });
    expect(result).toEqual({
      offer: {
        v: 1,
        nonce: env.sent[0]?.payload.nonce,
        agent_name: 'general',
        eligible: true,
        homeserver: 'https://mindroom.chat',
        user_id: '@bas:mindroom.chat',
        code: 'offer-token-1',
        cloudflare_access: false,
        error: null,
      },
      controller: {
        user_id: AGENT_USER,
        device_id: AGENT_DEVICE.deviceId,
        ed25519: AGENT_DEVICE.ed25519,
      },
    });
    expect(env.listenerCount()).toBe(0);
  });

  it('ignores unencrypted, spoofed-sender, wrong-nonce, unknown-key, and unsigned setup offers', async () => {
    const env = createMockMatrix([AGENT_DEVICE, UNSIGNED_AGENT_DEVICE, OTHER_USER_DEVICE]);
    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
      const nonce = packet.payload.nonce as string;
      const fakeOffer = (code: string, offerNonce = nonce) => ({
        v: 1,
        nonce: offerNonce,
        agent_name: 'general',
        eligible: true,
        homeserver: 'https://mindroom.chat',
        user_id: '@bas:mindroom.chat',
        code,
        cloudflare_access: false,
      });

      // 1. Unencrypted
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-1'),
        },
        encryptionInfo: null,
      });
      // 2. Spoofed encryptionInfo.sender
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-2'),
        },
        encryptionInfo: {
          sender: OTHER_USER_DEVICE.userId,
          senderCurve25519KeyBase64: OTHER_USER_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 3. Mismatched nonce
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-3', '00000000000000000000000000000000'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 4. Unsigned agent device
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-4'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: UNSIGNED_AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 5. Unknown curve key
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-5'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: 'curve-unknown',
          senderVerified: false,
        },
      });
      // 6. Genuine reply arrives after all spoofed attempts
      setTimeout(() => {
        env.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: AGENT_USER,
            content: fakeOffer('good-code'),
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      }, 5);
    });

    const result = await requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {}, undefined, 500);
    expect(result.offer.eligible).toBe(true);
    if (result.offer.eligible) {
      expect(result.offer.code).toBe('good-code');
    }
    expect(result.controller.device_id).toBe(AGENT_DEVICE.deviceId);
  });

  it('pins confirmAgentPairing to the authenticated controller device and rejects other devices', async () => {
    const secondSignedDevice: MockDevice = {
      userId: AGENT_USER,
      deviceId: 'AGENT_DEV_2',
      curveKey: 'curve-agent-2',
      ed25519: 'ed25519-agent-2',
      signedByOwner: true,
    };
    const env = createMockMatrix([AGENT_DEVICE, secondSignedDevice]);

    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_PAIRING_CONFIRM_EVENT) return;
      const nonce = packet.payload.nonce as string;
      // Reply from a DIFFERENT signed device of the same agent must be ignored.
      env.emitToDevice({
        message: {
          type: DESKTOP_PAIRING_CONFIRMED_EVENT,
          sender: AGENT_USER,
          content: { v: 1, nonce, agent_name: 'general', ok: false, error: 'wrong device' },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: secondSignedDevice.deviceId,
          senderCurve25519KeyBase64: secondSignedDevice.curveKey,
          senderVerified: false,
        },
      });
      // Genuine reply from pinned AGENT_DEVICE.
      setTimeout(() => {
        env.emitToDevice({
          message: {
            type: DESKTOP_PAIRING_CONFIRMED_EVENT,
            sender: AGENT_USER,
            content: { v: 1, nonce, agent_name: 'general', ok: true },
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      }, 5);
    });

    const confirmed = await confirmAgentPairing(
      env.mx,
      {
        user_id: AGENT_USER,
        device_id: AGENT_DEVICE.deviceId,
        ed25519: AGENT_DEVICE.ed25519,
      },
      {
        token: 'offer-token-1',
        verification: 'ABCD1234EFGH5678',
        deviceId: 'HELPER_DEV',
        deviceEd25519: 'helper-ed',
      },
      undefined,
      500
    );

    expect(confirmed).toEqual({
      v: 1,
      nonce: env.sent[0]?.payload.nonce,
      agent_name: 'general',
      ok: true,
      error: null,
    });
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]?.targetDeviceId).toBe(AGENT_DEVICE.deviceId);
    expect(env.mx.sendToDevice).toHaveBeenCalledExactlyOnceWith(
      'm.room.encrypted',
      new Map([
        [
          AGENT_USER,
          new Map([
            [
              AGENT_DEVICE.deviceId,
              {
                __innerType: DESKTOP_PAIRING_CONFIRM_EVENT,
                __innerContent: env.sent[0]?.payload,
              },
            ],
          ]),
        ],
      ]),
      'test-transaction'
    );
    expect(env.mx.queueToDevice).not.toHaveBeenCalled();
    expect(env.sent[0]?.payload).toMatchObject({
      v: 1,
      token: 'offer-token-1',
      verification: 'ABCD1234EFGH5678',
      device_id: 'HELPER_DEV',
      device_ed25519: 'helper-ed',
    });
  });

  it('sends disconnect_request.v1 and resolves verified disconnect_confirmed.v1', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_DISCONNECT_REQUEST_EVENT) return;
      const nonce = packet.payload.nonce as string;
      env.emitToDevice({
        message: {
          type: DESKTOP_DISCONNECT_CONFIRMED_EVENT,
          sender: AGENT_USER,
          content: { v: 1, nonce, agent_name: 'general', ok: true },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });

    const result = await disconnectAgentPairing(env.mx, AGENT_USER, 'general', undefined, 500);
    expect(result).toMatchObject({ ok: true, agent_name: 'general' });
  });

  it('refuses sendEncryptedToSingleDevice for unsigned, key-mismatched, or plaintext targets', async () => {
    const env = createMockMatrix([AGENT_DEVICE, UNSIGNED_AGENT_DEVICE]);

    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: UNSIGNED_AGENT_DEVICE.deviceId },
        { v: 1 }
      )
    ).rejects.toThrow(/signed|trusted/i);

    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: AGENT_DEVICE.deviceId, ed25519: 'wrong-ed25519' },
        { v: 1 }
      )
    ).rejects.toThrow(/key|fingerprint/i);

    env.setEncryptEventType('io.mindroom.desktop.test');
    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: AGENT_DEVICE.deviceId },
        { v: 1 }
      )
    ).rejects.toThrow(/encrypt/i);
    expect(env.sent).toHaveLength(0);
  });

  const sendToAgent = (mx: MatrixClient, signal?: AbortSignal) =>
    sendEncryptedToSingleDevice(mx, DESKTOP_PAIRING_CONFIRM_EVENT, AGENT_DEVICE, { v: 1 }, signal);

  it.each([
    ['503', new MatrixError({}, 503), 2000],
    ['network failure', new ConnectionError('offline'), 2000],
    ['429', new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 3000 }, 429), 3000],
    [
      'long 429',
      new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 10_000 }, 429),
      10_000,
    ],
  ])(
    'retries a single-device send after %s with the same ciphertext and txnId',
    async (_label, error, delay) => {
      vi.useFakeTimers();
      try {
        const { mx, crypto } = createMockMatrix([AGENT_DEVICE]);
        const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(error);
        const sending = sendToAgent(mx).catch((cause: unknown) => cause);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(sending).resolves.toBeUndefined();
        expect(send).toHaveBeenCalledTimes(2);
        const [type, messages, txnId] = send.mock.calls[0]!;
        expect(txnId).toBe('test-transaction');
        expect(send).toHaveBeenLastCalledWith(type, messages, txnId);
        expect(crypto.encryptToDeviceMessages).toHaveBeenCalledTimes(1);
        expect(mx.makeTxnId).toHaveBeenCalledTimes(1);
        expect(mx.queueToDevice).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([true, false])(
    'retries a single-device send beyond 6s until success or the deadline (recovers: %s)',
    async (recovers) => {
      vi.useFakeTimers();
      const ac = new AbortController();
      const deadline = setTimeout(() => ac.abort(), 30_000);
      try {
        const { mx, crypto } = createMockMatrix([AGENT_DEVICE]);
        const started = Date.now();
        const send = vi.mocked(mx.sendToDevice).mockImplementation(async () => {
          if (!recovers || Date.now() - started < 10_000) throw new MatrixError({}, 503);
          return {};
        });
        const result = vi.fn();
        const sending = sendToAgent(mx, ac.signal).then(result, result);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(send).toHaveBeenCalledTimes(3);
        expect(result).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(8_000);
        expect(send).toHaveBeenCalledTimes(4);
        expect(crypto.encryptToDeviceMessages).toHaveBeenCalledTimes(1);
        expect(mx.makeTxnId).toHaveBeenCalledTimes(1);
        for (const call of send.mock.calls) expect(call).toEqual(send.mock.calls[0]);
        if (!recovers) {
          expect(result).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(16_000);
          await vi.runAllTimersAsync();
          expect(send).toHaveBeenCalledTimes(4);
        }
        await sending;
        expect(result).toHaveBeenCalledExactlyOnceWith(undefined);
      } finally {
        ac.abort();
        clearTimeout(deadline);
        vi.useRealTimers();
      }
    }
  );

  it('fails a single-device send on a permanent 403 without retrying', async () => {
    const { mx } = createMockMatrix([AGENT_DEVICE]);
    const denied = new MatrixError({ errcode: 'M_FORBIDDEN' }, 403);
    const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(denied);
    await expect(sendToAgent(mx)).rejects.toBe(denied);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('aborts a single-device send during the retry delay', async () => {
    vi.useFakeTimers();
    try {
      const { mx } = createMockMatrix([AGENT_DEVICE]);
      const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(new MatrixError({}, 503));
      const ac = new AbortController();
      const sending = sendToAgent(mx, ac.signal).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      ac.abort();
      await expect(sending).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'times out a stalled standalone send and ignores the late PUT result (rejects: %s)',
    async (lateFailure) => {
      vi.useFakeTimers();
      const cause = new DOMException('deadline', 'TimeoutError');
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(cause), ms);
        return ac.signal;
      });
      let finishPut: () => void = () => undefined;
      const stalled = new Promise<void>((resolve, reject) => {
        finishPut = () => (lateFailure ? reject(new ConnectionError('offline')) : resolve());
      });
      try {
        const { mx } = createMockMatrix([AGENT_DEVICE]);
        const send = vi.mocked(mx.sendToDevice).mockImplementationOnce(async () => {
          await stalled;
          return {};
        });
        const resolved = vi.fn();
        const rejected = vi.fn();
        const sending = sendToAgent(mx).then(resolved, rejected);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(send).toHaveBeenCalledTimes(1);
        expect(resolved).not.toHaveBeenCalled();
        expect(rejected).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(rejected).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            message: expect.stringMatching(/delivery status is unknown/i),
            cause,
          })
        );

        finishPut();
        await sending;
        await vi.runAllTimersAsync();
        expect(resolved).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        finishPut();
        timeout.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  it('aborts cleanly and removes listener on signal abort', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    const ac = new AbortController();
    const promise = requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {}, ac.signal, 5_000);
    ac.abort();
    await expect(promise).rejects.toThrow(/abort/i);
    expect(env.listenerCount()).toBe(0);
  });

  it.each([
    { guessed: 'writer_ab12', first: 'writer', second: 'writer', count: 2 },
    { guessed: 'code_helper_ab12cd34', first: 'code_helper', second: 'code_helper', count: 2 },
    { guessed: 'code_helper_ab12cd34', first: 'code', second: null, count: 1 },
    {
      guessed: 'code_helper',
      first: 'code',
      initiallyEligible: true,
      second: null,
      count: 1,
      error: /Matrix ID/,
      exempt: true,
    },
    { guessed: 'writer_ab12', first: 'other', second: null, count: 1 },
    {
      guessed: 'writer_ab12',
      first: 'other',
      initiallyEligible: true,
      second: null,
      count: 1,
      error: /Matrix ID/,
    },
    {
      guessed: 'writer_ab12',
      first: 'writer',
      second: 'writer_ab12',
      count: 2,
      error: /changed the agent name/,
    },
    {
      guessed: 'search_ab12cd34',
      first: 'search',
      initiallyEligible: true,
      second: null,
      count: 1,
      expectedName: 'search',
    },
    {
      guessed: 'z.alice.studio',
      localpart: 'z.alice.studio',
      first: 'Studio',
      initiallyEligible: true,
      second: null,
      count: 1,
      expectedName: 'studio',
      error: /verified agent name/,
    },
  ])(
    'binds setup offers to the agent ($guessed, $first, $second)',
    async ({
      guessed,
      first,
      initiallyEligible,
      second,
      count,
      error,
      exempt,
      expectedName,
      localpart,
    }) => {
      const userId = `@${localpart ?? `mindroom_${guessed}`}:example.test`;
      const initialName = expectedName ?? guessed;
      const device: MockDevice = {
        userId,
        deviceId: 'AGENT',
        curveKey: 'curve',
        ed25519: 'signing-key',
        signedByOwner: true,
      };
      const matrix = createMockMatrix([device]);
      matrix.onSent((packet) => {
        if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
        const retrying = packet.payload.agent_name !== initialName;
        const eligible = retrying || initiallyEligible === true;
        matrix.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: userId,
            content: {
              v: 1,
              nonce: packet.payload.nonce,
              agent_name: retrying ? second : first,
              eligible,
              homeserver: eligible ? 'https://example.test' : null,
              user_id: eligible ? '@bas:example.test' : null,
              code: eligible ? 'pair-code' : null,
              cloudflare_access: false,
              error: eligible ? null : 'Wrong agent.',
            },
          },
          encryptionInfo: {
            sender: userId,
            senderDevice: device.deviceId,
            senderCurve25519KeyBase64: device.curveKey,
            senderVerified: false,
          },
        });
      });
      const offer = requestAgentSetupOffer(
        matrix.mx,
        userId,
        guessed,
        { allowAnyNamespaceSuffix: !exempt, expectedAgentName: expectedName },
        undefined,
        500
      );
      if (error) await expect(offer).rejects.toThrow(error);
      else
        await expect(offer).resolves.toMatchObject({
          offer: { eligible: initiallyEligible === true || count > 1, agent_name: first },
          controller: { user_id: userId, device_id: device.deviceId },
        });
      expect(matrix.sent.map((p) => p.payload.agent_name)).toEqual(
        count === 2 ? [initialName, first] : [initialName]
      );
    }
  );
});

it('validates the entire agent name and the expected namespace', () => {
  const user = '@mindroom_code_helper_ab12cd34:example.test';
  expect(isValidAgentNameForUserId('CODE_HELPER', user, { expectedNamespace: 'AB12CD34' })).toBe(
    true
  );
  expect(
    isValidAgentNameForUserId('code_helper_ab12cd34', user, { expectedNamespace: 'ab12cd34' })
  ).toBe(true);
  expect(isValidAgentNameForUserId('code_helper', user, { expectedNamespace: 'other' })).toBe(
    false
  );
  for (const name of ['code', 'code-helper', 'code_helper\n', '', 'a'.repeat(129)]) {
    expect(isValidAgentNameForUserId(name, user)).toBe(false);
  }
  expect(isValidAgentNameForUserId('router', '@mindroom_router:example.test')).toBe(false);
});

it('does not let a verified exempt agent claim a shorter agent name', () => {
  const user = '@mindroom_code_helper:example.test';
  expect(isValidAgentNameForUserId('code_helper', user)).toBe(true);
  expect(isValidAgentNameForUserId('code', user)).toBe(false);
  expect(isValidAgentNameForUserId('code', user, { allowAnyNamespaceSuffix: true })).toBe(true);
  expect(isValidAgentNameForUserId('code', user, { expectedNamespace: 'helper' })).toBe(true);
  expect(isValidAgentNameForUserId('code', user, { expectedNamespace: 'ab12' })).toBe(false);
});
