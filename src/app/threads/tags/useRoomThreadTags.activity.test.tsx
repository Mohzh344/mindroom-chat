// @vitest-environment jsdom
import { Activity, useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
} from '../../event-store/threads/threadTags';
import { useRoomThreadResolutionMap } from './useRoomThreadTags';

it('shows a thread resolved and tagged while the Compact overview was hidden', () => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://matrix.example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  const root = '$root';
  const commits: ReturnType<typeof useRoomThreadResolutionMap>[] = [];
  function Card() {
    const resolution = useRoomThreadResolutionMap(room);
    useLayoutEffect(() => {
      commits.push(resolution);
    });
    return <div data-resolved={resolution.get(root)?.isResolved ?? false} />;
  }
  const tree = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Card />
    </Activity>
  );
  const view = render(tree('visible'));
  const card = view.container.firstElementChild;
  const before = commits.at(-1);
  expect(card?.getAttribute('data-resolved')).toBe('false');

  view.rerender(tree('hidden'));
  view.rerender(tree('visible'));
  expect(commits.at(-1)).toBe(before); // The SDK makes a new event array even when unchanged.

  view.rerender(tree('hidden'));
  act(() => {
    room.currentState.setStateEvents(
      ['resolved', 'urgent'].map(
        (tag) =>
          new MatrixEvent({
            type: MINDROOM_THREAD_TAGS_EVENT,
            room_id: room.roomId,
            event_id: `$tag-${tag}`,
            state_key: buildPerTagStateKey(root, tag),
            sender: userId,
            content: { set_by: userId, set_at: '2026-11-30T00:00:00.000Z' },
          })
      )
    );
  });
  expect(card?.getAttribute('data-resolved')).toBe('false');

  view.rerender(tree('visible'));
  expect(view.container.firstElementChild).toBe(card);
  expect(card?.getAttribute('data-resolved')).toBe('true');
  expect(Object.keys(commits.at(-1)?.get(root)?.tags ?? {}).sort()).toEqual(['resolved', 'urgent']);
  view.unmount();
});
