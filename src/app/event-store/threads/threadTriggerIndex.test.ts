import { expect, it } from 'vitest';
import { parseRoomTriggersResponse } from '../../triggers/roomTriggersApi';
import {
  activeThreadTriggerExpiryTimes,
  getActiveThreadTriggers,
  indexThreadTriggers,
} from './threadTriggerIndex';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';

it('indexes only usable targets for this room and thread and drops them at their expiry', () => {
  const roomId = '!ops:example.org';
  const rootId = '$thread1';
  const now = 1_764_000_000_000;
  const triggers = parseRoomTriggersResponse({
    triggers: [
      { trigger_id: 'active', description: 'Watch releases', expires_at: now + 500 },
      { trigger_id: 'implicit-room', description: 'Watch builds', target_room_id: null },
      { trigger_id: 'other-thread', target_thread_id: '$thread2', expires_at: now + 900 },
      { relation: 'watch', expires_at: now + 100 },
      { thread_mode: 'room' },
      { target_thread_id: null },
      { target_room_id: '!other:example.org' },
      { enabled: false },
      { disabled_reason: 'manual' },
      { paused_reason: 'backoff', expires_at: now + 100 },
      { expires_at: now },
    ].map(triggerRowJson),
  })!;
  expect(indexThreadTriggers(triggers, roomId, now).get(rootId)).toEqual({
    activeTriggerCount: 2,
    activeTriggerDescriptions: ['Watch releases', 'Watch builds'],
  });
  expect(
    getActiveThreadTriggers(triggers, roomId, rootId, now + 500).map((row) => row.triggerId)
  ).toEqual(['implicit-room']);
  expect(activeThreadTriggerExpiryTimes(triggers, roomId, rootId)).toEqual([
    now + 500,
    undefined,
    now,
  ]);
  expect(activeThreadTriggerExpiryTimes(triggers, roomId)).toContain(now + 900);
});
