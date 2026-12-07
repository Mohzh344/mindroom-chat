import { MatrixClient, Room } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { isRecord } from '../lib/isRecord';
import { isMindroomAgentUserIdForViewer } from './protocol/agentIdentity';
import { deviceSignedByOwner } from './matrix-crypto';

export type ModelRuntime = { id: string; userId: string; deviceId: string; curveKey: string };

/** Parse an authenticated envelope. Callers match their query, then recheck current trust. */
export const parseOlmToDeviceResponse = <T>(
  { message, encryptionInfo }: ReceivedToDeviceMessage,
  expectedType: string,
  parse: (content: unknown) => T | undefined,
  { requireSenderDevice = false } = {} // Models and usage match by sender and curve key only.
) => {
  if (message.type !== expectedType || !encryptionInfo || encryptionInfo.sender !== message.sender)
    return undefined;
  const response = parse(message.content);
  if (response === undefined) return undefined;
  return {
    response,
    matchRuntime: (devices: readonly ModelRuntime[]) =>
      devices.find(
        (d) =>
          d.userId === message.sender &&
          (!requireSenderDevice || d.deviceId === encryptionInfo.senderDevice) &&
          d.curveKey === encryptionInfo.senderCurve25519KeyBase64
      ),
  };
};

export const runtimeIdentityId = (userId: string, deviceId: string, curveKey: string): string =>
  JSON.stringify([userId, deviceId, curveKey]);

export const parseStoredModelRuntime = (record: unknown): ModelRuntime | undefined => {
  if (!isRecord(record)) return undefined;
  const { userId, deviceId, curveKey } = record;
  if (typeof userId !== 'string' || typeof deviceId !== 'string' || typeof curveKey !== 'string')
    return undefined;
  if (!userId.startsWith('@') || userId.length > 1024) return undefined;
  if (!deviceId || deviceId.length > 255 || !curveKey || curveKey.length > 1024) return undefined;
  return { id: runtimeIdentityId(userId, deviceId, curveKey), userId, deviceId, curveKey };
};

export const joinedModelCandidates = (mx: MatrixClient, room: Room): string[] => {
  const viewer = mx.getUserId();
  if (!viewer || room.getMember(viewer)?.membership !== 'join') return [];
  return room
    .getJoinedMembers()
    .filter((m) => m.userId !== viewer && isMindroomAgentUserIdForViewer(m.userId, viewer))
    .map((m) => m.userId);
};

export const hasJoinedModelAgent = (
  mx: MatrixClient,
  room: Room,
  runtime: ModelRuntime,
  agents: string[]
): boolean => {
  const candidates = joinedModelCandidates(mx, room);
  return candidates.includes(runtime.userId) && agents.some((id) => candidates.includes(id));
};

export const signedModelDevices = async (
  mx: MatrixClient,
  users: string[]
): Promise<ModelRuntime[]> => {
  const crypto = mx.getCrypto();
  if (!crypto || users.length === 0 || users.length > 64) return [];
  const deviceMap = await crypto.getUserDeviceInfo(users, true);
  const devices: ModelRuntime[] = [];
  for (const userId of users) {
    for (const [deviceId, device] of deviceMap.get(userId) ?? []) {
      const curveKey = device.getIdentityKey();
      if (
        !curveKey ||
        !deviceId ||
        deviceId.length > 255 ||
        !(await deviceSignedByOwner(crypto, userId, deviceId))
      )
        continue;
      devices.push({
        id: runtimeIdentityId(userId, deviceId, curveKey),
        userId,
        deviceId,
        curveKey,
      });
      if (devices.length > 256) {
        // Hiding the model button on this cap was silent; say why (stale agent devices pile up).
        const agents = users.join(', ');
        console.warn(`[models] ${agents} have over 256 signed devices; discovery skipped.`);
        return [];
      }
    }
  }
  return devices;
};

export const isCurrentModelRuntime = async (
  mx: MatrixClient,
  runtime: ModelRuntime
): Promise<boolean> => {
  const devices = await signedModelDevices(mx, [runtime.userId]);
  return devices.some((device) => device.id === runtime.id);
};
