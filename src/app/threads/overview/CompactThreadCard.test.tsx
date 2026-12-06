// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cardTint, previewIn } from './CompactRoomView.css';
import { CompactThreadCard } from './CompactThreadCard';
import { SearchAccent } from './CompactThreadCard.css';
import { EventEmitter } from 'events';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MatrixEvent } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';

vi.mock('./CompactRoomView.css', () => ({
  Card: 'Card',
  cardTint: 'cardTint',
  previewIn: 'previewIn',
  CardResolved: 'CardResolved',
  CardLater: 'CardLater',
  LaterBadge: 'LaterBadge',
  LaterIndicator: 'LaterIndicator',
  CardSnoozed: 'CardSnoozed',
  CardUnread: 'CardUnread',
  MessagePreview: 'MessagePreview',
  MessageText: 'MessageText',
  MetadataRow: 'MetadataRow',
  Chips: 'Chips',
  ParticipantAvatar: 'ParticipantAvatar',
  ParticipantAvatarFrame: 'ParticipantAvatarFrame',
  ParticipantModelBadge: 'ParticipantModelBadge',
  Participants: 'Participants',
  ReplyCount: 'ReplyCount',
  ResolutionByline: 'ResolutionByline',
  ResolutionBylineLabel: 'ResolutionBylineLabel',
  ResolvedBadge: 'ResolvedBadge',
  ScheduledIndicator: 'ScheduledIndicator',
  SnoozedBadge: 'SnoozedBadge',
  SnoozedIndicator: 'SnoozedIndicator',
  Stats: 'Stats',
  StreamingStatus: 'StreamingStatus',
  StreamingLabel: 'StreamingLabel',
  TimeText: 'TimeText',
  TimeTextUnread: 'TimeTextUnread',
  TitleRow: 'TitleRow',
  TitleText: 'TitleText',
}));

vi.mock('../../messages/ThreadIndicator.css', () => ({
  ThreadParticipant: 'ThreadParticipant',
  ThreadScheduledIcon: 'ThreadScheduledIcon',
  ThreadScheduledIndicator: 'ThreadScheduledIndicator',
  ThreadStreamingDot: 'ThreadStreamingDot',
}));

vi.mock('../../ui/PendingSendIndicator.css', () => ({
  Container: 'PendingSendIndicator',
}));

vi.mock('../../event-store/sdk/cachedThreadRoots', () => ({
  useCachedThreadRoot: () => undefined,
}));

const relativeTime = vi.hoisted(() => ({ value: '', format: undefined as string | undefined }));

vi.mock('../../i18n/useRelativeTime', () => ({
  useRelativeTime: (_ts: number | undefined, format?: string) => {
    relativeTime.format = format;
    return relativeTime.value;
  },
}));

vi.mock('../tags/ThreadTagPill', () => ({
  ThreadTagPill: ({ name, label }: { name: string; label?: React.ReactNode }) =>
    React.createElement(
      'span',
      { className: 'thread-tag-pill', 'data-tag-pill': name },
      label ?? name
    ),
}));

vi.mock('../../avatars/UserAvatar', () => ({
  UserAvatar: ({ renderFallback }: { renderFallback?: () => React.ReactNode }) =>
    renderFallback?.() ?? null,
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    useTranslation: () => ({
      i18n: { language: 'en' },
      t: (key: string, options?: Record<string, unknown>) =>
        key === 'thread.aria.messageFailed'
          ? 'Localized message failure'
          : translateFromEn(key, options),
    }),
  };
});

const makeViewModel = (
  overrides: Partial<CompactThreadCardViewModel> = {}
): CompactThreadCardViewModel => ({
  id: {
    roomId: '!room:server',
    threadRootId: '$thread',
  },
  titleText: 'Thread title',
  displayTitleText: 'Thread title',
  previewText: 'Me: Pending reply body',
  messageCount: 1,
  messageCountLabel: '1 msg',
  messageCountText: '1',
  attentionState: 'waiting',
  attentionStatusText: 'Waiting on response',
  participants: [],
  tags: [],
  isResolved: false,
  isUnread: false,
  isStreaming: false,
  ...overrides,
});

