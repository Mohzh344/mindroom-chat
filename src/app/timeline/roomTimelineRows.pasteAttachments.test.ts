import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import type { ThreadRecord } from '../event-store/threads/types';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { planPasteAttachments } from '../messages/pasteAttachments';
import { pasteFileOwnsRow } from './roomTimelineRows';

const fileId = '$paste';
const roomId = '!room:example.org';
const sender = '@avery:example.org';
const fileName = 'mindroom-paste-aabbcc.txt';
const body = createPasteMarker({ id: 'paste-aabbcc', chars: 24_000, fileName });
const reply = (id: string) => ({ 'm.in_reply_to': { event_id: id } });
const thread = (root: string, target = root, fallback = true) => ({
  rel_type: 'm.thread',
  event_id: root,
  is_falling_back: fallback,
  ...reply(target),
});
const message = (eventId: string, content: Record<string, unknown>, relation?: object) =>
  new MatrixEvent({
    event_id: eventId,
    sender,
    room_id: roomId,
    type: 'm.room.message',
    content: {
      ...content,
      'io.mindroom.submission': { id: 'send' },
      'm.relates_to': relation,
    },
  });

type Case = {
  name: string;
  keepsRow?: boolean;
  uploadRelation?: object;
  captionRelation?: object;
  pin?: boolean;
  forkPoint?: boolean;
  badge?: boolean;
  reaction?: boolean;
  unknownReactions?: boolean;
};

it.each<Case>([
  { name: 'only the attachment' },
  {
    name: 'an explicit reply missing from the caption',
    uploadRelation: reply('$older'),
    keepsRow: true,
  },
  {
    name: 'a shared explicit reply',
    uploadRelation: reply('$older'),
    captionRelation: reply('$older'),
  },
  {
    name: 'an explicit reply not shared by a thread fallback to the same target',
    uploadRelation: thread('$root', '$older', false),
    captionRelation: thread('$root', '$older'),
    keepsRow: true,
  },
  {
    name: 'shared thread membership without a genuine reply',
    uploadRelation: thread('$root'),
    captionRelation: thread('$root'),
  },
  {
    name: 'a relation with unshared thread membership',
    uploadRelation: thread('$another-root'),
    keepsRow: true,
  },
  {
    name: 'an unfamiliar relation',
    uploadRelation: { rel_type: 'm.reference', event_id: '$older' },
    keepsRow: true,
  },
  { name: 'a reaction', reaction: true, keepsRow: true },
  { name: 'an unavailable reaction index', unknownReactions: true, keepsRow: true },
  { name: 'a visible thread badge', badge: true, keepsRow: true },
  { name: 'a fork point', forkPoint: true, keepsRow: true },
  { name: 'a pinned fork start or jump/focus target', pin: true, keepsRow: true },
])('plans an inline paste when the file row owns $name', async (test) => {
  const upload = message(
    fileId,
    { msgtype: 'm.file', body: fileName, url: 'mxc://example.org/paste' },
    test.uploadRelation
  );
  const caption = message(
    '$caption',
    { msgtype: 'm.text', body },
    test.captionRelation ?? thread(fileId)
  );
  const client = createClient({ baseUrl: 'https://example.org', userId: sender });
  const timelineSet = new Room(roomId, client, sender).getUnfilteredTimelineSet();
  if (test.reaction) {
    const reaction = new MatrixEvent({
      event_id: '$reaction',
      room_id: roomId,
      sender,
      type: 'm.reaction',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: fileId, key: '👍' } },
    });
    await timelineSet.relations.aggregateChildEvent(reaction, timelineSet, upload);
  }
  const keepFile = pasteFileOwnsRow({
    pinnedIds: new Set(test.pin ? [fileId] : []),
    forksByPoint: new Map(test.forkPoint ? [[fileId, []]] : []),
    threadBadges: test.badge
      ? new Map([[fileId, { status: { replyCount: 1 } } as ThreadRecord]])
      : undefined,
    timelineSetFor: () => (test.unknownReactions ? undefined : timelineSet),
  });
  const plan = planPasteAttachments({
    events: [upload, caption],
    getContent: (event) => event.getContent(),
    isHidden: () => false,
    keepFile,
  });
  expect(plan.byCaption.get('$caption')?.get('paste-aabbcc')?.event).toBe(upload);
  expect(plan.hiddenEventIds.has(fileId)).toBe(!test.keepsRow);
});
