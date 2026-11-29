import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  createPasteMarker,
  formatPasteMarkerTextAsHtml,
} from '../matrix/protocol/pasteAttachmentMarker';
import { planPasteAttachments } from './pasteAttachments';

const sender = '@avery:example.org';
const name = (id: string) => `mindroom-paste-${id}.txt`;
const marker = (id: string) =>
  createPasteMarker({ id: `paste-${id}`, chars: 18421, fileName: name(id) });
const makeEvent = (
  id: string,
  ts: number,
  content: Record<string, unknown>,
  { submission, root, from = sender }: { submission?: string; root?: string; from?: string } = {}
) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: '!room:example.org',
    event_id: id,
    sender: from,
    origin_server_ts: ts,
    content: {
      ...content,
      ...(submission && { 'io.mindroom.submission': { id: submission, more: false } }),
      ...(root && { 'm.relates_to': { rel_type: 'm.thread', event_id: root } }),
    },
  });
const file = (hex: string) => ({
  msgtype: 'm.file',
  body: name(hex),
  url: `mxc://example.org/${hex}`,
});
const text = (body: string) => ({ msgtype: 'm.text', body });
const plan = (
  events: MatrixEvent[],
  overrides: Partial<Parameters<typeof planPasteAttachments>[0]> = {}
) =>
  planPasteAttachments({
    events,
    getContent: (event) => event.getContent(),
    isHidden: () => false,
    keepFile: () => false,
    ...overrides,
  });

const a = 'a3f19c';
const b = '00000b';

describe('paste attachment rows', () => {
  it('matches both files including an upload retried after the caption and ignores other senders/submissions', () => {
    const caption = makeEvent('$caption', 2, text(`${marker(a)}\n${marker(b)}`), {
      submission: 'turn',
    });
    const first = makeEvent('$first', 1, file(a), { submission: 'turn' });
    const retry = makeEvent('$retry', 3, file(b), { submission: 'turn' });
    const differentSender = makeEvent('$other-user', 1, file(a), {
      from: '@other:example.org',
      submission: 'turn',
    });
    const differentSubmission = makeEvent('$other-turn', 1, file(b), { submission: 'old' });
    const result = plan([caption, differentSender, differentSubmission, first, retry]);
    expect(result.hiddenEventIds).toEqual(new Set(['$first', '$retry']));
    expect(result.byCaption.get('$caption')?.get(`paste-${b}`)?.event).toBe(retry);
  });

  it('uses the nearest earlier legacy file in scope even with newest-first rows', () => {
    const root = makeEvent('$root', 1, file(a));
    const caption = makeEvent('$caption', 4, text(marker(a)), { root: '$root' });
    const otherThread = makeEvent('$unrelated', 3, file(a), { root: '$other' });
    const futureFile = makeEvent('$future', 5, file(a), { root: '$root' });
    const sibling = makeEvent('$sibling', 2, file(a), { root: '$root' });
    expect(plan([futureFile, caption, otherThread, sibling, root]).hiddenEventIds).toEqual(
      new Set(['$sibling'])
    );
    expect(plan([root, caption]).hiddenEventIds).toEqual(new Set(['$root']));
  });

  it('keeps a root shown without its caption or kept by the timeline, and reacts to edits and redaction', () => {
    const upload = makeEvent('$root', 1, file(a), { submission: 'turn' });
    const caption = makeEvent('$caption', 2, text('original caption'), {
      submission: 'turn',
      root: '$root',
    });
    const getContent = (event: MatrixEvent) =>
      event === caption ? text(marker(a)) : event.getContent();
    const events = [upload, caption];
    expect(plan([upload]).hiddenEventIds.size).toBe(0);
    expect(plan(events).hiddenEventIds.size).toBe(0);
    expect(plan(events, { getContent }).hiddenEventIds.has('$root')).toBe(true);
    expect(
      plan(events, { getContent, isHidden: (event) => event === caption }).byCaption.size
    ).toBe(0);
    const kept = plan(events, { getContent, keepFile: (id) => id === '$root' });
    expect(kept.byCaption.has('$caption')).toBe(true);
    expect(kept.hiddenEventIds.size).toBe(0);
    upload.makeRedacted(new MatrixEvent({ type: 'm.room.redaction', event_id: '$redaction' }), {
      getUnfilteredTimelineSet: () => undefined,
    } as never);
    expect(plan(events, { getContent }).byCaption.size).toBe(0);
  });
});

it('keeps the file when its marker is in a formatted reply fallback or inline formatting', () => {
  const upload = makeEvent('$upload', 1, file(a));
  const markerHtml = formatPasteMarkerTextAsHtml(marker(a))!;
  const quoted = makeEvent('$reply', 2, {
    ...text(marker(a)),
    format: 'org.matrix.custom.html',
    formatted_body: `<mx-reply><blockquote>${markerHtml}</blockquote></mx-reply><p>Reply</p>`,
  });
  const nested = makeEvent('$nested', 3, {
    ...text(marker(a)),
    format: 'org.matrix.custom.html',
    formatted_body: markerHtml.replace('<p>', '<p><em>').replace('</p>', '</em></p>'),
  });
  expect(plan([upload, quoted, nested]).hiddenEventIds.size).toBe(0);
});

it.each(['m.emote', 'm.notice'])('matches a paste in a %s caption', (msgtype) => {
  const upload = makeEvent('$upload', 1, file(a));
  const caption = makeEvent('$caption', 2, { msgtype, body: marker(a) });
  expect(plan([upload, caption]).hiddenEventIds).toEqual(new Set(['$upload']));
});
