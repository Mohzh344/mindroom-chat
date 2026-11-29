import React from 'react';
import { MatrixEvent } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadActionsMenu } from './ThreadActionsMenu';
import type { ThreadActionsMenuProps } from './ThreadActionsMenu';

vi.mock('./ThreadContextBanner.css', () => ({
  TagPickerInput: 'input',
  TagPickerInputContainer: 'container',
}));
vi.mock('./fork/useStartThreadFork', () => ({ useStartThreadFork: () => () => undefined }));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../ui/styles/Motion.css', () => ({
  motion: { duration: { Normal: '0ms', Fast: '0ms' }, easing: { Standard: 'linear' } },
}));

const state = vi.hoisted(() => ({
  tags: { displayTags: ['triage'], availableTags: ['urgent'], canEdit: true, isResolved: false },
  mutations: {
    addTag: vi.fn(),
    removeTag: vi.fn(),
    setResolved: vi.fn(),
    updating: false,
    error: null,
  },
  pinning: {
    pinnedEventIds: [] as string[],
    canPin: true,
    setPinned: vi.fn(),
    updating: false,
    error: null,
  },
  save: vi.fn(),
  regenerate: vi.fn(),
  copy: vi.fn(),
  canSend: true,
  rootLoaded: true,
}));
vi.mock('./tags/useThreadTags', () => ({ useThreadTags: () => state.tags }));
vi.mock('./tags/useMutateThreadTags', () => ({ useMutateThreadTags: () => state.mutations }));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => state.pinning,
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getSafeUserId: () => '@me:test' }),
}));
vi.mock('../matrix/hooks/usePowerLevels', () => ({ usePowerLevels: () => ({}) }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomMembers', () => ({
  useRoomMembers: () => [
    { userId: '@mindroom_helper:test', name: 'Helper', membership: 'join' },
    { userId: '@mindroom_left:test', name: 'Left', membership: 'leave' },
  ],
}));
vi.mock('./summary/threadSummaryActions', async (original) => ({
  ...(await original<typeof import('./summary/threadSummaryActions')>()),
  saveThreadSummary: state.save,
  requestThreadSummary: state.regenerate,
}));
vi.mock('../lib/dom', () => ({ copyToClipboard: state.copy }));
vi.mock('../matrix/via-servers', () => ({ getViaServers: () => ['test'] }));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ content }: { content: React.ReactNode }) => content,
  Overlay: ({ children }: { children: React.ReactNode }) => children,
  OverlayCenter: 'div',
  OverlayBackdrop: 'div',
  Box: 'div',
  Text: 'span',
  Button: 'button',
}));
vi.mock('../ui/glass/GlassPrimitives', () => ({
  Menu: 'div',
  MenuItem: 'button',
  Dialog: 'div',
}));

const rootEvent = new MatrixEvent({
  event_id: '$root',
  room_id: '!room:test',
  type: 'm.room.message',
  sender: '@me:test',
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body: 'Thread root' },
});
const renderMenu = (overrides: Partial<ThreadActionsMenuProps> = {}) => (
  <ThreadActionsMenu
    room={
      {
        roomId: '!room:test',
        getMyMembership: () => 'join',
        getThread: () => undefined,
        findEventById: (id: string) => (state.rootLoaded && id === '$root' ? rootEvent : undefined),
        currentState: { maySendEvent: () => state.canSend },
      } as never
    }
    rootId="$root"
    summaryText="Old summary"
    anchor={{ x: 10, y: 20, width: 0, height: 0 }}
    onClose={vi.fn()}
    onOpenThread={vi.fn()}
    {...overrides}
  />
);
const render = (overrides: Partial<ThreadActionsMenuProps> = {}) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(renderMenu(overrides));
  });
  return renderer;
};
const click = (renderer: ReturnType<typeof create>, label: string) =>
  act(() => {
    renderer.root
      .findAllByType('button')
      .find((node) => node.props['data-thread-action'] === label)!
      .props.onClick();
  });

