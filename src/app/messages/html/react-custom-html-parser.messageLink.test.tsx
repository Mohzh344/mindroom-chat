import parse from 'html-react-parser';
import { Icon, Icons } from 'folds';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  clearThreadSummarySharedState,
  forgetRedactedThreadSummaries,
  storeThreadSummaryInState,
} from '../../event-store/threads/threadSummaryState';
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import { getAppliedEdit, installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import {
  LINKIFY_OPTS,
  factoryRenderLinkifyWithMention,
  getReactCustomHtmlParser,
  makeMentionCustomProps,
  renderMatrixMention,
  renderTextWithLatex,
} from './react-custom-html-parser';

vi.mock('../../rich-text/CustomHtml.css', () => ({
  Mention: () => 'Mention',
  MessageLinkPill: 'MessageLinkPill',
  ThreadMessageLinkPill: 'ThreadMessageLinkPill',
  ThreadMessageLinkIcon: 'ThreadMessageLinkIcon',
  ThreadMessageLinkLabel: 'ThreadMessageLinkLabel',
  ThreadMessageLinkRoom: 'ThreadMessageLinkRoom',
  Spoiler: () => 'Spoiler',
  Emoticon: () => 'Emoticon',
}));
vi.mock('../../rich-text/matrixMath.css', () => ({ MathInline: 'MathInline' }));
vi.mock('../../rich-text/Footnote.css', () => ({}));
vi.mock('../../rich-text/ScrollableTable.css', () => ({}));
vi.mock('./HtmlBlocks.css', () => ({}));
vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({}));
vi.mock('../../event-store/cache/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/db')>()),
  loadCachedThreadSummaries: vi.fn().mockResolvedValue(new Map()),
  saveCachedThreadSummaries: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../../matrix/session/useSessionStore')>()),
  useActiveSession: () => (sessionId ? { sessionId } : undefined),
}));

const ROOM_ID = '!harbor:example.org';
const OTHER_ROOM_ID = '!elsewhere:example.org';
const ALIAS = '#harbor:example.org';
const ROOT_ID = '$root';
const REPLY_ID = '$reply';
const PLAIN_ID = '$plain';
const LINK = (room: string, event: string) => `https://matrix.to/#/${room}/${event}`;
const TITLE = 'Prepare the launch checklist';
const TITLE_ID = '$notice';
let sessionId: string | undefined;
let thread: { events?: MatrixEvent[]; timeline?: MatrixEvent[] } | null = {};
let rootEvent: MatrixEvent | undefined;
let encryptedRoom = false;

const reply = new MatrixEvent({
  event_id: REPLY_ID,
  room_id: ROOM_ID,
  type: 'm.room.message',
  sender: '@writer:example.org',
  origin_server_ts: 900,
  content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT_ID } },
});
const titleEvent = (body = TITLE, eventTs = 1000, eventId = TITLE_ID) =>
  new MatrixEvent({
    event_id: eventId,
    room_id: ROOM_ID,
    sender: '@writer:example.org',
    type: 'm.room.message',
    origin_server_ts: eventTs,
    content: {
      msgtype: 'm.notice',
      body,
      'io.mindroom.thread_summary': { version: 1, summary: body },
      'm.relates_to': { rel_type: 'm.thread', event_id: ROOT_ID },
    },
  });
const storeTitle = (event = titleEvent()) => {
  sessionId = 'reader-session';
  storeThreadSummaryInState(sessionId, ROOM_ID, ROOT_ID, getThreadSummaryEventInfo(event));
};

const getThread = (eventId: string) =>
  eventId === ROOT_ID && thread
    ? { ...thread, rootEvent, findEventById: () => undefined }
    : null;

/** A client in one room, "Harbor operations", whose thread `$root` holds `$reply`. */
const client = {
  getRoom: (roomId: string) =>
    roomId === ROOM_ID
      ? {
          roomId,
          name: 'Harbor operations',
          getThread,
          hasEncryptionStateEvent: () => encryptedRoom,
          findEventById: (eventId: string) => {
            if (eventId === REPLY_ID) return reply;
            if (eventId === ROOT_ID) return rootEvent;
            return thread?.events?.find((event) => event.getId() === eventId);
          },
          getCanonicalAlias: () => ALIAS,
          getAltAliases: () => [],
        }
      : null,
  getRooms: () => [client.getRoom(ROOM_ID)],
  getUserId: () => '@reader:example.org',
} as unknown as MatrixClient;

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  clearThreadSummarySharedState();
  sessionId = undefined;
  thread = {};
  rootEvent = undefined;
  encryptedRoom = false;
});