describe('participant model badges', () => {
  afterEach(cleanup);
  const agent = {
    userId: '@mindroom_larch:test',
    displayName: 'Larch',
    model: { provider: 'anthropic' },
  };
  const human = { userId: '@mara:test', displayName: 'Mara' };
  const unknown = { ...agent, model: { provider: '', id: '' } };

  it.each([
    { participants: [agent], badges: [true], overlap: '', end: '0.125rem' },
    { participants: [agent, human], badges: [true, false], overlap: '-0.125rem', end: '' },
    { participants: [human, agent], badges: [false, true], overlap: '-0.375rem', end: '0.125rem' },
    { participants: [human], badges: [false], overlap: '', end: '' },
    { participants: [unknown, human], badges: [false, false], overlap: '-0.375rem', end: '' },
  ])(
    'stacks the avatar frames and marks only known models ($badges)',
    ({ participants, badges, overlap, end }) => {
      const { container } = render(
        <CompactThreadCard viewModel={makeViewModel({ participants })} onClick={vi.fn()} />
      );
      const frames = [...container.querySelectorAll<HTMLElement>('.ParticipantAvatarFrame')];
      expect(frames).toHaveLength(participants.length);
      expect(frames[0]!.style.marginInlineStart).toBe('');
      expect(frames[1]?.style.marginInlineStart ?? '').toBe(overlap);
      expect(frames.at(-1)!.style.marginInlineEnd).toBe(end);
      frames.forEach((frame, index) => {
        expect(frame.style.zIndex).toBe(String(frames.length - index));
        const avatar = screen.getByTitle(participants[index]!.displayName);
        expect(avatar.parentElement).toBe(frame);
        const badge = frame.querySelector('[data-compact-card-model-badge="true"]');
        expect(badge !== null).toBe(badges[index]);
        if (!badge) return;
        expect(avatar.nextElementSibling).toBe(badge);
        expect(badge.getAttribute('aria-hidden')).toBe('true');
        expect(badge.getAttribute('data-model-provider')).toBe('anthropic');
        expect(badge.querySelector('svg')?.getAttribute('width')).toBe('9');
      });
    }
  );
});

describe('a card whose thread changes while it shows', () => {
  const MINUTE = 60_000;
  const motionSelector =
    '[data-compact-card-changed], [data-compact-card-preview-in], [data-motion-pop]';

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const change = (
    before: Partial<CompactThreadCardViewModel>,
    after: Partial<CompactThreadCardViewModel>
  ) => {
    const view = render(<CompactThreadCard viewModel={makeViewModel(before)} onClick={vi.fn()} />);
    expect(view.container.querySelector(motionSelector)).toBeNull();
    view.rerender(<CompactThreadCard viewModel={makeViewModel(after)} onClick={vi.fn()} />);
    return view;
  };

  it('tints once and brings in the new preview when a reply just came', () => {
    vi.useFakeTimers();
    const { container } = change(
      { lastActivityTs: Date.now() - 10 * MINUTE, previewText: 'Tom: first', messageCount: 1 },
      {
        lastActivityTs: Date.now(),
        previewText: 'Mara: second',
        messageCount: 2,
        messageCountText: '2',
      }
    );

    const card = container.querySelector('[data-compact-card-changed="true"]')!;
    const preview = card.querySelector('[data-compact-card-preview-in="true"]')!;
    expect(preview.textContent).toBe('Mara: second');
    expect(card.querySelector('[data-motion-pop="true"]')?.textContent).toBe('2');

    const end = (target: Element, animationName: string, pseudoElement = '') =>
      fireEvent(
        target,
        Object.assign(new Event('animationend', { bubbles: true }), {
          animationName,
          pseudoElement,
        })
      );
    end(preview, previewIn);
    expect(preview.hasAttribute('data-compact-card-preview-in')).toBe(false);
    end(card, cardTint, '::before');
    expect(card.hasAttribute('data-compact-card-changed')).toBe(true);
    end(card, cardTint, '::after');
    expect(card.hasAttribute('data-compact-card-changed')).toBe(false);
    vi.advanceTimersByTime(360);
    expect(container.querySelector(motionSelector)).toBeNull();
  });

  it('stays as it is when what loads is older activity, not something that just happened', () => {
    const { container } = change(
      { lastActivityTs: Date.now() - 60 * MINUTE, previewText: 'Tom: first' },
      { lastActivityTs: Date.now() - 10 * MINUTE, previewText: 'Mara: second' }
    );

    expect(container.querySelector(motionSelector)).toBeNull();
  });

  it('waits for an agent to finish: tints when its run ends, not on each part of the answer', () => {
    const streaming = { isStreaming: true, lastActivityTs: Date.now() - 1000 };
    const { container, rerender } = change({ lastActivityTs: Date.now() - 10 * MINUTE }, streaming);
    expect(container.querySelector(motionSelector)).toBeNull();
    const next = { ...streaming, lastActivityTs: Date.now() };
    rerender(<CompactThreadCard viewModel={makeViewModel(next)} onClick={vi.fn()} />);
    expect(container.querySelector(motionSelector)).toBeNull();

    const done = makeViewModel({ ...next, isStreaming: false });
    rerender(<CompactThreadCard viewModel={done} onClick={vi.fn()} />);
    expect(container.querySelector('[data-compact-card-changed="true"]')).not.toBeNull();
  });

  it('plays nothing with reduced motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
    }));
    const { container } = change(
      { lastActivityTs: Date.now() - 10 * MINUTE },
      { lastActivityTs: Date.now(), previewText: 'Mara: second' }
    );
    expect(container.querySelector(motionSelector)).toBeNull();
  });
});

