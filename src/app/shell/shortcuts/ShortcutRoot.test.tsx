// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopShellEvent } from '../../lib/desktopBridge';
import { holdModalSheet } from '../../lib/portalOverlay';
import { useFindTarget, type FindTargetHandlers } from '../../shortcuts/findTarget';
import { hasShortcutHandler } from '../../shortcuts/useShortcut';
import { useThreadListFind } from '../../threads/overview/useThreadListFind';
import { ShortcutRoot } from './ShortcutRoot';

vi.mock('./ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('./ShortcutHints', () => ({ ShortcutHints: () => null, useShortcutHintHold: () => false }));
vi.mock('../../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'mindroomDesktop');
  window.history.replaceState({}, '', '/');
});

function Conversation({ handlers }: { handlers: FindTargetHandlers }) {
  const containerRef = useRef<HTMLDivElement>(null);
  useFindTarget({ containerRef, handlers });
  return (
    <div ref={containerRef}>
      <input aria-label="Composer" defaultValue="draft" />
    </div>
  );
}

const key = (target: HTMLElement, init: KeyboardEventInit) =>
  fireEvent.keyDown(target, { ctrlKey: true, cancelable: true, ...init });

it('keeps browser defaults when no pane is registered, including held Find', () => {
  render(<ShortcutRoot />);
  expect(hasShortcutHandler('find')).toBe(true);
  expect(key(document.body, { key: 'f' })).toBe(true);
  expect(key(document.body, { key: 'f', repeat: true })).toBe(true);
  expect(key(document.body, { key: 'g' })).toBe(true);
});

it('dispatches from a text field and repeats navigation, not Find', () => {
  const open = vi.fn(() => true);
  const next = vi.fn(() => true);
  const previous = vi.fn(() => true);
  render(
    <>
      <ShortcutRoot />
      <Conversation handlers={{ open, next, previous }} />
    </>
  );
  const composer = screen.getByRole('textbox');
  composer.focus();
  expect(key(composer, { key: 'f' })).toBe(false);
  expect(key(composer, { key: 'f', repeat: true })).toBe(false);
  expect(key(composer, { key: 'g', repeat: true })).toBe(false);
  expect(key(composer, { key: 'G', shiftKey: true, repeat: true })).toBe(false);
  [open, next, previous].forEach((handler) => expect(handler).toHaveBeenCalledOnce());
});

it('sends Cmd+G from a revealed thread-list search to the open timeline', () => {
  function ThreadList() {
    const containerRef = useRef<HTMLDivElement>(null);
    const { findSearchRevealed } = useThreadListFind({
      containerRef,
      enabled: true,
      hidden: true,
      scopeKey: 'test',
    });
    return (
      <div ref={containerRef}>
        <button type="button">Thread list</button>
        {findSearchRevealed && <input aria-label="Search threads" />}
      </div>
    );
  }
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const next = vi.fn(() => true);
  try {
    render(
      <>
        <ShortcutRoot />
        <ThreadList />
        <Conversation handlers={{ open: () => true, next, isOpen: () => true }} />
      </>
    );
    const list = screen.getByRole('button', { name: 'Thread list' });
    list.focus();
    expect(key(list, { key: 'f', ctrlKey: false, metaKey: true })).toBe(false);
    const search = screen.getByRole('textbox', { name: 'Search threads' });
    search.focus();
    expect(key(search, { key: 'g', ctrlKey: false, metaKey: true })).toBe(false);
    expect(next).toHaveBeenCalledOnce();
  } finally {
    platform.mockRestore();
  }
});

it('routes desktop menu events only in the main window with no competing keyboard owner', () => {
  let emit: ((event: DesktopShellEvent) => void) | undefined;
  const unsubscribe = vi.fn();
  Object.defineProperty(window, 'mindroomDesktop', {
    configurable: true,
    value: {
      onShellEvent: (listener: typeof emit) => {
        emit = listener;
        return unsubscribe;
      },
    },
  });
  const open = vi.fn(() => true);
  const { unmount } = render(
    <>
      <ShortcutRoot />
      <Conversation handlers={{ open, next: open, previous: open }} />
      <button type="button" data-mindroom-computer-input>
        Computer
      </button>
    </>
  );
  emit?.({ type: 'find', action: 'open' });
  expect(open).toHaveBeenCalledOnce();
  const release = holdModalSheet();
  try {
    emit?.({ type: 'find', action: 'next' });
  } finally {
    release();
  }
  screen.getByText('Computer').focus();
  emit?.({ type: 'find', action: 'previous' });
  screen.getByRole('textbox').focus();
  window.history.replaceState({}, '', '/quick-capture/');
  emit?.({ type: 'find', action: 'open' });
  expect(open).toHaveBeenCalledOnce();
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
