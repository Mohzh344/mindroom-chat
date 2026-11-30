// @vitest-environment jsdom
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { MatrixEvent, type EventTimelineSet } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderTimelineTiles } from './roomTimelineRows';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';
import { NO_VOICE_TRANSCRIPTS } from '../messages/voiceTranscripts';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';
import { Time } from '../messages/Time';

// A row whose render gives nothing (an event of a type the timeline draws no row for, kept in the
// list by the developer setting `showHiddenEvents`, or one that decrypted to such a type) takes no
// day or unread divider: the next row with output shows them, wherever the mounted window starts.

const DAY = 24 * 60 * 60_000;
const START = new Date(2026, 10, 3, 12, 0).getTime();
const ROOM = '!room:x';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const event = (id: string, type: string, ts: number, stateKey?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender: '@maya:x',
    type,
    origin_server_ts: ts,
    content: { body: id, msgtype: 'm.text' },
    ...(stateKey === undefined ? {} : { state_key: stateKey }),
  });

/** Draws every event it is given, and the quiet markers its row shows beside it, joined by '+'. */
const renderEvent = ({ eventId, quietRun }: TimelineMessageRow) => (
  <p data-row="true">{[eventId, ...(quietRun ?? []).map((marker) => marker.eventId)].join('+')}</p>
);

const messageData = {
  approvalTimeline: { hiddenEventIds: new Set<string>() },
  threadSummaryTimeline: { hiddenEventIds: new Set<string>() },
  secretRequestTimeline: { hiddenEventIds: new Set<string>() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
} as unknown as TimelineMessageData;

const text = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(text).join('');

/** Each mounted tile's event and the dividers above its row: `unread`, or the date. */
const tileRows = (
  events: MatrixEvent[],
  indexes: number[],
  readUptoAbsoluteIndex: number,
  quiet: ReadonlySet<string> = new Set(),
  forkingIndex?: number,
  data: TimelineMessageData = messageData
) => {
  const tiles = renderTimelineTiles({
    virtualItems: indexes.map((index) => ({
      index,
      key: index,
      start: index * 40,
      size: 40,
      end: index * 40 + 40,
      lane: 0,
    })),
    threadId: undefined,
    threadEvents: [],
    roomWindowRows: events,
    roomRowEntries: events.map((rowEvent, absoluteIndex) => ({ event: rowEvent, absoluteIndex })),
    windowStart: 0,
    readUptoAbsoluteIndex,
    ignoredUsersSet: new Set(),
    showHiddenEvents: true,
    timelineSet: {} as EventTimelineSet,
    focusItem: undefined,
    messageData: data,
    isHiddenByPlugin: () => false,
    isHiddenByPluginId: () => false,
    renderEvent,
    isQuietMarkerRow: (rowEvent) => quiet.has(rowEvent.getId() ?? ''),
    forkingDivider:
      forkingIndex === undefined
        ? undefined
        : { index: forkingIndex, node: <hr data-forking="true" /> },
    unreadMarkerRef: () => undefined,
    measureElement: () => undefined,
  });
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(<div>{tiles}</div>);
  });
  return renderer!.root
    .findAll((node) => node.type === 'div' && typeof node.props['data-index'] === 'number')
    .map((tile) => {
      const separators = tile.findAll((node) => node.props.role === 'separator');
      return {
        id: events[tile.props['data-index'] as number]!.getId(),
        separators: separators.map((node) =>
          /new ?messages/i.test(text(node)) ? 'unread' : 'date'
        ),
        // The rows and a fork draft's line, in document order.
        shown: tile
          .findAll((node) => node.props['data-row'] === 'true' || node.type === 'hr')
          .map((node) => (node.type === 'hr' ? 'forking' : text(node))),
      };
    });
};

const mount = (events: MatrixEvent[], indexes: number[], readUptoAbsoluteIndex: number) =>
  tileRows(events, indexes, readUptoAbsoluteIndex).map(({ id, separators, shown }) => [
    id,
    separators,
    shown.length > 0,
  ]);

describe('the dividers above a row that renders nothing', () => {
  const rowless = [
    ['an unknown state event', 'm.room.power_levels', ''],
    ['an event of an unknown type', 'org.example.poll', undefined],
  ] as const;

  it.each(rowless)(
    'go to the next row with output past %s, wherever the window starts',
    (_name, type, stateKey) => {
      const events = [
        event('$read', 'm.room.message', START),
        event('$hidden', type, START + DAY, stateKey),
        event('$next', 'm.room.message', START + DAY + 60_000),
      ];
      const next = ['$next', ['unread', 'date'], true];
      expect(mount(events, [0, 1, 2], 0)).toEqual([
        ['$read', [], true],
        ['$hidden', [], false],
        next,
      ]);
      expect(mount(events, [1, 2], 0)).toEqual([['$hidden', [], false], next]);
      expect(mount(events, [2], 0)).toEqual([next]);
    }
  );
});

describe('the dividers above a run of quiet markers', () => {
  const quiet = new Set(['$title', '$review']);
  const events = [
    event('$read', 'm.room.message', START),
    event('$title', 'm.room.message', START + DAY),
    event('$review', 'm.room.message', START + DAY + 60_000),
  ];

  it('show once, above the row that shows the run, wherever the window starts', () => {
    const run = { id: '$title', separators: ['unread', 'date'], shown: ['$title+$review'] };
    const folded = { id: '$review', separators: [], shown: [] };
    expect(tileRows(events, [0, 1, 2], 0, quiet)).toEqual([
      { id: '$read', separators: [], shown: ['$read'] },
      run,
      folded,
    ]);
    expect(tileRows(events, [1, 2], 0, quiet)).toEqual([run, folded]);
    expect(tileRows(events, [1], 0, quiet)).toEqual([run]);
  });
});

