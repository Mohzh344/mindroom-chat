// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { hasFindTarget, runFindTarget, useFindTarget, type FindTargetOptions } from './findTarget';

afterEach(cleanup);

function Pane({
  name,
  children,
  ...options
}: Omit<FindTargetOptions, 'containerRef'> & { name: string; children?: ReactNode }) {
  const containerRef = useRef<HTMLDivElement>(null);
  useFindTarget({ ...options, containerRef });
  return (
    <div ref={containerRef}>
      <button type="button">{name}</button>
      {children}
    </div>
  );
}

it('tries the deepest focused pane before its parent and then the last used pane', () => {
  const outer = vi.fn(() => false);
  const inner = vi.fn(() => false);
  const sibling = vi.fn(() => true);
  render(
    <>
      <Pane name="outer" priority={10} handlers={{ open: outer }}>
        <Pane name="inner" handlers={{ open: inner }} />
      </Pane>
      <Pane name="sibling" handlers={{ open: sibling }} />
    </>
  );
  screen.getByText('inner').focus();
  fireEvent.pointerDown(screen.getByText('sibling'));
  expect(runFindTarget('open')).toBe(true);
  expect(inner).toHaveBeenCalledBefore(outer);
  expect(outer).toHaveBeenCalledBefore(sibling);
});

it('uses priority and recency off-pane, remembers pointer and focus, and prunes disabled panes', () => {
  const primary = vi.fn(() => true);
  const secondary = vi.fn(() => true);
  const latest = vi.fn(() => true);
  const panes = (enabled: boolean) => (
    <>
      <Pane name="primary" priority={1} handlers={{ open: primary }} />
      <Pane name="secondary" handlers={{ open: secondary }} />
      <Pane name="latest" priority={1} enabled={enabled} handlers={{ open: latest }} />
      <button type="button">outside</button>
    </>
  );
  const { rerender, unmount } = render(panes(true));
  expect(hasFindTarget()).toBe(true);
  expect(runFindTarget('open')).toBe(true);
  expect(latest).toHaveBeenCalledOnce();
  fireEvent.pointerDown(screen.getByText('secondary'));
  expect(runFindTarget('open')).toBe(true);
  expect(secondary).toHaveBeenCalledOnce();
  screen.getByText('latest').focus();
  screen.getByText('outside').focus();
  expect(runFindTarget('open')).toBe(true);
  expect(latest).toHaveBeenCalledTimes(2);
  rerender(panes(false));
  expect(runFindTarget('open')).toBe(true);
  expect(primary).toHaveBeenCalledOnce();
  unmount();
  expect(hasFindTarget()).toBe(false);
  expect(runFindTarget('open')).toBe(false);
});

it('offers navigation to open panes first and only calls each handler once', () => {
  const focused = vi.fn(() => true);
  const open = vi.fn(() => false);
  render(
    <>
      <Pane name="focused" handlers={{ open: focused, next: focused }} />
      <Pane name="open" handlers={{ open, isOpen: () => true, next: open, previous: open }} />
    </>
  );
  screen.getByText('focused').focus();
  expect(runFindTarget('next')).toBe(true);
  expect(open).toHaveBeenCalledBefore(focused);
  expect(open).toHaveBeenCalledOnce();
  expect(runFindTarget('previous')).toBe(false);
  expect(open).toHaveBeenCalledTimes(2);
});

it('never dispatches to inert or detached panes, even when last active and open', () => {
  const unavailable = vi.fn(() => true);
  const available = vi.fn(() => true);
  const handlers = (run: () => boolean) => ({ open: run, next: run, previous: run });
  render(
    <>
      <div data-testid="drawer-background">
        <Pane name="background" handlers={{ ...handlers(unavailable), isOpen: () => true }} />
      </div>
      <Pane name="detached" handlers={{ ...handlers(unavailable), isOpen: () => true }} />
      <Pane name="available" handlers={handlers(available)} />
    </>
  );
  screen.getByText('background').focus();
  const detached = screen.getByText('detached').parentElement!;
  const parent = detached.parentElement!;
  const next = detached.nextSibling;
  detached.remove();
  screen.getByTestId('drawer-background').setAttribute('inert', '');
  try {
    for (const action of ['open', 'next', 'previous'] as const) {
      expect(runFindTarget(action)).toBe(true);
    }
    expect(available).toHaveBeenCalledTimes(3);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    parent.insertBefore(detached, next);
  }
});
