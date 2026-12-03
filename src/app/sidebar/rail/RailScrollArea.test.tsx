// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RailScrollArea } from './RailScrollArea';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('scrolls the whole rail when the top overflows and there are no lower buttons', () => {
  let measure: (() => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  const available = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(140);
  const { container } = render(
    <RailScrollArea
      top={
        <div>
          <button type="button">Plugin tab</button>
        </div>
      }
    >
      {null}
    </RailScrollArea>
  );
  const area = container.firstElementChild;
  expect(area?.hasAttribute('data-pinned')).toBe(false);
  expect(area?.hasAttribute('data-rail-scroller')).toBe(true);

  available.mockReturnValue(140);
  act(() => measure?.());
  expect(area?.hasAttribute('data-pinned')).toBe(true);
  expect(area?.hasAttribute('data-rail-scroller')).toBe(false);
});