describe('CompactThreadCard', () => {
  it('shows when a snooze ends, and nothing once its time passes', () => {
    vi.useFakeTimers();
    // Midday, so the wake time is today and shows without a date.
    vi.setSystemTime(new Date(2026, 10, 14, 12, 0));
    try {
      const until = Date.now() + 30 * 60_000;
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <CompactThreadCard
            viewModel={makeViewModel({ snoozedUntilTs: until })}
            onClick={vi.fn()}
          />
        );
      });
      const shown = () =>
        renderer.root.findAll(
          (n) => typeof n.type === 'string' && n.props['data-thread-snoozed'] === 'true'
        );
      expect(JSON.stringify(renderer.toJSON())).toContain(
        `Snoozed until ${new Intl.DateTimeFormat('en', {
          hour: 'numeric',
          minute: '2-digit',
        }).format(until)}`
      );
      expect(shown().length).toBeGreaterThan(0);
      act(() => {
        vi.advanceTimersByTime(30 * 60_000);
      });
      expect(JSON.stringify(renderer.toJSON())).not.toContain('Snoozed until');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tints a snoozed card amber and leads its title with the clock badge until the snooze ends', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 14, 12, 0));
    try {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <CompactThreadCard
            viewModel={makeViewModel({ snoozedUntilTs: Date.now() + 30 * 60_000 })}
            onClick={vi.fn()}
          />
        );
      });
      const className = () => renderer.root.findByType('button').props.className as string;
      const badges = () =>
        renderer.root
          .findByProps({ className: 'TitleText' })
          .findAll((node) => node.type === 'span' && node.props.className === 'SnoozedBadge');

      expect(className()).toBe('Card CardSnoozed');
      expect(badges()).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(30 * 60_000);
      });
      expect(className()).toBe('Card');
      expect(badges()).toHaveLength(0);
      renderer.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the date of a snooze that ends on another day, and the year in another year', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 14, 12, 0));
    try {
      const textFor = (until: number) => {
        let renderer!: ReturnType<typeof create>;
        act(() => {
          renderer = create(
            <CompactThreadCard
              viewModel={makeViewModel({ snoozedUntilTs: until })}
              onClick={vi.fn()}
            />
          );
        });
        return JSON.stringify(renderer.toJSON());
      };
      const tomorrow = new Date(2026, 10, 15, 9, 0).getTime();
      const nextYear = new Date(2027, 0, 5, 9, 0).getTime();
      const format = (options: Intl.DateTimeFormatOptions, ts: number) =>
        new Intl.DateTimeFormat('en', { ...options, hour: 'numeric', minute: '2-digit' }).format(
          ts
        );
      expect(textFor(tomorrow)).toContain(
        `Snoozed until ${format({ month: 'short', day: 'numeric' }, tomorrow)}`
      );
      expect(textFor(nextYear)).toContain(
        `Snoozed until ${format({ year: 'numeric', month: 'short', day: 'numeric' }, nextYear)}`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the pending send indicator beside compact preview text', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <CompactThreadCard viewModel={makeViewModel({ hasPendingSend: true })} onClick={vi.fn()} />
      );
    });

    const rendered = JSON.stringify(renderer.toJSON());

    expect(rendered).toContain('Me: Pending reply body');
    expect(rendered).toContain('Message sending');
    expect(rendered).toContain('Waiting for server');
    expect(rendered).toContain('data-pending-send-icon');

    renderer.unmount();
  });

  it('renders terminal failure instead of pending state beside compact preview text', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <CompactThreadCard
          viewModel={makeViewModel({ hasPendingSend: true, hasFailedSend: true })}
          onClick={vi.fn()}
        />
      );
    });

    const rendered = JSON.stringify(renderer.toJSON());
    const ariaLabel = renderer.root.findByType('button').props['aria-label'];

    expect(rendered).toContain('Me: Pending reply body');
    expect(rendered).toContain('Message failed to send');
    expect(rendered).toContain('Not sent');
    expect(rendered).toContain('data-failed-send-icon');
    expect(rendered).not.toContain('data-pending-send-icon');
    expect(ariaLabel).toContain('Localized message failure');
    expect(ariaLabel).not.toContain('Message failed to send');

    renderer.unmount();
  });

  it('keeps the trigger indicator but removes the resting surface for a pending request', () => {
    const viewModel = makeViewModel({
      triggerDisplayText: 'Watch releases',
      triggerLabel: 'Active trigger: Watch releases',
    });
    let renderer!: ReturnType<typeof create>;
    const card = (hasWaitingSignal: boolean) => (
      <CompactThreadCard viewModel={{ ...viewModel, hasWaitingSignal }} onClick={vi.fn()} />
    );
    act(() => {
      renderer = create(card(false));
    });
    const button = () => renderer.root.findByType('button');
    expect(button().props['data-thread-later-resting']).toBe('true');
    expect(button().props.className).toContain('CardLater');
    act(() => renderer.update(card(true)));
    expect(button().props['data-thread-later-resting']).toBeUndefined();
    expect(button().props.className).not.toContain('CardLater');
    expect(renderer.root.findAllByProps({ 'data-thread-triggers': 'true' })).not.toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('marks unread threads with an accent edge and accented time instead of a dot', () => {
    relativeTime.value = '2d';
    let readRenderer!: ReturnType<typeof create>;
    act(() => {
      readRenderer = create(
        <CompactThreadCard
          viewModel={makeViewModel({
            attentionState: 'needs-attention',
            attentionStatusText: 'Needs attention',
          })}
          onClick={vi.fn()}
        />
      );
    });
    const readButton = readRenderer.root.findByType('button');
    expect(readButton.props.className).toBe('Card');
    expect(readButton.props['data-thread-unread']).toBeUndefined();
    expect(readRenderer.root.findByProps({ className: 'TimeText' }).props.children).toBe('2d');
    readRenderer.unmount();

    let unreadRenderer!: ReturnType<typeof create>;
    act(() => {
      unreadRenderer = create(
        <CompactThreadCard
          viewModel={makeViewModel({ isUnread: true, isResolved: true })}
          onClick={vi.fn()}
        />
      );
    });
    const button = unreadRenderer.root.findByType('button');

    expect(button.props.className).toBe('Card CardResolved CardUnread');
    expect(button.props['data-thread-unread']).toBe('true');
    expect(
      unreadRenderer.root.findByProps({ className: 'TimeText TimeTextUnread' }).props.children
    ).toBe('2d');
    expect(JSON.stringify(unreadRenderer.toJSON())).not.toContain('UnreadDot');
    expect(button.props['aria-label']).toContain('Unread messages');
    unreadRenderer.unmount();
    relativeTime.value = '';
  });

  it('asks for the compact time and reads the full timestamp to assistive technology', () => {
    relativeTime.value = '2d';
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <CompactThreadCard
          viewModel={makeViewModel({
            lastActivityTs: 1,
            lastActivityTitle: 'Oct 2, 2026, 14:00',
          })}
          onClick={vi.fn()}
        />
      );
    });

    expect(relativeTime.format).toBe('compact');
    expect(renderer.root.findByProps({ className: 'TimeText' }).props.title).toBe(
      'Oct 2, 2026, 14:00'
    );
    expect(renderer.root.findByType('button').props['aria-label']).toContain(
      'Last activity Oct 2, 2026, 14:00'
    );
    renderer.unmount();
    relativeTime.value = '';
  });

  it('leaves the preview row to the preview and counts replies in the metadata row', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <CompactThreadCard
          viewModel={makeViewModel({
            messageCount: 1234,
            messageCountLabel: '1,234 msgs',
            messageCountText: '1,234',
            tags: ['blog'],
          })}
          onClick={vi.fn()}
        />
      );
    });
    const preview = renderer.root.findByProps({ className: 'MessagePreview' });
    const metadata = renderer.root.findByProps({ className: 'MetadataRow' });
    const replyCount = metadata.findByProps({ 'data-compact-card-reply-count': 'true' });

    expect(JSON.stringify(preview.findByProps({ className: 'MessageText' }).props.children)).toBe(
      JSON.stringify('Me: Pending reply body')
    );
    expect(preview.findAllByProps({ 'data-compact-card-reply-count': 'true' })).toHaveLength(0);
    expect(replyCount.props.title).toBe('1,234 msgs');
    expect(replyCount.props.children).toContain('1,234');
    expect(metadata.findByProps({ 'data-tag-pill': 'blog' })).toBeTruthy();
    expect(renderer.root.findByType('button').props['aria-label']).toContain('1,234 msgs');
    renderer.unmount();
  });

  it('shows no count on a thread without replies and the count on one with two', () => {
    let unanswered!: ReturnType<typeof create>;
    act(() => {
      unanswered = create(
        <CompactThreadCard
          viewModel={makeViewModel({
            messageCount: 0,
            messageCountLabel: '0 replies',
            messageCountText: '0',
          })}
          onClick={vi.fn()}
        />
      );
    });
    expect(
      unanswered.root.findAllByProps({ 'data-compact-card-reply-count': 'true' })
    ).toHaveLength(0);
    expect(unanswered.root.findByType('button').props['aria-label']).not.toContain('0 replies');
    unanswered.unmount();

    let answered!: ReturnType<typeof create>;
    act(() => {
      answered = create(
        <CompactThreadCard
          viewModel={makeViewModel({
            messageCount: 2,
            messageCountLabel: '2 msgs',
            messageCountText: '2',
          })}
          onClick={vi.fn()}
        />
      );
    });
    const replyCount = answered.root.findByProps({ 'data-compact-card-reply-count': 'true' });
    expect(replyCount.props.children).toContain('2');
    expect(replyCount.props.title).toBe('2 msgs');
    expect(answered.root.findByType('button').props['aria-label']).toContain('2 msgs');
    answered.unmount();
  });

  it('keeps the attention state on the card for the accessible label and test hooks', () => {
    const viewModel = makeViewModel({
      attentionState: 'resolved',
      attentionStatusText: 'Resolved',
      isResolved: true,
      resolvedByDisplayName: 'Alice',
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<CompactThreadCard viewModel={viewModel} onClick={vi.fn()} />);
    });
    const button = renderer.root.findByType('button');

    expect(button.props['data-attention-state']).toBe('resolved');
    expect(button.props['aria-label']).toContain('Resolved by Alice');

    renderer.unmount();
  });

  it('renders an explicit resolver byline for resolved cards', () => {
    const viewModel = makeViewModel({
      attentionState: 'resolved',
      attentionStatusText: 'Resolved',
      isResolved: true,
      resolvedByDisplayName: 'Alice',
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<CompactThreadCard viewModel={viewModel} onClick={vi.fn()} />);
    });
    const metadata = renderer.root.findByProps({ className: 'MetadataRow' });
    const resolverByline = metadata.findByProps({
      'data-compact-card-resolution-byline': 'true',
    });

    expect(
      resolverByline.findAll(
        (node) => node.type === 'span' && node.children.includes('Resolved by Alice')
      )
    ).toHaveLength(1);

    renderer.unmount();
  });

  it('leads a resolved title, and only a resolved one, with the check badge', () => {
    const badges = (isResolved: boolean) => {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <CompactThreadCard viewModel={makeViewModel({ isResolved })} onClick={vi.fn()} />
        );
      });
      const title = renderer.root.findByProps({ className: 'TitleText' });
      const found = title.findAll(
        (node) => node.type === 'span' && node.props.className === 'ResolvedBadge'
      ).length;
      renderer.unmount();
      return found;
    };

    expect(badges(true)).toBe(1);
    expect(badges(false)).toBe(0);
  });
});

