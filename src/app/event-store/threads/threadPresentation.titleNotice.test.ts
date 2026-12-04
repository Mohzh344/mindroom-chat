import { EventStatus, MatrixEvent, type Room } from 'matrix-js-sdk';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import { describe, expect, it } from 'vitest';
import { resolveThreadPresentationSnapshot } from './threadPresentation';

// MindRoom titles a thread with an m.notice that carries `io.mindroom.thread_summary`. It is the
// thread's newest event once the agent titles it after replying, and a device that knows only that
// event (a fresh sign-in, before the thread's page loads) must not show the title as the card's
// reply preview: the card's title line already says it, and the reply line would repeat it.

const ROOT = '$root';

const root = new MatrixEvent({
  content: { body: 'Which checks still block the launch?', msgtype: 'm.text' },
  event_id: ROOT,
  origin_server_ts: 1,
  room_id: '!room:example.org',
  sender: '@reader:example.org',
  type: 'm.room.message',
});

const threadEvent = (
  eventId: string,
  ts: number,
  content: Record<string, unknown>,
  sender = '@mindroom_helper:example.org'
) =>
  ({
    getContent: () => ({
      ...content,
      'm.relates_to': { event_id: ROOT, rel_type: RelationType.Thread },
    }),
    getId: () => eventId,
    getRelation: () => ({ event_id: ROOT, rel_type: RelationType.Thread }),
    getSender: () => sender,
    getTs: () => ts,
    getType: () => 'm.room.message',
    isRedacted: () => false,
    isRedaction: () => false,
    threadRootId: ROOT,
  }) as unknown as MatrixEvent;

const reply = threadEvent('$reply', 2, {
  msgtype: 'm.text',
  body: 'The load test passed; only the security review is still open.',
});

const titleNotice = (marker: unknown) =>
  threadEvent('$title', 3, {
    msgtype: 'm.notice',
    body: 'Launch checklist status',
    'io.mindroom.thread_summary': marker,
  });

const room = {
  getMember: () => undefined,
  getUnfilteredTimelineSet: () => ({ relations: { getChildEventsForEvent: () => undefined } }),
} as unknown as Room;

const present = (events: MatrixEvent[]) =>
  resolveThreadPresentationSnapshot({
    room,
    threadRootId: ROOT,
    thread: { events, timeline: events },
    rootEvent: root,
  });

describe('a thread title notice as the reply preview', () => {
  it.each([
    ['a versioned marker', { version: 1, summary: 'Launch checklist status' }],
    ['the legacy boolean marker', true],
  ])('is never the preview when it is the only loaded thread event (%s)', (_, marker) => {
    const presentation = present([titleNotice(marker)]);

    expect(presentation.latestReplyPreviewText).toBeUndefined();
    expect(presentation.rootPreviewText).toBe('Which checks still block the launch?');
  });

  it('leaves the preview to the reply before it', () => {
    const presentation = present([reply, titleNotice({ version: 1 })]);

    expect(presentation.latestReplyPreviewText).toBe(
      'The load test passed; only the security review is still open.'
    );
  });

  it('attributes a non-previewable reply to its sender, not the later title author', () => {
    const replier = '@replier:example.org';
    const emptyReply = threadEvent('$empty', 2, { msgtype: 'm.text', body: '' }, replier);
    const presentation = present([emptyReply, titleNotice(true)]);

    expect(presentation.latestReplyPreviewText).toBeUndefined();
    expect(presentation.lastSenderId).toBe(replier);
  });

  it('does not attribute a pending local title notice to its author', () => {
    const title = new MatrixEvent({
      event_id: '~local-title',
      room_id: root.getRoomId(),
      sender: '@reader:example.org',
      origin_server_ts: 3,
      type: 'm.room.message',
      content: titleNotice(true).getContent(),
    });
    title.setStatus(EventStatus.SENDING);

    const presentation = present([title]);
    expect(presentation.lastSenderId).toBeUndefined();
    expect(presentation.latestReplyPreviewText).toBeUndefined();
  });

  it.each([true, false])(
    'uses edited notice content for the preview (was title: %s)',
    (wasTitle) => {
      const sender = '@author:example.org';
      const notice = new MatrixEvent({
        event_id: '$notice',
        sender,
        type: 'm.room.message',
        origin_server_ts: 3,
        content: titleNotice(wasTitle || undefined).getContent(),
      });
      notice.makeReplaced(
        new MatrixEvent({
          sender,
          content: {
            'm.new_content': {
              msgtype: 'm.notice',
              body: 'Edited notice',
              ...(!wasTitle && { 'io.mindroom.thread_summary': true }),
            },
          },
        })
      );

      expect(present([notice])).toMatchObject({
        latestReplyPreviewText: wasTitle ? 'Edited notice' : undefined,
        lastSenderId: wasTitle ? sender : undefined,
      });
    }
  );

  it('keeps a real reply and its sender ahead of a pending manual title', () => {
    const alice = '@alice:example.org';
    const reply = threadEvent(
      '$alice-reply',
      2,
      { msgtype: 'm.text', body: 'Ready to launch.' },
      alice
    );
    const title = titleNotice(true);
    title.status = EventStatus.SENDING;

    expect(present([reply, title])).toMatchObject({
      latestReplyPreviewText: 'Ready to launch.',
      lastSenderId: alice,
    });
  });
});