const render = (node: React.ReactNode) => {
  act(() => {
    renderer?.unmount();
    renderer = create(<>{node}</>);
  });
  return renderer!;
};

const linkOf = (root: ReactTestRenderer) =>
  root.root.find((node) => node.type === 'a' && node.props['data-mention-event-id'] !== undefined);

const textOf = (root: ReactTestRenderer) => {
  const json = root.toJSON();
  const collect = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(collect).join('');
    if (value && typeof value === 'object' && 'children' in value) {
      return collect(value.children);
    }
    return '';
  };
  return collect(json);
};

const mention = (href: string, content?: React.ReactNode) =>
  renderMatrixMention(client, ROOM_ID, href, makeMentionCustomProps(), content);

describe('links to messages', () => {
  beforeAll(installEventContentGuard);

  it('name the room and keep the URL as their title instead of showing it', () => {
    const href = LINK(ROOM_ID, PLAIN_ID);
    const root = render(mention(href));
    expect(textOf(root)).toBe('Message in #Harbor operations');
    expect(linkOf(root).props.title).toBe(href);
    expect(linkOf(root).props.className).toBe('Mention MessageLinkPill');
    expect(linkOf(root).props['data-mention-id']).toBe(ROOM_ID);
    expect(linkOf(root).props['data-mention-event-id']).toBe(PLAIN_ID);
  });

  it('renders canonical Universal Links as MessageLinkPill even on another origin', () => {
    const href = `https://chat.mindroom.chat/${ROOM_ID}/${PLAIN_ID}?via=example.org`;
    const root = render(mention(href));
    expect(textOf(root)).toBe('Message in #Harbor operations');
    expect(linkOf(root).props.title).toBe(href);
    expect(linkOf(root).props.className).toBe('Mention MessageLinkPill');
    expect(linkOf(root).props['data-mention-id']).toBe(ROOM_ID);
    expect(linkOf(root).props['data-mention-event-id']).toBe(PLAIN_ID);
    expect(linkOf(root).props['data-mention-via']).toBe('example.org');
  });

  it('leaves Universal Links with extra routing query params as normal links', () => {
    const href = `https://chat.mindroom.chat/${ROOM_ID}?threadId=${ROOT_ID}`;
    const linkifyOpts = {
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((url) => mention(url)),
    };
    const opts = getReactCustomHtmlParser(client, ROOM_ID, { linkifyOpts });
    const root = render(parse(`see <a href="${href}">${href}</a>`, opts));
    const anchor = root.root.find((node) => node.type === 'a');
    expect(anchor.props.href).toBe(href);
    expect(anchor.props['data-mention-id']).toBeUndefined();
    expect(anchor.props['data-mention-event-id']).toBeUndefined();
    expect(textOf(root)).toBe(`see ${href}`);
  });

  it('preserves authored labels and spoilers on room links while keeping mentions as pills', () => {
    const href = `https://chat.mindroom.chat/${ROOM_ID}?via=example.org`;
    const opts = getReactCustomHtmlParser(client, ROOM_ID, { linkifyOpts: LINKIFY_OPTS });
    const spoilers = (root: ReactTestRenderer) =>
      root.root.findAll(
        (node) => node.type === 'span' && node.props['data-mx-spoiler'] !== undefined
      );

    for (const label of [href, '#Harbor operations', '#harbor:example.org']) {
      const root = render(parse(`see <a href="${href}">${label}</a>`, opts));
      const anchor = root.root.find((node) => node.type === 'a');
      expect(textOf(root)).toBe('see #Harbor operations');
      expect(anchor.props.className).toBe('Mention');
      expect(anchor.props['data-mention-id']).toBe(ROOM_ID);
    }

    for (const [html, expectedText] of [
      [`<a href="${href}"><span data-mx-spoiler>${href}</span></a>`, `see ${href}`],
      [
        `<a data-md href="${href}"><span data-mx-spoiler>the berth plan</span></a>`,
        'see the berth plan',
      ],
    ] as const) {
      const root = render(parse(`see ${html}`, opts));
      const anchor = root.root.find((node) => node.type === 'a');
      expect(anchor.props['data-mention-id']).toBe(ROOM_ID);
      expect(anchor.props['data-mention-via']).toBe('example.org');
      expect(anchor.props.className).toBeUndefined();
      expect(spoilers(root)).toHaveLength(1);
      expect(textOf(root)).toBe(expectedText);
      expect(textOf(root)).not.toContain('#Harbor operations');
    }

    const rich = render(
      parse(`see <a href="${href}"><strong>join the incident call</strong></a>`, opts)
    );
    expect(rich.root.find((node) => node.type === 'a').props['data-mention-id']).toBe(ROOM_ID);
    expect(rich.root.find((node) => node.type === 'strong').children).toEqual([
      'join the incident call',
    ]);

    for (const [html, expectedText] of [
      [`<a href="${href}">join the incident call</a>`, 'see join the incident call'],
      [`<a href="${href}" data-md>#custom</a>`, 'see #custom'],
    ] as const) {
      const root = render(parse(`see ${html}`, opts));
      const anchor = root.root.find((node) => node.type === 'a');
      expect(anchor.props['data-mention-id']).toBe(ROOM_ID);
      expect(anchor.props.className).toBeUndefined();
      expect(textOf(root)).toBe(expectedText);
    }
  });

  it('still renders the destination alias for unmarked matrix.to room mentions', () => {
    const href = 'https://matrix.to/#/%23desk%E2%80%AEksed:example.org';
    const opts = getReactCustomHtmlParser(client, ROOM_ID, { linkifyOpts: LINKIFY_OPTS });
    const root = render(parse(`check <a href="${href}">desk</a>`, opts));
    const anchor = root.root.find((node) => node.type === 'a');
    expect(anchor.props.className).toBe('Mention');
    expect(anchor.props['data-mention-id']).toBe('#desk\u202eksed:example.org');
    expect(textOf(root)).toBe('check #desk<U+202E>ksed:example.org');
  });

  it('say thread for a thread root or a reply the client knows', () => {
    for (const eventId of [ROOT_ID, REPLY_ID]) {
      const href = LINK(ROOM_ID, eventId);
      const root = render(mention(href));
      expect(textOf(root)).toBe('Thread in #Harbor operations');
      expect(linkOf(root).props.title).toBe(href);
      expect(linkOf(root).findByType(Icon).props).toMatchObject({
        src: Icons.Thread,
        'aria-hidden': true,
      });
    }
  });

  it.each([
    [OTHER_ROOM_ID, ROOM_ID, ROOT_ID, '\u00a0·\u00a0#Harbor operations'],
    [ROOM_ID, ALIAS, ROOT_ID, ''],
    [OTHER_ROOM_ID, ROOM_ID, REPLY_ID, '\u00a0·\u00a0#Harbor operations'],
  ])(
    'labels an event in %s linking to %s/%s with its thread title',
    (viewed, room, event, suffix) => {
      storeTitle();
      const href = LINK(room, event);
      const root = render(renderMatrixMention(client, viewed, href, makeMentionCustomProps()));
      expect(textOf(root)).toBe(`${TITLE}${suffix}`);
      expect(linkOf(root).props.title).toBe(`${TITLE}\n${href}`);
      expect(linkOf(root).props['data-mention-event-id']).toBe(event);
    }
  );

  it('prefers a newer SDK timeline title over the shared summary', () => {
    storeTitle();
    thread = { events: [titleEvent()], timeline: [titleEvent('Revised checklist', 2000)] };
    expect(textOf(render(mention(LINK(ROOM_ID, ROOT_ID))))).toBe('Revised checklist');
  });

  it('ignores the misleading timestamp from an unreadable edit in an encrypted room', async () => {
    encryptedRoom = true;
    const older = titleEvent('Title A', 1000);
    const newer = titleEvent('Title B', 2000, '$newer');
    const edit = new MatrixEvent({
      event_id: '$edit',
      room_id: ROOM_ID,
      sender: older.getSender(),
      type: 'm.room.encrypted',
      origin_server_ts: 3000,
      content: { 'm.relates_to': { rel_type: 'm.replace', event_id: TITLE_ID } },
    });
    const decrypt = async (notice: MatrixEvent, replacement?: MatrixEvent) => {
      const event = new MatrixEvent({
        ...notice.event,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': notice.getOriginalContent()['m.relates_to'] },
        unsigned: replacement ? { 'm.relations': { 'm.replace': replacement.event } } : {},
      });
      await event.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: notice.event }),
      } as never);
      if (replacement) event.makeReplaced(replacement);
      return event;
    };
    const a = await decrypt(older, edit);
    const b = await decrypt(newer);
    await edit.attemptDecryption({
      decryptEvent: () =>
        Promise.reject(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'withheld')
        ),
    } as never);
    expect(edit.isDecryptionFailure()).toBe(true);
    expect(a.replacingEvent()).toBeNull();
    expect(getAppliedEdit(a)).toBe(edit);
    // Without the shared acceptance check, the SDK's bundled timestamp puts A ahead of B.
    expect(getThreadSummaryEventInfo(a)).toMatchObject({ summaryText: 'Title A', eventTs: 3000 });
    thread = { events: [a, b] };
    expect(textOf(render(mention(LINK(ROOM_ID, ROOT_ID))))).toBe('Title B');
  });

  it('does not use a standalone replacement as a title without its base notice', () => {
    const title = titleEvent();
    const edit = new MatrixEvent({
      ...title.event,
      event_id: '$edit',
      content: {
        ...title.event.content,
        'm.new_content': title.event.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: TITLE_ID },
      },
    });
    thread = { events: [edit] };
    expect(textOf(render(mention(LINK(ROOM_ID, ROOT_ID))))).toBe('Thread in #Harbor operations');
  });

  it('reads a bundled title without a live SDK thread or an active session', () => {
    thread = null;
    rootEvent = new MatrixEvent({
      event_id: ROOT_ID,
      room_id: ROOM_ID,
      type: 'm.room.message',
      unsigned: { 'm.relations': { 'm.thread': { 'io.mindroom.title': titleEvent().event } } },
    });
    expect(textOf(render(mention(LINK(ROOM_ID, ROOT_ID))))).toBe(TITLE);
  });

  it('updates a mounted link when a title arrives and drops it when the notice is redacted', () => {
    const id = 'reader-session';
    sessionId = id;
    const root = render(mention(LINK(ROOM_ID, ROOT_ID)));
    expect(textOf(root)).toBe('Thread in #Harbor operations');
    act(() => storeTitle());
    expect(textOf(root)).toBe(TITLE);
    act(() => forgetRedactedThreadSummaries(id, ROOM_ID, new Set([TITLE_ID])));
    expect(textOf(root)).toBe('Thread in #Harbor operations');
  });

  it('ignores a cached title whose SDK notice is already redacted', () => {
    const event = titleEvent();
    storeTitle(event);
    thread = {
      events: [
        new MatrixEvent({
          ...event.event,
          content: {},
          unsigned: {
            redacted_because: {
              event_id: '$redaction',
              room_id: ROOM_ID,
              type: 'm.room.redaction',
              sender: '@writer:example.org',
              origin_server_ts: 2000,
              content: { redacts: TITLE_ID },
              unsigned: {},
            },
          },
        }),
      ],
    };
    expect(textOf(render(mention(LINK(ROOM_ID, ROOT_ID))))).toBe('Thread in #Harbor operations');
  });

  it('isolates a right-to-left title and reveals its direction controls', () => {
    storeTitle(titleEvent('  خطة \u202eعمل  '));
    const href = LINK(ROOM_ID, ROOT_ID);
    const root = render(mention(href));
    const label = linkOf(root).findByType('bdi');
    expect(label.props.dir).toBe('auto');
    expect(label.children).toEqual(['خطة <U+202E>عمل']);
    expect(linkOf(root).props.title).toBe(`خطة <U+202E>عمل\n${href}`);
  });

  it('name a known room by its name also when the link uses its alias', () => {
    expect(textOf(render(mention(LINK(ALIAS, PLAIN_ID))))).toBe('Message in #Harbor operations');
  });

  it('name an unknown room by its alias, and an unknown room ID not at all', () => {
    expect(textOf(render(mention(LINK('#quay:example.org', '$event'))))).toBe(
      'Message in #quay:example.org'
    );
    expect(textOf(render(mention(LINK('!elsewhere:example.org', '$event'))))).toBe(
      'Message in another room'
    );
  });

  it('keep a link text of their own', () => {
    storeTitle();
    const props = { href: 'https://example.org/plan', title: 'Authored title', className: 'custom' };
    const root = render(
      renderMatrixMention(client, ROOM_ID, LINK(ROOM_ID, ROOT_ID), props, 'the berth plan')
    );
    expect(textOf(root)).toBe('the berth plan');
    expect(linkOf(root).props).toMatchObject(props);
  });

  it('read the same in plain text, and in HTML whose link text is the URL', () => {
    const href = LINK(ROOM_ID, ROOT_ID);
    const linkifyOpts = {
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((url) => mention(url)),
    };
    expect(textOf(render(renderTextWithLatex(`see ${href}`, { linkifyOpts })))).toBe(
      'see Thread in #Harbor operations'
    );

    const opts = getReactCustomHtmlParser(client, ROOM_ID, { linkifyOpts });
    expect(textOf(render(parse(`see <a href="${href}">${href}</a>`, opts)))).toBe(
      'see Thread in #Harbor operations'
    );
    expect(textOf(render(parse(`see <a href="${href}">the plan</a>`, opts)))).toBe('see the plan');
  });
});
