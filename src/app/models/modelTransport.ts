import { MatrixClient } from 'matrix-js-sdk';
import { sendEncryptedToDeviceRequest } from '../matrix/runtimeToDeviceTransport';
import { ModelRuntime } from '../matrix/runtimeDeviceTrust';
import { MODEL_REQUEST } from './modelProtocol';

export const sendModelRequest = async (
  mx: MatrixClient,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal,
  answered: (runtimeId: string) => boolean
): Promise<void> => {
  await sendEncryptedToDeviceRequest(mx, MODEL_REQUEST, devices, content, signal, answered);
};