describe('ThreadActionsMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.tags.canEdit = true;
    state.tags.isResolved = false;
    state.pinning.pinnedEventIds = [];
    state.pinning.canPin = true;
    state.canSend = true;
    state.rootLoaded = true;
    state.save.mockResolvedValue(undefined);
    state.copy.mockResolvedValue(true);
  });

  it('omits navigation for the active thread while retaining summary actions', () => {
    const renderer = render({ onOpenThread: undefined });
    const actions = renderer.root
      .findAllByType('button')
      .map((node) => node.props['data-thread-action']);
    expect(actions).not.toContain('open');
    expect(actions).toContain('editSummary');
    expect(actions).toContain('regenerate');
    renderer.unmount();
  });

  it('offers Hide thread details only from the banner, and closes after hiding', () => {
    let renderer = render();
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'hideDetails' })).toHaveLength(0);
    renderer.unmount();
    const onHideDetails = vi.fn();
    const onClose = vi.fn();
    renderer = render({ onHideDetails, onClose });
    const actions = renderer.root
      .findAllByType('button')
      .map((node) => node.props['data-thread-action']);
    expect(actions.at(-1)).toBe('hideDetails');
    click(renderer, 'hideDetails');
    expect(onHideDetails).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('offers personal ignore for an unloaded confirmed root without tag or summary mutations', () => {
    state.rootLoaded = false;
    state.pinning.canPin = false;
    const renderer = render();

    expect(
      renderer.root.findAllByType('button').map((node) => node.props['data-thread-action'])
    ).toEqual(['open', 'ignore', 'tags', 'copy', 'toolCalls']);
    renderer.unmount();
  });

  it('resolves or reopens the selected thread and suppresses resolve while pinned', () => {
    let renderer = render();
    click(renderer, 'resolve');
    expect(state.mutations.setResolved).toHaveBeenCalledWith('$root', true);
    renderer.unmount();
    state.tags.isResolved = true;
    renderer = render();
    click(renderer, 'resolve');
    expect(state.mutations.setResolved).toHaveBeenLastCalledWith('$root', false);
    renderer.unmount();
    state.pinning.pinnedEventIds = ['$root'];
    renderer = render();
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'resolve' })).toHaveLength(0);
    renderer.unmount();
  });

  it('hides room mutations without permissions but keeps personal actions', () => {
    state.tags.canEdit = false;
    state.pinning.canPin = false;
    state.canSend = false;
    const renderer = render();
    const actions = renderer.root
      .findAllByType('button')
      .map((node) => node.props['data-thread-action']);
    // Ignoring and showing tool calls change only what this reader sees.
    expect(actions).toEqual(['open', 'ignore', 'tags', 'copy', 'toolCalls']);
    renderer.unmount();
  });

  it('lists tags read-only for readers and omits the item when there are none', () => {
    state.tags.canEdit = false;
    let renderer = render();
    const item = renderer.root.findByProps({ 'data-thread-action': 'tags' });
    expect(item.findAll((node) => node.children.includes('Edit tags'))).toHaveLength(0);
    expect(item.findAll((node) => node.children.includes('Tags')).length).toBeGreaterThan(0);
    click(renderer, 'tags');
    expect(renderer.root.findByProps({ role: 'dialog' }).props['aria-label']).toBe('Tags');
    expect(renderer.root.findAllByProps({ name: 'triage' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ availableTags: ['urgent'] })).toHaveLength(0);
    renderer.unmount();
    const { displayTags } = state.tags;
    state.tags.displayTags = [];
    renderer = render();
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'tags' })).toHaveLength(0);
    renderer.unmount();
    state.tags.displayTags = displayTags;
  });

  it('keeps a failed summary draft open and saves successfully on retry', async () => {
    state.save.mockRejectedValueOnce(new Error('Offline'));
    const renderer = render();
    click(renderer, 'editSummary');
    const input = renderer.root.findByType('textarea');
    expect(input.props.value).toBe('Old summary');
    await act(() => input.props.onChange({ target: { value: 'My new summary' } }));
    await act(async () => {
      await renderer.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() });
    });
    expect(state.save).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '$root',
      'My new summary'
    );
    expect(renderer.root.findByType('textarea').props.value).toBe('My new summary');
    expect(renderer.root.findAllByProps({ role: 'alert' }).length).toBeGreaterThan(0);
    renderer.unmount();
  });

  it('lets the user choose a joined agent before sending a regeneration request', async () => {
    const renderer = render();
    click(renderer, 'regenerate');
    expect(state.regenerate).not.toHaveBeenCalled();
    const options = renderer.root.findAllByType('option').map((node) => node.props.value);
    expect(options).toContain('@mindroom_helper:test');
    expect(options).not.toContain('@mindroom_left:test');
    await act(async () => {
      await renderer.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() });
    });
    expect(state.regenerate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '$root',
      '@mindroom_helper:test'
    );
    renderer.unmount();
  });
});

