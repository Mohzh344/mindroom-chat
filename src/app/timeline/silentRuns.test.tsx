// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  Direction,
  EventStatus,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { useLayoutEffect, useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as eventRepository from '../event-store/cache/eventRepository';
import { getRenderableEvents, isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';
import {
  getInitialTimeline,
  getVisibleTimelineRange,
} from '../event-store/timeline/timelinePagination';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { getThreadLastActivityTs } from '../event-store/threads/useThreadLastActivityTs';
import { roomHaveUnread } from '../matrix/room';
import {
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../matrix/protocol/silentScheduleRun';
import { readMessageNotice } from '../notifications/messageNotificationRules';
import { getRoomActivityTimestamp } from '../sidebar/room-nav/roomActivity';
import {
  planMembershipFolds,
  planSilentRunFolds,
  projectRoomRows,
  rowRangeOfLoaded,
  viewMembershipFolds,
  type MembershipFoldView,
  type RoomRowProjection,
} from './membershipFolds';
import { renderTimelineTiles, timelineRowSizing } from './roomTimelineRows';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { useRoomPaginationCommandController } from './roomPaginationCommandController';
import { useWindowKeepsNewestRow } from './roomTimelinePaginationWindow';
import { SilentRunBreak } from './SilentRunAuditCard';
import { DAY_DIVIDER_ESTIMATE_PX } from './timelineRowEstimate';
import { useTimelinePagination } from './timelinePaginationController';
import { projectThreadSilentRuns, useThreadSilentRuns } from './useThreadSilentRuns';
import type { TimelineMessageData } from './message-rendering/types';

const ROOT = '$thread';
const ROOM = '!fixture:example.org';
const ME = '@reader:example.org';
const RUN = 'io.mindroom.scheduled_run';
const silent = { 'io.mindroom.silent_scheduled': true };
const quiet = { 'io.mindroom.suppress_push': true };
const now = Date.UTC(2026, 10, 1, 19);
const ids = (events: MatrixEvent[]) => events.map((event) => event.getId());
const wire = (event: MatrixEvent) => event.event as IEvent;
const event = (id: string, offset: number, type = 'm.room.message', content = {}) =>
  new MatrixEvent({
    room_id: ROOM,
    sender: '@mindroom_fixture:example.org',
    event_id: id,
    origin_server_ts: now + offset,
    type,
    content,
  });
const run = (id: string, offset: number, metadata = {}, extra = {}) =>
  event(id, offset, SILENT_SCHEDULE_RUN_EVENT_TYPE, {
    ...silent,
    ...quiet,
    'com.mindroom.source_kind': 'silent_scheduled',
    [RUN]: {
      version: 1,
      task_id: `fixture-${id}`,
      description: `Sample check ${id}`,
      trigger_event_id: '$trigger',
      agent_name: 'fixture',
      outcome: 'no_report',
      started_at_ms: now + offset - 5000,
      ended_at_ms: now + offset,
      ...metadata,
    },
    ...extra,
  });
const reference = (eventId = ROOT) => ({
  'm.relates_to': { rel_type: 'm.reference', event_id: eventId },
});
const cipher = (id: string, offset: number, extras = {}) =>
  event(id, offset, 'm.room.encrypted', { ...silent, ciphertext: 'placeholder', ...extras });
const fixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME, store: new MemoryStore() });
  const room = new Room(ROOM, mx, ME);
  mx.store.storeRoom(room);
  const live = room.getLiveTimeline().getEvents();
  return { mx, room, live };
};
const mockAuditDecrypt = (mx: MatrixClient) =>
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
    const clear = run(item.getId()!, item.getTs() - now);
    await item.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: clear.event }),
    } as never);
    mx.emit(MatrixEventEvent.Decrypted, item);
  });
const renderRoomAuditWindow = (mx: MatrixClient, room: Room, limit: number) => {
  const filters = {
    room,
    threadId: undefined,
    ignoredUsersSet: new Set<string>(),
    showHiddenEvents: false,
    hideMembershipEvents: false,
    hideNickAvatarEvents: false,
  };
  const setUnreadInfo = vi.fn();
  const markExpansion = vi.fn();
  const scrollToBottomRef = { current: { count: 0, smooth: false } };
  const roomPaginatingBackRef = { current: false };
  const filterOptsRef = { current: filters };
  const roomIdRef = { current: room.roomId };
  const prefetchDepthRef = { current: limit };
  const alive = () => true;
  const beginRoomCacheWrite = () => vi.fn();
  const setRoomHasMoreCachedBack = vi.fn();
  const committedRows: ReturnType<typeof ids>[] = [];
  const hook = renderHook(() => {
    const [timeline, setTimeline] = useState(() => getInitialTimeline(room, limit, filters));
    const handleTimelinePagination = useTimelinePagination(
      mx,
      timeline,
      setTimeline,
      limit,
      filterOptsRef
    );
    const paginate = useRoomPaginationCommandController({
      alive,
      beginRoomCacheWrite,
      handleTimelinePagination,
      mx,
      prefetchDepthRef,
      recalibrateFilterOptsRef: filterOptsRef,
      room,
      roomIdRef,
      roomPaginatingBackRef,
      sessionId: 'fixture',
      setRoomHasMoreCachedBack,
      setTimeline,
      timeline,
    });
    useRoomLiveRenderController({
      ...filters,
      atBottomRef: { current: false },
      atLiveEndRef: { current: true },
      hideActivity: false,
      markLiveExpansionCandidate: markExpansion,
      mx,
      onStoreThreadSummary: vi.fn(),
      paginatingBackRef: roomPaginatingBackRef,
      roomTimelines: timeline.linkedTimelines,
      scrollRef: { current: null },
      scrollToBottomRef,
      setTimeline,
      setUnreadInfo,
      timelineAtLiveEnd: true,
    });
    const rows = getRenderableEvents(
      timeline.linkedTimelines,
      room,
      undefined,
      new Set(),
      false,
      false,
      false
    );
    const range = getVisibleTimelineRange(timeline.range, rows.length, limit);
    const shown = ids(rows.slice(range.start, range.end));
    useLayoutEffect(() => {
      committedRows.push(shown);
    });
    useWindowKeepsNewestRow({
      activeTimelineRange: range,
      eventId: undefined,
      roomRowCount: rows.length,
      setTimeline,
    });
    return { paginate, timeline, setTimeline, shown };
  });
  return { ...hook, committedRows, setUnreadInfo, markExpansion, scrollToBottomRef };
};
const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const deferPage = () => defer<Awaited<ReturnType<MatrixClient['fetchRelations']>>>();
function ThreadAuditHistory({ room }: { room: Room }) {
  const events = useThreadSilentRuns(room, ROOT);
  const runs = useMemo(() => events.flatMap((item) => readSilentRun(item) ?? []), [events]);
  return runs.length ? <SilentRunBreak runs={runs} /> : null;
}
const empty = { hiddenEventIds: new Set<string>() };
const messageData = {
  approvalTimeline: empty,
  threadSummaryTimeline: empty,
  secretRequestTimeline: empty,
  voiceTranscripts: empty,
} as unknown as TimelineMessageData;