describe("a fork draft's line at a run of quiet markers", () => {
  it('goes under the run when the fork point is a later marker of it', () => {
    const quiet = new Set(['$title', '$review']);
    const events = [
      event('$reply', 'm.room.message', START),
      event('$title', 'm.room.message', START + 60_000),
      event('$review', 'm.room.message', START + 60_000),
    ];
    expect(tileRows(events, [0, 1, 2], 2, quiet, 2)).toEqual([
      { id: '$reply', separators: [], shown: ['$reply'] },
      { id: '$title', separators: [], shown: ['$title+$review', 'forking'] },
      { id: '$review', separators: [], shown: [] },
    ]);
    expect(tileRows(events, [1, 2], 2, quiet, 1)[0]?.shown).toEqual(['$title+$review', 'forking']);
  });
});

it('moves a quiet-marker tile without rebuilding its content until data changes', () => {
  const title = event('$title', 'm.room.message', START);
  const review = event('$review', 'm.room.message', START + 1);
  const draw = vi.fn(({ event: rowEvent, quietRun }: TimelineMessageRow) => (
    <p>{[rowEvent.getContent().body, quietRun?.[0]?.eventId].join('+')}</p>
  ));
  const args = {
    roomWindowRows: [title, review],
    ignoredUsersSet: new Set<string>(),
    showHiddenEvents: false,
    timelineSet: {} as EventTimelineSet,
    focusItem: undefined,
    messageData,
    renderEvent: draw,
    isQuietMarkerRow: () => true,
    measureElement: () => undefined,
  };
  const frame = (start: number, rowDataRevision: string) => (
    <div>
      {renderTimelineTiles({
        ...args,
        virtualItems: [{ index: 0, key: '$title', start, end: start + 40, size: 40, lane: 0 }],
        rowDataRevision,
      })}
    </div>
  );
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(frame(0, 'initial'));
  });
  act(() => renderer.update(frame(100, 'initial')));
  expect(renderer.root.findByProps({ 'data-index': 0 }).props.style.top).toBe(100);
  expect(draw).toHaveBeenCalledTimes(1);
  vi.spyOn(title, 'getContent').mockReturnValue({ body: 'Edited', msgtype: 'm.text' });
  act(() => renderer.update(frame(100, 'edit')));
  expect(draw).toHaveBeenCalledTimes(2);
  expect(renderer.root.findByType('p').children).toEqual(['Edited+$review']);
  act(() => renderer.unmount());
});

it('refreshes mounted date dividers and message headers after midnight on a placement-only render', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  vi.useFakeTimers();
  const today = new Date(2026, 10, 3, 12).getTime();
  vi.setSystemTime(today);
  const draw = vi.fn(({ event: rowEvent, collapse }: TimelineMessageRow) =>
    collapse ? null : <Time ts={rowEvent.getTs()} hour24Clock />
  );
  const args = {
    roomWindowRows: [
      event('$previous', 'm.room.message', today - DAY),
      event('$today', 'm.room.message', today),
      event('$same-day', 'm.room.message', today + 5 * 60_000),
    ],
    ignoredUsersSet: new Set<string>(),
    showHiddenEvents: false,
    timelineSet: {} as EventTimelineSet,
    focusItem: undefined,
    messageData,
    renderEvent: draw,
    isQuietMarkerRow: () => false,
    measureElement: () => undefined,
  };
  const frame = (offset: number) => (
    <div>
      {renderTimelineTiles({
        ...args,
        virtualItems: [1, 2].map((index) => {
          const start = offset + index * 40;
          return { index, key: index, start, end: start + 40, size: 40, lane: 0 };
        }),
      })}
    </div>
  );
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(frame(0));
  });
  const dividerText = () => text(renderer.root.findByProps({ role: 'separator' }));
  const nonDividerHeader = () =>
    text(renderer.root.findByProps({ 'data-index': 2 }).findByType('time'));
  expect(dividerText()).toBe('Today');
  expect(nonDividerHeader()).toBe('12:05');
  draw.mockClear();
  vi.setSystemTime(new Date(2026, 10, 3, 18)); // UTC day changed, but the local day did not.
  act(() => renderer.update(frame(100)));
  expect(draw).not.toHaveBeenCalled();

  vi.setSystemTime(new Date(2026, 10, 4));
  act(() => renderer.update(frame(200)));
  expect(dividerText()).toBe('Yesterday');
  expect(nonDividerHeader()).toBe('Yesterday 12:05');
  act(() => renderer.unmount());
});

describe('a folded voice echo', () => {
  const events = [
    event('$read', 'm.room.message', START),
    event('$voice', 'm.room.message', START + DAY),
    event('$echo', 'm.room.message', START + DAY + 1_000),
    event('$answer', 'm.room.message', START + DAY + 2_000),
  ];
  const paired = {
    ...messageData,
    voiceTranscripts: {
      ...NO_VOICE_TRANSCRIPTS,
      hiddenEventIds: new Set(['$echo']),
      byVoiceId: new Map([['$voice', events[2]!]]),
    },
  };

  it('takes no row once its voice message shows it, the dividers staying above that message', () => {
    expect(tileRows(events, [0, 1, 2, 3], 0, undefined, undefined, paired)).toEqual([
      { id: '$read', separators: [], shown: ['$read'] },
      { id: '$voice', separators: ['unread', 'date'], shown: ['$voice'] },
      { id: '$echo', separators: [], shown: [] },
      { id: '$answer', separators: [], shown: ['$answer'] },
    ]);
  });

  it('keeps its row while no voice message shows it', () => {
    expect(tileRows(events, [1, 2], 0).map(({ shown }) => shown)).toEqual([['$voice'], ['$echo']]);
  });
});