// A phone's banner draws no tags row: its menu holds them at the top, one tap away.
describe('ThreadActionsMenu with the tags at its top', () => {
  const section = (renderer: ReturnType<typeof create>) =>
    renderer.root.findAll((node) => node.props['data-thread-menu-tags'] !== undefined);
  const pills = (renderer: ReturnType<typeof create>) =>
    renderer.root.findAll(
      (node) => typeof node.type === 'function' && node.type.name === 'ThreadTagPill'
    );
  const pickers = (renderer: ReturnType<typeof create>) =>
    renderer.root.findAll(
      (node) => typeof node.type === 'function' && node.type.name === 'ThreadTagPicker'
    );
  // The thread has one tag.
  const pill = (renderer: ReturnType<typeof create>) =>
    renderer.root.find(
      (node) => typeof node.type === 'function' && node.type.name === 'ThreadTagPill'
    );
  const picker = (renderer: ReturnType<typeof create>) =>
    renderer.root.find(
      (node) => typeof node.type === 'function' && node.type.name === 'ThreadTagPicker'
    );
  const onlySection = (renderer: ReturnType<typeof create>) =>
    renderer.root.find((node) => node.props['data-thread-menu-tags'] !== undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    state.tags.canEdit = true;
    state.tags.displayTags = ['triage'];
    state.mutations.updating = false;
    state.mutations.error = null;
    state.mutations.addTag.mockResolvedValue(undefined);
    state.mutations.removeTag.mockResolvedValue(undefined);
    state.rootLoaded = true;
  });

  it('starts with the pills and the tag picker for an editor, and drops Edit tags', () => {
    const renderer = render({ tagsAtTop: true });
    expect(section(renderer)).toHaveLength(1);
    // The section comes before every row of the menu.
    const [first] = renderer.root.findAll(
      (node) =>
        node.props['data-thread-menu-tags'] !== undefined ||
        node.props['data-thread-action'] !== undefined
    );
    expect(first?.props['data-thread-menu-tags']).toBeDefined();
    expect(pills(renderer).map((node) => node.props.name)).toEqual(['triage']);
    expect(pill(renderer).props.onRemove).toBeTypeOf('function');
    expect(pickers(renderer)).toHaveLength(1);
    expect(picker(renderer).props.availableTags).toEqual(['urgent']);
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'tags' })).toHaveLength(0);
    renderer.unmount();
  });

  it('shows a reader the pills without their remove buttons and without the picker', () => {
    state.tags.canEdit = false;
    const renderer = render({ tagsAtTop: true });
    expect(section(renderer)).toHaveLength(1);
    expect(pills(renderer).map((node) => node.props.name)).toEqual(['triage']);
    expect(pill(renderer).props.onRemove).toBeUndefined();
    expect(pickers(renderer)).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'tags' })).toHaveLength(0);
    renderer.unmount();
  });

  it('shows no section to a reader of a thread without tags', () => {
    state.tags.canEdit = false;
    state.tags.displayTags = [];
    const renderer = render({ tagsAtTop: true });
    expect(section(renderer)).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'tags' })).toHaveLength(0);
    renderer.unmount();
  });

  it('keeps Edit tags and no section where the banner shows the tags', () => {
    const renderer = render();
    expect(section(renderer)).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-thread-action': 'tags' }).length).toBeGreaterThan(
      0
    );
    renderer.unmount();
  });

  it('stays open while tags are added and removed, and shows a failure in place', async () => {
    const onClose = vi.fn();
    const renderer = render({ tagsAtTop: true, onClose });
    await act(async () => {
      picker(renderer).props.onAddTag('urgent');
    });
    expect(state.mutations.addTag).toHaveBeenCalledWith('$root', 'urgent');
    await act(async () => {
      pill(renderer).props.onRemove();
    });
    expect(state.mutations.removeTag).toHaveBeenCalledWith('$root', 'triage');
    expect(onClose).not.toHaveBeenCalled();
    expect(section(renderer)).toHaveLength(1);

    // While a save runs, the pills and the picker wait; a failure shows in the section.
    state.mutations.updating = true;
    (state.mutations as { error: unknown }).error = new Error('denied');
    act(() => renderer.update(renderMenu({ tagsAtTop: true, onClose })));
    expect(pill(renderer).props.removeBusy).toBe(true);
    expect(picker(renderer).props.disabled).toBe(true);
    expect(
      onlySection(renderer).findAll((node) => node.props.role === 'alert').length
    ).toBeGreaterThan(0);
    renderer.unmount();
  });
});
