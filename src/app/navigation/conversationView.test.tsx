// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { expect, it, vi } from 'vitest';
import { conversationUnderThreadAtom } from './conversationCover';
import {
  ConversationViewContext,
  HOME_ASK_VIEW,
  shownConversationViewsAtom,
  useConversationHidden,
} from './conversationView';

it('only rerenders the conversation whose visibility changed', () => {
  const store = createStore();
  const seen = vi.fn();
  function Probe({ name }: { name: string }) {
    seen(name, useConversationHidden());
    return null;
  }
  store.set(shownConversationViewsAtom, [{ view: 'thread' }]);
  render(
    <Provider store={store}>
      <Probe name="room" />
      <ConversationViewContext.Provider value="thread">
        <Probe name="thread" />
      </ConversationViewContext.Provider>
      <ConversationViewContext.Provider value={HOME_ASK_VIEW}>
        <Probe name="home" />
      </ConversationViewContext.Provider>
    </Provider>
  );
  expect(seen.mock.calls).toEqual(
    expect.arrayContaining([
      ['room', false],
      ['thread', false],
      ['home', false],
    ])
  );
  seen.mockClear();
  act(() => store.set(conversationUnderThreadAtom, true));
  expect(seen.mock.calls.length).toBeGreaterThan(0);
  expect(seen.mock.calls.every(([name, hidden]) => name === 'room' && hidden === true)).toBe(true);
  seen.mockClear();
  act(() => store.set(shownConversationViewsAtom, []));
  expect(seen.mock.calls.length).toBeGreaterThan(0);
  expect(seen.mock.calls.every(([name, hidden]) => name === 'thread' && hidden === true)).toBe(
    true
  );
});
