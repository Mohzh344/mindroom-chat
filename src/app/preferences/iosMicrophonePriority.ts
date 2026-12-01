export const IOS_MICROPHONE_PRIORITIES = ['system', 'builtIn'] as const;
export type IosMicrophonePriority = (typeof IOS_MICROPHONE_PRIORITIES)[number];
export const DEFAULT_IOS_MICROPHONE_PRIORITY: IosMicrophonePriority = 'system';

export const isIosMicrophonePriority = (value: unknown): value is IosMicrophonePriority =>
  IOS_MICROPHONE_PRIORITIES.includes(value as IosMicrophonePriority);

export const sanitizeIosMicrophonePriority = (value: unknown): IosMicrophonePriority =>
  isIosMicrophonePriority(value) ? value : DEFAULT_IOS_MICROPHONE_PRIORITY;