describe("CompactThreadCard's badges", () => {
  afterEach(cleanup);

  /** A card with replies, these tags and a running agent, whose badge keeps a click to itself. */
  const renderCard = (tags = ['blog', 'bug']) => {
    const onClick = vi.fn();
    const { container } = render(
      <CompactThreadCard
        viewModel={makeViewModel({
          messageCount: 2,
          messageCountLabel: '2 msgs',
          messageCountText: '2',
          tags,
          isStreaming: true,
        })}
        onClick={onClick}
        badges={
          // A badge is no control, so it takes no key; a plugin's may still keep a click to itself.
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events
          <span data-testid="badge" onClick={(event) => event.stopPropagation()} />
        }
      />
    );
    return { container, onClick };
  };

  it("draws them inside the card's button, in the metadata row before the tags and the count", () => {
    const { container } = renderCard();
    const badge = screen.getByTestId('badge');
    const metadata = container.querySelector('[data-compact-card-metadata]');
    const pills = [...container.querySelectorAll('.thread-tag-pill')];
    const [firstPill] = pills;
    const streaming = container.querySelector('.StreamingStatus');
    const replyCount = container.querySelector('[data-compact-card-reply-count]');

    expect(container.querySelector('button')?.contains(badge)).toBe(true);
    expect(metadata?.contains(badge)).toBe(true);
    expect(pills).toHaveLength(2);
    expect(badge.compareDocumentPosition(firstPill!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(badge.compareDocumentPosition(streaming!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(badge.compareDocumentPosition(replyCount!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('draws them before the tags and the count of those the card leaves out', () => {
    const { container } = renderCard(['blog', 'bug', 'docs', 'ideas', 'later']);
    const badge = screen.getByTestId('badge');
    const overflow = screen.getByText('+2');

    expect(container.querySelectorAll('.thread-tag-pill')).toHaveLength(3);
    expect(overflow.title).toBe('ideas, later');
    expect(badge.compareDocumentPosition(overflow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('opens the thread on a click anywhere on the card but a badge that stops the click', () => {
    const { container, onClick } = renderCard();

    fireEvent.click(screen.getByTestId('badge'));
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(container.querySelector('[data-compact-card-reply-count]')!);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith('$thread', undefined);
  });
});

describe('the badge of a fork', () => {
  const parentRoot = new MatrixEvent({
    event_id: '$parent',
    room_id: '!room:server',
    sender: '@maya:server',
    type: 'm.room.message',
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'Plan the trip to Lisbon' },
  });
  const room = {
    roomId: '!room:server',
    getThread: () => null,
    on: vi.fn(),
    removeListener: vi.fn(),
    findEventById: (id: string) => (id === '$parent' ? parentRoot : undefined),
    getUnfilteredTimelineSet: () => ({ relations: { getChildEventsForEvent: () => undefined } }),
    hasEncryptionStateEvent: () => false,
    getMember: () => null,
  } as unknown as Room;

  it('marks a fork with the parent thread in its tooltip', () => {
    const { container } = render(
      <CompactThreadCard
        viewModel={makeViewModel({ forkedFrom: { threadId: '$parent', eventId: '$p2' } })}
        room={room}
        onClick={vi.fn()}
      />
    );
    const badge = container.querySelector('[data-compact-card-fork-badge]') as HTMLElement;
    expect(badge.title).toBe('Forked from Plan the trip to Lisbon');
    expect(container.querySelector('[data-compact-card-metadata]')?.contains(badge)).toBe(true);
    // The card's button has a label of its own, which screen readers read instead of the badge.
    expect(
      container.querySelector('[data-thread-root-id]')?.getAttribute('aria-label')?.split('. ')
    ).toContain('Forked from Plan the trip to Lisbon');
  });

  it('marks a plain thread with none', () => {
    const { container } = render(
      <CompactThreadCard viewModel={makeViewModel()} room={room} onClick={vi.fn()} />
    );
    expect(container.querySelector('[data-compact-card-fork-badge]')).toBeNull();
    expect(
      container.querySelector('[data-thread-root-id]')?.getAttribute('aria-label')
    ).not.toContain('Forked from');
  });

  it('names the parent room for a joined cross-room fork, and falls back when unjoined', () => {
    const alphaRoomId = '!alpha:server';
    const alphaRoot = new MatrixEvent({
      event_id: '$alphaRoot',
      room_id: alphaRoomId,
      sender: '@maya:server',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: 'API migration plan' },
    });
    const alphaRoom = {
      roomId: alphaRoomId,
      name: 'Project Alpha',
      getMyMembership: () => 'join',
      getThread: () => null,
      on: vi.fn(),
      removeListener: vi.fn(),
      findEventById: (id: string) => (id === '$alphaRoot' ? alphaRoot : undefined),
      getUnfilteredTimelineSet: () => ({
        relations: { getChildEventsForEvent: () => undefined },
      }),
      hasEncryptionStateEvent: () => false,
      getMember: () => null,
    } as unknown as Room;
    const joinedMx = Object.assign(new EventEmitter(), {
      getRoom: (id: string) => (id === alphaRoomId ? alphaRoom : null),
    }) as unknown as MatrixClient;

    const joined = render(
      <MatrixClientProvider value={joinedMx}>
        <CompactThreadCard
          viewModel={makeViewModel({
            forkedFrom: { roomId: alphaRoomId, threadId: '$alphaRoot', eventId: '$a2' },
          })}
          room={room}
          onClick={vi.fn()}
        />
      </MatrixClientProvider>
    );
    const joinedBadge = joined.container.querySelector(
      '[data-compact-card-fork-badge]'
    ) as HTMLElement;
    expect(joinedBadge.title).toBe('Forked from API migration plan in Project Alpha');
    expect(
      joined.container
        .querySelector('[data-thread-root-id]')
        ?.getAttribute('aria-label')
        ?.split('. ')
    ).toContain('Forked from API migration plan in Project Alpha');
    cleanup();

    const unjoinedMx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    const unjoined = render(
      <MatrixClientProvider value={unjoinedMx}>
        <CompactThreadCard
          viewModel={makeViewModel({
            forkedFrom: { roomId: alphaRoomId, threadId: '$alphaRoot', eventId: '$a2' },
          })}
          room={room}
          onClick={vi.fn()}
        />
      </MatrixClientProvider>
    );
    const unjoinedBadge = unjoined.container.querySelector(
      '[data-compact-card-fork-badge]'
    ) as HTMLElement;
    expect(unjoinedBadge.title).toBe('Forked from another room');
    expect(
      unjoined.container
        .querySelector('[data-thread-root-id]')
        ?.getAttribute('aria-label')
        ?.split('. ')
    ).toContain('Forked from another room');
  });
});

it('marks literal free text in title, preview and tags and accents hidden tags and matching avatars', () => {
  const model = makeViewModel({
    displayTitleText: 'A+B Plan',
    titleText: 'A+B Plan',
    previewText: 'Plan later',
    tags: ['planned', 'second', 'third', 'overflow-plan'],
    participants: [{ userId: '@alice:example.org', displayName: 'Alicia' }],
  });
  const view = render(
    <CompactThreadCard viewModel={model} onClick={vi.fn()} freeText="a+b plan alice" />
  );
  expect([...view.container.querySelectorAll('mark')].map((node) => node.textContent)).toEqual([
    'A+B',
    'Plan',
    'Plan',
    'plan',
  ]);
  expect(screen.getByTitle('Alicia').className).toContain(SearchAccent);
  expect(screen.getByTitle(/overflow-plan/).className).toContain(SearchAccent);
  expect(
    view.container.querySelector('[data-thread-root-id]')?.getAttribute('aria-label')
  ).toContain('A+B Plan');
  view.unmount();
});