const renderProjectedRoom = (
  room: Room,
  projection: RoomRowProjection,
  view: MembershipFoldView,
  indexes: number[],
  windowStart: number,
  readUptoAbsoluteIndex?: number
) =>
  render(
    <>
      {renderTimelineTiles({
        virtualItems: indexes.map((index) => ({
          index,
          key: index,
          start: index * 40,
          end: (index + 1) * 40,
          size: 40,
          lane: 0,
        })),
        roomWindowRows: projection.rows.slice(windowStart),
        windowStart,
        roomRowEntries: projection.entries,
        readUptoAbsoluteIndex,
        membershipFolds: { view, toggle: vi.fn() },
        ignoredUsersSet: new Set(),
        showHiddenEvents: false,
        timelineSet: room.getUnfilteredTimelineSet(),
        focusItem: undefined,
        messageData,
        renderEvent: ({ eventId }) => <span>{eventId}</span>,
        isQuietMarkerRow: () => false,
        measureElement: vi.fn(),
      })}
    </>
  );

afterEach(cleanup);

describe('silent scheduled audits', () => {
  it('validates the version, required fields and timestamps; routes either thread marker out of Classic', () => {
    const { room } = fixture();
    const roomRun = run('$room-run', 10, { description: 99, prompt_preview: 'Sample prompt' });
    const threadRuns = [
      run('$relation', 20, {}, reference()),
      run('$thread-id', 30, { thread_id: ROOT }),
    ];
    const visible = (candidate: MatrixEvent) =>
      isRenderableEvent(candidate, room, undefined, new Set(), true, false, false, true);
    expect(readSilentRun(roomRun)).toMatchObject({
      description: undefined,
      taskId: 'fixture-$room-run',
      outcome: 'no_report',
      prompt: 'Sample prompt',
    });
    expect(visible(roomRun)).toBe(true);
    expect(threadRuns.some(visible)).toBe(false);
    expect(isRowlessTimelineEvent(roomRun)).toBe(false);
    expect(getTimelineMessageKind(roomRun.getType())).toBeUndefined();
    for (const invalid of [
      { version: 2 },
      { trigger_event_id: null },
      { ended_at_ms: Infinity },
      { outcome: 'unknown' },
    ]) {
      const event = run('$invalid', 40, invalid);
      expect(readSilentRun(event)).toBeUndefined();
      expect(isRowlessTimelineEvent(event)).toBe(true);
    }
  });

  it('folds and renders a silent trigger audit like a schedule audit', () => {
    const audit = run(
      '$trigger-audit',
      10,
      { task_id: 'tr_demo', prompt_preview: 'Inspect the sample sensor' },
      { 'com.mindroom.source_kind': 'reactive_trigger' }
    );
    const parsed = readSilentRun(audit);
    expect(parsed).toMatchObject({ taskId: 'tr_demo', outcome: 'no_report' });
    const [fold] = planSilentRunFolds([audit], () => false);
    expect(fold?.runs).toEqual([parsed]);
    render(<SilentRunBreak runs={fold!.runs} viewerId={ME} />);
    fireEvent.click(screen.getByRole('button', { name: /1 silent check/ }));
    expect(screen.getByText('Inspect the sample sensor')).toBeTruthy();
    expect(screen.getByText('No report')).toBeTruthy();
  });

  it('leaves room and thread activity, the unread dot, and notifications alone; push suppression by itself still allows unread', () => {
    const { mx, room, live } = fixture();
    const root = event(ROOT, 10);
    live.push(root);
    vi.spyOn(room, 'getEventReadUpTo').mockReturnValue(ROOT);
    vi.spyOn(room, 'getMyMembership').mockReturnValue(KnownMembership.Join);
    vi.spyOn(room, 'findEventById').mockImplementation((id) =>
      live.find((candidate) => candidate.getId() === id)
    );
    const encrypted = event('$encrypted-audit', 40, 'm.room.encrypted', silent);
    const audits = [
      run('$run', 20),
      event('$trigger', 30, 'io.mindroom.scheduled.trigger', silent),
      encrypted,
    ];
    const bundle = { 'm.relations': { 'm.thread': { latest_event: encrypted.event } } };
    vi.spyOn(root, 'getUnsigned').mockReturnValue(bundle);
    live.push(...audits);
    expect(getRoomActivityTimestamp(room)).toBe(now + 10);
    expect(getThreadLastActivityTs(room, ROOT)).toBe(now + 10);
    expect(roomHaveUnread(mx, room)).toBe(false);
    for (const audit of audits)
      expect(readMessageNotice(mx, room, audit, now + 50)).toBeUndefined();
    live.push(event('$ordinary-quiet', 50, 'm.room.encrypted', quiet));
    expect(roomHaveUnread(mx, room)).toBe(true);
    expect(getRoomActivityTimestamp(room)).toBe(now + 50);
  });

  it('requests decryption for a room audit hidden behind a newer message on first open and for a live audit', async () => {
    const { mx, room } = fixture();
    const first = cipher('$earlier-audit', 10);
    const latest = event('$ordinary', 20);
    const newAudit = cipher('$new-audit', 30);
    const rows = room.getUnfilteredTimelineSet();
    const append = (item: MatrixEvent) => rows.addLiveEvent(item, { addToState: false });
    [first, latest].forEach(append);
    const decrypt = mockAuditDecrypt(mx);
    const { result, setUnreadInfo, markExpansion, scrollToBottomRef } = renderRoomAuditWindow(
      mx,
      room,
      20
    );
    expect(result.current.shown).toEqual(['$ordinary']);
    await waitFor(() => expect(result.current.shown).toEqual(['$earlier-audit', '$ordinary']));
    act(() => append(newAudit));
    await waitFor(() =>
      expect(result.current.shown).toEqual(['$earlier-audit', '$ordinary', '$new-audit'])
    );
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([first, newAudit]);
    expect(setUnreadInfo).not.toHaveBeenCalled();
    expect(markExpansion).not.toHaveBeenCalled();
    expect(scrollToBottomRef.current.count).toBe(0);
  });

  it('keeps the scroll window stable when a backward audit decrypts before the rest of its page', async () => {
    const { mx, room } = fixture();
    const roomSet = room.getUnfilteredTimelineSet();
    const existing = Array.from({ length: 100 }, (_, index) => event(`$room-${index}`, index + 1));
    existing.forEach((item) => roomSet.addLiveEvent(item, { addToState: false }));
    room.getLiveTimeline().setPaginationToken('page-start', Direction.Backward);
    const historical = cipher('$past-audit', 0);
    const other = event('$past-message', -1, 'm.room.encrypted', { ciphertext: 'other sample' });
    const auditKey = defer<void>();
    const messageKey = defer<void>();
    const decryptEvent = vi.fn(async (item: MatrixEvent) => {
      const audit = item.getId() === historical.getId();
      await (audit ? auditKey.promise : messageKey.promise);
      const clear = audit ? run('$past-audit', 0) : event('$past-message', -1);
      return { clearEvent: wire(clear) };
    });
    const crypto = { decryptEvent } as never;
    vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      if (item.shouldAttemptDecryption()) await item.attemptDecryption(crypto);
      else await item.getDecryptionPromise();
    });
    const cached = vi.spyOn(eventRepository, 'loadRoomCachedPaginationSnapshot').mockResolvedValue({
      cachedBeforeToken: undefined,
      events: [],
      hasMoreCachedBack: false,
      status: 'cache-miss',
    });
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: 'page-start',
      end: 'page-end',
      chunk: [wire(historical), wire(other)],
    });
    const { result } = renderRoomAuditWindow(mx, room, 20);
    act(() =>
      result.current.setTimeline((timeline) => ({ ...timeline, range: { start: 0, end: 100 } }))
    );
    let page!: Promise<void>;
    try {
      act(() => {
        page = result.current.paginate(true);
      });
      await waitFor(() => expect(decryptEvent).toHaveBeenCalledTimes(2));
      await act(async () => auditKey.resolve());
      expect(room.findEventById('$past-audit')?.getType()).toBe(SILENT_SCHEDULE_RUN_EVENT_TYPE);
      expect(room.findEventById('$past-message')?.isBeingDecrypted()).toBe(true);
      expect(result.current.timeline.range).toEqual({ start: 0, end: 100 });
      expect(result.current.shown).toEqual(ids(existing));
    } finally {
      await act(async () => {
        auditKey.resolve();
        messageKey.resolve();
        await page;
      });
      cached.mockRestore();
    }
    expect(result.current.timeline.range).toEqual({ start: 2, end: 102 });
    expect(result.current.shown).toEqual(ids(existing));
  });

  it('grows the initial room window once after its encrypted audits finish as a batch', async () => {
    const { mx, room } = fixture();
    const first = cipher('$batch-first', 10);
    const last = cipher('$batch-last', 20);
    const append = (item: MatrixEvent) =>
      room.getUnfilteredTimelineSet().addLiveEvent(item, { addToState: false });
    [first, last, event('$batch-tail', 30)].forEach(append);
    const keys = [defer<void>(), defer<void>()];
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      const key = item === first ? keys[0]! : keys[1]!;
      await key.promise;
      const clear = run(item.getId()!, item.getTs() - now);
      await item.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: wire(clear) }),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });
    const { result } = renderRoomAuditWindow(mx, room, 20);
    const initial = result.current.timeline;
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([first, last]);
    expect(result.current.shown).toEqual(['$batch-tail']);
    await act(async () => keys[0]!.resolve());
    expect(first.getType()).toBe(SILENT_SCHEDULE_RUN_EVENT_TYPE);
    expect(result.current.timeline).toBe(initial);
    expect(result.current.shown).toEqual(['$batch-tail']);
    await act(async () => keys[1]!.resolve());
    expect(result.current.timeline.range).toEqual({ start: 0, end: 3 });
    expect(result.current.shown).toEqual(['$batch-first', '$batch-last', '$batch-tail']);
  });

  it('keeps the newest message in every commit when an initial audit gets its key late', async () => {
    const { mx, room } = fixture();
    const waiting = cipher('$waiting-audit', 10);
    const ready = cipher('$ready-audit', 20);
    const newest = event('$newest', 30);
    for (const item of [waiting, ready, newest]) {
      room.getUnfilteredTimelineSet().addLiveEvent(item, { addToState: false });
    }
    const decrypt = mockAuditDecrypt(mx).mockImplementationOnce(async (item) => {
      await item.attemptDecryption({
        decryptEvent: () =>
          Promise.reject(
            new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key')
          ),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });
    const { result, committedRows } = renderRoomAuditWindow(mx, room, 20);
    await waitFor(() => expect(result.current.shown).toEqual(['$ready-audit', '$newest']));
    expect(waiting.isDecryptionFailure()).toBe(true);
    expect(result.current.timeline.range).toEqual({ start: 0, end: 2 });
    const commitsBeforeKey = committedRows.length;

    await act(async () => decrypt(waiting));
    expect(result.current.timeline.range).toEqual({ start: 0, end: 3 });
    // A repaint followed by the newest-row fallback would also reach end=3, but the first commit
    // would drop the newest message and move the scroll anchor before the fallback ran.
    expect(committedRows.slice(commitsBeforeKey)).toEqual([
      ['$waiting-audit', '$ready-audit', '$newest'],
    ]);
  });

  it('decrypts marked thread references in the initial room scan and in live arrivals without a history copy', async () => {
    const { mx, room } = fixture();
    const root = event(ROOT, 0);
    const laterMessage = event('$ordinary', 20);
    const beforeOpen = cipher('$thread-audit', 10, reference());
    const afterOpen = cipher('$live-thread-audit', 30, reference());
    const elsewhere = cipher('$elsewhere', 15, reference('$different'));
    const roomSet = room.getUnfilteredTimelineSet();
    const append = (item: MatrixEvent) => roomSet.addLiveEvent(item, { addToState: false });
    [root, beforeOpen, elsewhere, laterMessage].forEach(append);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const decrypt = mockAuditDecrypt(mx);
    const { result } = renderHook(() => {
      const runs = useThreadSilentRuns(room, ROOT);
      return projectThreadSilentRuns([root, laterMessage], runs, ROOT, undefined, new Set());
    });
    await waitFor(() =>
      expect(ids(result.current.rows)).toEqual([ROOT, '$thread-audit', '$ordinary'])
    );
    expect(result.current.view.breaks.has('$thread-audit')).toBe(true);
    act(() => append(afterOpen));
    await waitFor(() =>
      expect(ids(result.current.rows)).toEqual([
        ROOT,
        '$thread-audit',
        '$ordinary',
        '$live-thread-audit',
      ])
    );
    expect(result.current.view.breaks.has('$live-thread-audit')).toBe(true);
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([beforeOpen, afterOpen]);
  });

  it('keeps a live audit hidden when a content-only redaction arrives before its key, after history is complete', async () => {
    const { mx, room } = fixture();
    const history = deferPage();
    vi.spyOn(mx, 'fetchRelations').mockReturnValue(history.promise);
    const key = defer<void>();
    const id = '$pending-audit';
    const encrypted = cipher(id, 10, reference());
    const plaintext = run(id, 10, {}, reference());
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      await item.attemptDecryption({
        decryptEvent: async () => {
          await key.promise;
          return { clearEvent: wire(plaintext) };
        },
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });

    render(<ThreadAuditHistory room={room} />);
    await act(async () => history.resolve({ chunk: [] }));
    act(() => room.getUnfilteredTimelineSet().addLiveEvent(encrypted, { addToState: false }));
    expect(decrypt).toHaveBeenCalledWith(encrypted);
    expect(encrypted.isBeingDecrypted()).toBe(true);
    const redaction = event('$redacts-pending-audit', 20, 'm.room.redaction', { redacts: id });
    expect(redaction.event.redacts).toBeUndefined();
    act(() => {
      mx.emit(ClientEvent.Event, redaction);
    });
    await act(async () => {
      key.resolve();
      await decrypt.mock.results[0]?.value;
    });
    expect(screen.queryByRole('button', { name: /silent check/ })).toBeNull();
    expect(encrypted.isRedacted()).toBe(true);
  });

  it.each(['room', 'thread'])(
    'renders a single %s audit as one collapsed row, then opens directly to all details',
    (surface) => {
      const { room } = fixture();
      const audits = [
        run(
          '$solo',
          10,
          { content_truncated: true, prompt_preview: 'Inspect the sample sensor' },
          {
            'io.mindroom.tool_trace': {
              version: 3,
              events: [
                { tool_name: 'read_sensor', tool_call_id: 'read', type: 'tool_call_started' },
                {
                  tool_name: 'read_sensor',
                  tool_call_id: 'read',
                  type: 'tool_call_completed',
                  is_error: true,
                  result_preview: 'Sensor offline',
                },
                { tool_name: 'record_status' },
              ],
            },
            'io.mindroom.ai_run': {
              version: 1,
              model: { id: 'example-model' },
              usage: { input_tokens: 50, output_tokens: 10 },
              cost: { usd: 0.02 },
            },
          }
        ),
      ];
      const rows = [event(ROOT, 0), ...audits, event('$after', 20)];
      const entries = rows.map((event, absoluteIndex) => ({ event, absoluteIndex }));
      const view = viewMembershipFolds(
        [],
        () => false,
        planSilentRunFolds(rows, () => false)
      );
      const projection = projectRoomRows(rows, entries, view);
      const thread = surface === 'thread';
      const sizing = timelineRowSizing(
        thread
          ? { threadId: ROOT, threadEvents: rows, silentRuns: view, compactLayout: false }
          : {
              roomRowsRef: { current: rows },
              membershipFoldsRef: { current: view },
              compactLayout: false,
            }
      );
      expect(sizing.estimateSize(1)).toBe(26.5);
      const tiles = renderTimelineTiles({
        virtualItems: rows.map((event, index) => ({
          index,
          key: event.getId()!,
          size: 40,
          start: index * 40,
          end: (index + 1) * 40,
          lane: 0,
        })),
        ...(thread
          ? { threadId: ROOT, threadEvents: rows, silentRuns: view }
          : {
              roomWindowRows: rows,
              membershipFolds: { view, toggle: vi.fn() },
              roomRowEntries: projection.entries,
              readUptoAbsoluteIndex: 0,
            }),
        ignoredUsersSet: new Set(),
        showHiddenEvents: false,
        timelineSet: room.getUnfilteredTimelineSet(),
        focusItem: undefined,
        messageData,
        renderEvent: ({ eventId }) => <div>{eventId}</div>,
        isQuietMarkerRow: () => false,
        measureElement: vi.fn(),
      });
      render(<>{tiles}</>);
      const pill = screen.getByRole('button', { name: /1 silent check.*1 tool error/ });
      expect(pill.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('Inspect the sample sensor')).toBeNull();
      expect(pill.closest('[data-index]')?.textContent).not.toContain('New Messages');
      fireEvent.click(pill);
      expect(pill.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('Inspect the sample sensor')).toBeTruthy();
      expect(screen.getByText('Some details were truncated.')).toBeTruthy();
      expect(screen.getByText('No report')).toBeTruthy();
      expect(screen.getByText('fixture-$solo')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Copy ID' })).toBeTruthy();
      expect(screen.getByText(/Example Model.*60 tokens/)).toBeTruthy();
      expect(screen.getByText(/\$0\.02/)).toBeTruthy();
      expect(screen.getAllByText('read_sensor')).toHaveLength(1);
      expect(screen.getByText('record_status')).toBeTruthy();
    }
  );

  it.each([0, 2])(
    'dates an audit after a closed membership fold (window starts at %i)',
    (start) => {
      const { room } = fixture();
      const monday = new Date(2026, 10, 9, 12).getTime() - now;
      const tuesday = new Date(2026, 10, 10, 12).getTime() - now;
      const rows = [
        event('$monday', monday),
        ...[1, 2, 3].map(
          (n) =>
            new MatrixEvent({
              ...wire(event(`$member-${n}`, tuesday + n, 'm.room.member', { membership: 'join' })),
              state_key: `@member${n}:example.org`,
            })
        ),
        run('$tuesday-audit', tuesday + 10),
        event('$tuesday-message', tuesday + 20),
      ];
      const isSkipped = () => false;
      const view = viewMembershipFolds(
        planMembershipFolds(rows, { isSkipped, pinnedIds: new Set() }),
        () => false,
        planSilentRunFolds(rows, isSkipped)
      );
      const projection = projectRoomRows(
        rows,
        rows.map((event, absoluteIndex) => ({ event, absoluteIndex })),
        view
      );
      expect(ids(projection.rows)).toEqual([
        '$monday',
        '$member-1',
        '$tuesday-audit',
        '$tuesday-message',
      ]);
      const { estimateSize } = timelineRowSizing({
        compactLayout: false,
        roomRowsRef: { current: projection.rows },
        activeRangeRef: { current: { start, end: projection.rows.length } },
        membershipFoldsRef: { current: view },
      });
      renderProjectedRoom(room, projection, view, [2 - start, 3 - start], start);

      const date = screen.getByRole('separator');
      const auditRow = screen
        .getByRole('button', { name: /1 silent check/ })
        .closest('[data-room-row-index]');
      expect(date.closest('[data-room-row-index]')).toBe(auditRow);
      expect(estimateSize(2 - start)).toBe(26.5 + DAY_DIVIDER_ESTIMATE_PX);
    }
  );

  it.each(['room', 'thread'])(
    'estimates a day divider only when a %s audit begins a new day',
    (surface) => {
      const audit = run('$day-fold', new Date(2026, 10, 12, 12).getTime() - now);
      const previous = (day: number) =>
        event('$previous-day', new Date(2026, 10, day, 10).getTime() - now);
      const estimate = (day: number) => {
        const rows = [previous(day), audit];
        const view = viewMembershipFolds(
          [],
          () => false,
          planSilentRunFolds(rows, () => false)
        );
        return timelineRowSizing({
          compactLayout: false,
          ...(surface === 'thread'
            ? { threadId: ROOT, threadEvents: rows, silentRuns: view }
            : { roomRowsRef: { current: rows }, membershipFoldsRef: { current: view } }),
        }).estimateSize(1);
      };
      const sameDay = estimate(12);
      expect(sameDay).toBe(26.5);
      expect(estimate(11)).toBe(sameDay + DAY_DIVIDER_ESTIMATE_PX);
    }
  );

  it.each([
    ['@visitor:example.org', '@visitor:example.org'],
    ['@mindroom_sample:elsewhere.org', '@mindroom_sample:elsewhere.org'],
    ['@mindroom_sample:example.org', '@sample'],
  ])('attributes an audit from %s to %s', (sender, label) => {
    const item = new MatrixEvent({
      ...wire(run('$attribution', 10, { agent_name: 'sample', description: undefined })),
      sender,
    });
    const audit = readSilentRun(item)!;
    expect(audit.sender).toBe(sender);
    render(<SilentRunBreak runs={[audit]} viewerId={ME} />);
    fireEvent.click(screen.getByRole('button', { name: `1 silent check · ${label}` }));
    expect(screen.getAllByText(label)).toHaveLength(2);
    if (label !== '@sample') expect(screen.queryByText('@sample')).toBeNull();
  });

  it('shows each completed execution of a reused call ID in wire order, including its failure', () => {
    const call = { tool_name: 'sample_sensor', tool_call_id: 'reused' };
    const audit = readSilentRun(
      run(
        '$reused',
        10,
        {},
        {
          'io.mindroom.tool_trace': {
            version: 3,
            events: [
              { ...call, type: 'tool_call_started' },
              { ...call, type: 'tool_call_completed', is_error: true, result_preview: 'Offline' },
              { ...call, type: 'tool_call_started' },
              { tool_name: 'check_power', type: 'tool_call_completed' },
              { ...call, type: 'tool_call_completed', result_preview: 'Sample read' },
            ],
          },
        }
      )
    )!;
    render(<SilentRunBreak runs={[audit]} />);
    fireEvent.click(screen.getByRole('button', { name: /1 silent check.*1 tool error/ }));
    const steps = screen.getAllByText(/^(sample_sensor|check_power)$/);
    expect(
      steps.map((node) => [
        node.textContent,
        node.closest('[data-live-step]')?.getAttribute('data-live-step'),
      ])
    ).toEqual([
      ['sample_sensor', 'failed'],
      ['check_power', 'done'],
      ['sample_sensor', 'done'],
    ]);
    screen
      .getAllByRole('button', { name: /sample_sensor/ })
      .forEach((button) => fireEvent.click(button));
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText('Sample read')).toBeTruthy();
  });

  it('shows the truncation notice when only the tool trace was truncated', () => {
    const audit = readSilentRun(
      run(
        '$trace-truncated',
        10,
        {},
        {
          'io.mindroom.tool_trace': { version: 3, content_truncated: true },
        }
      )
    )!;
    expect(audit.truncated).toBe(true);
    render(<SilentRunBreak runs={[audit]} />);
    fireEvent.click(screen.getByRole('button', { name: /1 silent check/ }));
    expect(screen.getByText('Some details were truncated.')).toBeTruthy();
  });

  it.each([
    { windowStart: 0, readUpto: 0, showsDivider: false },
    { windowStart: 3, readUpto: 1, showsDivider: true },
  ])(
    'preserves the unread boundary across an offscreen audit: %j',
    ({ windowStart, readUpto, showsDivider }) => {
      const { room } = fixture();
      const rows = [
        event('$last-read', 10),
        event('$earlier-message', 20),
        run('$fold-before-window', 30),
        event('$mounted-message', 40),
      ];
      const view = viewMembershipFolds(
        [],
        () => false,
        planSilentRunFolds(rows, () => false)
      );
      const projection = projectRoomRows(
        rows,
        rows.map((event, absoluteIndex) => ({ event, absoluteIndex })),
        view
      );
      renderProjectedRoom(room, projection, view, [3 - windowStart], windowStart, readUpto);
      expect(!!screen.queryByText('New Messages')).toBe(showsDivider);
      expect(screen.getByText('$mounted-message')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /silent check/ })).toBeNull();
    }
  );

  it('folds the window as a unit and shows the newest ten runs before the full list and inline sub-disclosure', () => {
    const { room } = fixture();
    const rows = Array.from({ length: 12 }, (_, index) =>
      run(
        `$${index}`,
        index,
        { outcome: 'suppressed' },
        index
          ? {}
          : {
              'io.mindroom.tool_trace': {
                version: 2,
                events: [{ tool_name: 'compare_samples', is_error: true }],
              },
            }
      )
    );
    const view = viewMembershipFolds(
      [],
      () => false,
      planSilentRunFolds(rows, () => false)
    );
    const projection = projectRoomRows(rows, [], view);
    expect(ids(projection.rows)).toEqual(['$0']);
    expect(rowRangeOfLoaded(projection, { start: 3, end: 6 })).toEqual({ start: 0, end: 1 });
    render(
      <>
        {renderTimelineTiles({
          virtualItems: [{ index: 0, key: '$0', size: 26, start: 0, end: 26, lane: 0 }],
          roomWindowRows: projection.rows,
          membershipFolds: { view, toggle: vi.fn() },
          ignoredUsersSet: new Set(),
          showHiddenEvents: false,
          timelineSet: room.getUnfilteredTimelineSet(),
          focusItem: undefined,
          messageData,
          renderEvent: () => null,
          isQuietMarkerRow: () => false,
          measureElement: vi.fn(),
        })}
      </>
    );
    fireEvent.click(screen.getByRole('button', { name: /12 silent checks.*1 tool error/ }));
    expect(screen.getAllByRole('button', { name: /Sample check/ })).toHaveLength(10);
    expect(screen.getAllByRole('button', { name: /Sample check/ })[0]?.textContent).toContain(
      '$11'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12 runs' }));
    expect(screen.getAllByRole('button', { name: /Sample check/ })).toHaveLength(12);
    const item = screen.getByRole('button', { name: /Sample check \$0.*1 tool error/ });
    const time = item.querySelectorAll('bdi')[1]?.textContent;
    fireEvent.click(item);
    expect(item.getAttribute('aria-expanded')).toBe('true');
    const row = within(item.parentElement!);
    expect(row.getByText('Hidden by hook')).toBeTruthy();
    expect(row.getAllByText('Sample check $0')).toHaveLength(1);
    expect(row.getAllByText(time!)).toHaveLength(1);
    expect(row.getByText('compare_samples')).toBeTruthy();
    fireEvent.click(item);
    expect(row.queryByText('compare_samples')).toBeNull();
  });

  it('shows a shared task and sender once and leaves only times and stats on its run buttons', () => {
    const audit = (id: string, offset: number) =>
      readSilentRun(
        run(
          id,
          offset,
          { description: 'Check sample battery' },
          {
            'io.mindroom.tool_trace': { version: 2, events: [{ tool_name: 'read_sample' }] },
          }
        )
      )!;
    render(
      <SilentRunBreak runs={[audit('$same-first', 0), audit('$same-last', 60_000)]} viewerId={ME} />
    );
    fireEvent.click(screen.getByRole('button', { name: /2 silent checks/ }));
    const items = screen.getAllByRole('button', { name: /1 tool/ });
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).not.toContain('Check sample battery');
    fireEvent.click(items[0]!);
    expect(screen.getAllByText('Check sample battery')).toHaveLength(1);
    expect(screen.getAllByText('@fixture')).toHaveLength(1);
  });

  it('publishes multiple relations pages only when complete without delaying live audits', async () => {
    const { mx, room, live } = fixture();
    const last = deferPage();
    const first = cipher('$first-page', 20, reference());
    const decode = mockAuditDecrypt(mx);
    live.push(run('$initial-live', 30, {}, reference()));
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({
        chunk: [wire(first)],
        next_batch: 'older',
      })
      .mockReturnValueOnce(last.promise);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    expect(ids(result.current)).toEqual(['$initial-live']);
    const initial = result.current;
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(decode).toHaveBeenCalledTimes(1);
    expect(result.current).toBe(initial);
    act(() => {
      mx.emit(ClientEvent.Event, run('$new-live', 40, {}, reference()));
    });
    expect(ids(result.current)).toEqual(['$initial-live', '$new-live']);
    await act(async () => last.resolve({ chunk: [wire(run('$last-page', 10, {}, reference()))] }));
    expect(ids(result.current).sort()).toEqual([
      '$first-page',
      '$initial-live',
      '$last-page',
      '$new-live',
    ]);
  });

  it('merges live events and paged Matrix references, filters after decryption, deduplicates and interleaves', async () => {
    const { mx, room, live } = fixture();
    const first = run('$audit-early', 10, {}, reference());
    const current = run('$audit-live', 30, { thread_id: ROOT });
    const encrypted = event('$cipher', 20, 'm.room.encrypted', {
      ...reference(),
      ...silent,
      ciphertext: 'placeholder',
    });
    const unrelated = event('$unrelated', 29, 'm.room.encrypted', reference());
    const wrong = run('$elsewhere', 11, {}, reference('$different'));
    live.push(current);
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({
        chunk: [current, first, wrong, unrelated].map(wire),
        next_batch: 'next',
      })
      .mockResolvedValueOnce({ chunk: [wire(encrypted)] });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      if (!item.isEncrypted()) return;
      const clear = run('$cipher', 20);
      await item.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: clear.event }),
      } as never);
    });
    const hook = renderHook(({ root }) => useThreadSilentRuns(room, root), {
      initialProps: { root: ROOT },
    });
    await waitFor(() =>
      expect(ids(hook.result.current).sort()).toEqual(['$audit-early', '$audit-live', '$cipher'])
    );
    const options = expect.objectContaining({
      dir: 'b',
      limit: 100,
      abortSignal: expect.any(AbortSignal),
    });
    expect(fetch).toHaveBeenNthCalledWith(1, ROOM, ROOT, 'm.reference', null, options);
    expect(fetch.mock.calls[1]?.[4]?.from).toBe('next');
    expect(decrypt.mock.calls.some(([item]) => item.getId() === '$unrelated')).toBe(false);
    const fresh = run('$audit-new', 35, {}, reference());
    act(() => {
      room.emit(RoomEvent.Timeline, fresh, room, false, false, {
        liveEvent: true,
        timeline: room.getLiveTimeline(),
      });
    });
    const projection = projectThreadSilentRuns(
      [event(ROOT, 0), event('$reply', 25)],
      hook.result.current,
      ROOT,
      undefined,
      new Set()
    );
    expect(ids(projection.rows)).toEqual([ROOT, '$audit-early', '$reply', '$audit-live']);
    expect(projection.foldedRows.get('$cipher')).toBe(1);
    expect(projection.foldedRows.get('$audit-new')).toBe(3);
    hook.rerender({ root: '$different' });
    expect(hook.result.current).toEqual([]);
  });

  it('authorizes detached sync redactions against the SDK target, even when the page arrives later', async () => {
    const { mx, room } = fixture();
    const old = run('$detached', 30, { prompt_preview: 'Sample details' }, reference());
    const other = run('$retained', 10, {}, reference());
    const removedBeforeArrival = run('$removed-in-flight', 5, {}, reference());
    const visitor = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...wire(event('$power', 0, 'm.room.power_levels', { redact: 50, users_default: 0 })),
        state_key: '',
      }),
      new MatrixEvent({
        ...wire(event('$member', 0, 'm.room.member', { membership: 'join' })),
        sender: visitor,
        state_key: visitor,
      }),
    ]);
    const late = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(old)], next_batch: 'older' })
      .mockReturnValueOnce(late.promise);
    const hook = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const detached = room.getKnownEvent('$detached');
    expect(detached).toBeDefined();
    expect(room.getTimelineForEvent('$detached')).toBeNull();

    const target = { redacts: '$detached' };
    const pending = event('~redaction', 40, 'm.room.redaction', target);
    pending.setStatus(EventStatus.SENDING);
    const deny = (id: string, victim: string) =>
      new MatrixEvent({
        ...wire(event(id, 40, 'm.room.redaction', { redacts: victim })),
        sender: visitor,
        redacts: victim,
      });
    act(() => {
      mx.emit(ClientEvent.Event, pending);
      mx.emit(ClientEvent.Event, event('$not-redaction', 41, 'm.room.message', target));
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          ...wire(event('$other-room', 42, 'm.room.redaction', target)),
          room_id: '!other:example.org',
        })
      );
      mx.emit(ClientEvent.Event, deny('$denied', '$detached'));
      mx.emit(ClientEvent.Event, deny('$early-denied', '$retained'));
      mx.emit(
        ClientEvent.Event,
        event('$early-allowed', 42, 'm.room.redaction', {
          redacts: '$removed-in-flight',
        })
      );
    });
    expect(readSilentRun(detached!)?.prompt).toBe('Sample details');
    act(() => {
      mx.emit(ClientEvent.Event, event('$redaction', 43, 'm.room.redaction', target));
    });
    expect(hook.result.current).toEqual([]);
    expect(room.getKnownEvent('$detached')?.isRedacted()).toBe(true);
    await act(async () => late.resolve({ chunk: [old, other, removedBeforeArrival].map(wire) }));
    expect(ids(hook.result.current)).toEqual(['$retained']);
    expect(room.getKnownEvent('$removed-in-flight')?.isRedacted()).toBe(true);
    hook.unmount();
    expect(room.getKnownEvent('$detached')).toBeUndefined();
    expect(room.getKnownEvent('$retained')).toBeUndefined();
  });

  it('removes an open detached audit card when recovery redacts its target without emitting a room redaction', async () => {
    const { mx, room } = fixture();
    const audit = run('$recovered', 10, { prompt_preview: 'Sample recovered prompt' }, reference());
    const visitor = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...wire(event('$power', 0, 'm.room.power_levels', { redact: 50, users_default: 0 })),
        state_key: '',
      }),
      new MatrixEvent({
        ...wire(event('$member', 0, 'm.room.member', { membership: 'join' })),
        sender: visitor,
        state_key: visitor,
      }),
    ]);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [wire(audit)] });
    const onRoomRedaction = vi.fn();
    room.on(RoomEvent.Redaction, onRoomRedaction);
    const view = render(<ThreadAuditHistory room={room} />);
    fireEvent.click(await screen.findByRole('button', { name: /1 silent check/ }));
    expect(screen.getByText('Sample recovered prompt')).toBeTruthy();
    const target = room.getKnownEvent('$recovered');
    expect(target).toBeDefined();
    expect(room.getTimelineForEvent('$recovered')).toBeNull();

    const redaction = (id: string, sender: string) =>
      new MatrixEvent({
        ...wire(event(id, 20, 'm.room.redaction')),
        sender,
        redacts: '$recovered',
      });
    await act(async () => {
      mx.emit(ClientEvent.Event, redaction('$denied', visitor));
    });
    expect(target?.isRedacted()).toBe(false);
    expect(screen.getByText('Sample recovered prompt')).toBeTruthy();

    await act(async () => {
      room.tryApplyRedaction(redaction('$recovery', audit.getSender()!), [], false);
    });
    expect(onRoomRedaction).not.toHaveBeenCalled();
    expect(target?.isRedacted()).toBe(true);
    expect(screen.queryByText('Sample recovered prompt')).toBeNull();
    expect(screen.queryByRole('button', { name: /silent check/ })).toBeNull();
    view.unmount();
    expect(room.getKnownEvent('$recovered')).toBeUndefined();
  });

  it('filters ignored and invalid carriers even if the SDK put them in ordinary thread rows', async () => {
    const { mx, room } = fixture();
    const ignoredAudit = run('$ignored-audit', 10, {}, reference());
    const invalidAudit = run('$future-version', 15, { version: 2 }, reference());
    const markedCiphertext = cipher('$marked-ciphertext', 20, reference());
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
      chunk: [ignoredAudit, invalidAudit].map(wire),
    });
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(result.current)).toEqual(['$ignored-audit']));
    const projection = projectThreadSilentRuns(
      [event(ROOT, 0), ignoredAudit, invalidAudit, markedCiphertext, event('$reply', 30)],
      result.current,
      ROOT,
      undefined,
      new Set([ignoredAudit.getSender()!])
    );
    expect(ids(projection.rows)).toEqual([ROOT, '$reply']);
    expect(projection.view.breaks.size).toBe(0);
  });

  it('replaces detached history after a room timeline reset and drops results from the aborted page', async () => {
    const { mx, room } = fixture();
    const stale = run('$stale-audit', 10, {}, reference());
    const redacted = run('$redacted-during-reset', 11, {}, reference());
    const late = run('$late-audit', 5, {}, reference());
    const fresh = run('$current-audit', 20, {}, reference());
    const inFlight = deferPage();
    const refreshed = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(stale), wire(redacted)] })
      .mockReturnValueOnce(inFlight.promise)
      .mockReturnValueOnce(refreshed.promise);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() =>
      expect(ids(result.current)).toEqual(['$stale-audit', '$redacted-during-reset'])
    );
    const previous = result.current;
    act(() => room.resetLiveTimeline('first-gap', null));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(previous);
    await act(async () => {
      room.tryApplyRedaction(
        new MatrixEvent({
          ...wire(event('$redaction-during-reset', 12, 'm.room.redaction')),
          redacts: redacted.getId(),
        }),
        [],
        false
      );
    });
    expect(ids(result.current)).toEqual(['$stale-audit']);
    const afterRedaction = result.current;
    const signal = fetch.mock.calls[1]?.[4]?.abortSignal;
    act(() => room.resetLiveTimeline('new-gap', null));
    expect(signal?.aborted).toBe(true);
    expect(result.current).toBe(afterRedaction);
    expect(fetch.mock.calls[2]?.[4]).toMatchObject({ limit: 100 });
    expect(fetch.mock.calls[2]?.[4]?.from).toBeUndefined();
    await act(async () => inFlight.resolve({ chunk: [wire(late)] }));
    expect(result.current).toBe(afterRedaction);
    await act(async () => refreshed.resolve({ chunk: [wire(fresh), wire(redacted)] }));
    expect(ids(result.current)).toEqual(['$current-audit']);
    expect(room.getKnownEvent('$stale-audit')).toBeUndefined();
    expect(room.getKnownEvent('$late-audit')).toBeUndefined();
  });

  it('keeps and watches published thread audits when a timeline reset refresh fails', async () => {
    const { mx, room } = fixture();
    const visible = run('$visible-audit', 10, {}, reference());
    const fresh = run('$fresh-audit', 20, {}, reference());
    const firstPage = deferPage();
    const retryTail = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(visible)] })
      .mockReturnValueOnce(firstPage.promise)
      .mockResolvedValueOnce({ chunk: [wire(fresh)], next_batch: 'older' })
      .mockReturnValueOnce(retryTail.promise);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(result.current)).toEqual(['$visible-audit']));
    const previous = result.current;
    act(() => room.resetLiveTimeline('gap', null));
    await act(async () => firstPage.reject(new Error('Offline')));
    expect(result.current).toBe(previous);

    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    await act(async () => retryTail.reject(new Error('Offline again')));
    expect(ids(result.current)).toEqual(['$visible-audit', '$fresh-audit']);

    await act(async () => {
      room.tryApplyRedaction(
        new MatrixEvent({
          ...wire(event('$confirmed-redaction', 30, 'm.room.redaction')),
          redacts: visible.getId(),
        }),
        [],
        false
      );
    });
    expect(ids(result.current)).toEqual(['$fresh-audit']);
  });

  it('resumes the failed Matrix cursor on reconnect without losing earlier results and aborts on thread change', async () => {
    const { mx, room } = fixture();
    const first = run('$recent', 30, {}, reference());
    const missing = run('$missing', 20, {}, reference());
    const old = run('$old', 10, {}, reference());
    const offline = deferPage();
    const stale = deferPage();
    const next = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(first)], next_batch: 'older' })
      .mockReturnValueOnce(offline.promise)
      .mockResolvedValueOnce({ chunk: [wire(missing)], next_batch: 'oldest' })
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(next.promise);
    const hook = renderHook(({ root }) => useThreadSilentRuns(room, root), {
      initialProps: { root: ROOT },
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await act(async () => offline.reject(new Error('Offline')));
    expect(ids(hook.result.current)).toEqual(['$recent']);
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(fetch.mock.calls.map((call) => call[4]?.from)).toEqual([
      undefined,
      'older',
      'older',
      'oldest',
    ]);
    expect(ids(hook.result.current)).toEqual(['$recent']);
    const staleSignal = fetch.mock.calls[3]?.[4]?.abortSignal;
    expect(staleSignal?.aborted).toBe(false);
    hook.rerender({ root: '$different' });
    expect(staleSignal?.aborted).toBe(true);
    expect(fetch.mock.calls[4]?.[2]).toBe('m.reference');
    expect(fetch.mock.calls[4]?.[1]).toBe('$different');
    await act(async () => stale.resolve({ chunk: [wire(old)] }));
    expect(hook.result.current).toEqual([]);
    const nextSignal = fetch.mock.calls[4]?.[4]?.abortSignal;
    hook.unmount();
    expect(nextSignal?.aborted).toBe(true);
  });
});
