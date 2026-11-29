// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { RoomThreadOverview } from './RoomThreadOverview';

const noop = () => undefined;
afterEach(cleanup);

it('offers cross-room search and a single Time filter without agents', () => {
  const initialQuery = 'in:"sample space"';
  function Overview() {
    const [state, setState] = useState(() =>
      applyThreadSearchQuery(createDefaultThreadFilterState(), initialQuery, false, {
        crossRoom: true,
      })
    );
    return (
      <RoomThreadOverview
        crossRoomDsl
        hasMindroomAgents={false}
        threadCount={1}
        totalThreadCount={3}
        state={state}
        availableTags={[]}
        onSortDirectionChange={noop}
        onToggleThreadSortFreeze={noop}
        onReset={noop}
        onAddTag={noop}
        onRemoveTag={noop}
        onSearchQueryChange={(query) =>
          setState((prev) => applyThreadSearchQuery(prev, query, false, { crossRoom: true }))
        }
      />
    );
  }
  render(<Overview />);

  const toolbar = within(screen.getByRole('toolbar', { name: 'Thread filters' }));
  expect(toolbar.getAllByRole('button', { name: 'Time' })).toHaveLength(1);
  expect(toolbar.queryByRole('button', { name: 'Activity recency' })).toBeNull();
  fireEvent.click(toolbar.getByRole('button', { name: 'Search threads' }));

  const input = toolbar.getByRole<HTMLInputElement>('textbox', { name: 'Search threads' });
  expect(input.placeholder).toBe('Search: in:… from:…');
  expect(input.value).toBe(initialQuery);

  // The committed query normalizes whitespace, but the input must not overwrite the draft.
  const draft = 'from:"sample person" ';
  fireEvent.change(input, { target: { value: draft } });
  expect(input.value).toBe(draft);
});
