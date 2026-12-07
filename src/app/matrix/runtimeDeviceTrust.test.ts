import type { MatrixClient } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { expect, it, vi } from 'vitest';
import {
  isCurrentModelRuntime,
  parseOlmToDeviceResponse,
  runtimeIdentityId,
} from './runtimeDeviceTrust';

const userId = '@mindroom_agent:test';
const deviceId = 'DEVICE';
const curveKey = 'curve';
const runtime = { id: runtimeIdentityId(userId, deviceId, curveKey), userId, deviceId, curveKey };
const message = { type: 'response', sender: userId, content: { request_id: 'request' } };
const encryptionInfo: NonNullable<ReceivedToDeviceMessage['encryptionInfo']> = {
  sender: userId,
  senderDevice: deviceId,
  senderCurve25519KeyBase64: curveKey,
  senderVerified: false,
};

it('checks the envelope before parsing the content', () => {
  const parse = vi.fn(() => ({ requestId: 'request' }));
  const read = (payload: ReceivedToDeviceMessage) =>
    parseOlmToDeviceResponse(payload, 'response', parse);
  expect(read({ message, encryptionInfo: null })).toBeUndefined();
  expect(
    read({ message, encryptionInfo: { ...encryptionInfo, sender: '@other:test' } })
  ).toBeUndefined();
  expect(read({ message: { ...message, type: 'other' }, encryptionInfo })).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
  expect(read({ message, encryptionInfo })?.response).toEqual({ requestId: 'request' });
  expect(parse).toHaveBeenCalledExactlyOnceWith(message.content);
});

it('matches the queried sender and curve key, and requires the device ID only when requested', () => {
  const match = (senderDevice: string, requireSenderDevice = false) =>
    parseOlmToDeviceResponse(
      { message, encryptionInfo: { ...encryptionInfo, senderDevice } },
      'response',
      () => message.content,
      { requireSenderDevice }
    )?.matchRuntime([
      { ...runtime, userId: '@other:test' },
      { ...runtime, curveKey: 'other' },
      runtime,
    ]);
  expect(match('OTHER')).toBe(runtime);
  expect(match('OTHER', true)).toBeUndefined();
  expect(match(deviceId, true)).toBe(runtime);
});

it('rechecks owner signatures instead of trusting the prior query match', async () => {
  const getDeviceVerificationStatus = vi.fn(async () => ({ signedByOwner: true }));
  const crypto = {
    getDeviceVerificationStatus,
    getUserDeviceInfo: async () =>
      new Map([[userId, new Map([[deviceId, { getIdentityKey: () => curveKey }]])]]),
  };
  const mx = { getCrypto: () => crypto } as unknown as MatrixClient;
  expect(await isCurrentModelRuntime(mx, runtime)).toBe(true);
  getDeviceVerificationStatus.mockResolvedValue({ signedByOwner: false });
  expect(await isCurrentModelRuntime(mx, runtime)).toBe(false);
});
