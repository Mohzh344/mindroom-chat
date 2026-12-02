import { createInstance, type TFunction } from 'i18next';
import { createClient, Direction, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../i18n/englishResources';
import type { ThreadConversationCost } from '../event-store/threads/threadConversationCost';
import {
  summarizeLoadedThreadCost,
  threadLiveStatusRows,
  type ThreadLiveStatus,
} from './threadLiveStatus';

let t: TFunction;

beforeAll(async () => {
  const language = createInstance();
  await language.init({ lng: 'en', resources: { en: { translation: en } } });
  t = language.t;
});

const idle: ThreadLiveStatus = {
  streaming: false,
  pendingApproval: false,
  pendingQuestion: false,
  runningTools: { count: 0, names: [] },
  activeSubagents: 0,
  jobs: [],
};

const cost = (usd: number[], complete: boolean): ThreadConversationCost => {
  let sum = 0;
  const replies = usd.map((value, index) => ({ eventId: `$r${index}`, usd: value }));
  return {
    complete,
    historyComplete: complete,
    replies,
    byEventId: new Map(
      replies.map(({ eventId, usd: value }, index) => {
        sum += value;
        return [eventId, { usd: sum, replyCount: index + 1, hasUnknownCost: false }];
      })
    ),
    tokensByEventId: new Map(),
  };
};

const rows = (status: Partial<ThreadLiveStatus>) =>
  threadLiveStatusRows({ ...idle, ...status }, t, 'en').map(({ label, value }) => [label, value]);

describe('threadLiveStatusRows', () => {
  it('has no row for an idle thread with no priced reply', () => {
    expect(rows({})).toEqual([]);
  });

  it('says the thread streams, or that it waits for the person first', () => {
    expect(rows({ streaming: true })).toEqual([['Status', 'Streaming']]);
    expect(rows({ streaming: true, pendingQuestion: true })).toEqual([
      ['Status', 'Waiting for an answer'],
    ]);
    expect(rows({ streaming: true, pendingQuestion: true, pendingApproval: true })).toEqual([
      ['Status', 'Waiting for approval'],
    ]);
  });

  it('counts the running tools with up to two of their names', () => {
    expect(rows({ runningTools: { count: 1, names: ['shell'] } })).toEqual([
      ['Tools', '1 running: shell'],
    ]);
    expect(rows({ runningTools: { count: 3, names: ['shell', 'grep'] } })).toEqual([
      ['Tools', '3 running: shell, grep'],
    ]);
    expect(rows({ runningTools: { count: 4, names: ['shell', 'grep', 'read_file'] } })).toEqual([
      ['Tools', '4 running: shell, grep, …'],
    ]);
    expect(rows({ runningTools: { count: 2, names: [] } })).toEqual([['Tools', '2 running']]);
  });

  it('counts the active sub-agents', () => {
    expect(rows({ activeSubagents: 2 })).toEqual([['Sub-agents', '2 active']]);
  });

  it('counts the background jobs and those that wait for approval', () => {
    expect(rows({ jobs: [{ status: 'running' }] })).toEqual([['Background', '1 job']]);
    expect(
      rows({
        jobs: [{ status: 'running' }, { status: 'awaiting_approval' }, { status: 'running' }],
      })
    ).toEqual([['Background', '3 jobs, 1 waiting for approval']]);
    expect(rows({ jobs: [{ status: 'awaiting_approval' }], resolved: true })).toEqual([
      ['Background', '1 job'],
    ]);
  });

  it.each(['secret', 'desktop', 'user'] as const)(
    'uses a generic count for a %s wait mixed with approval waits',
    (waitingOn) => {
      const jobs = [{ status: 'awaiting_approval' }, { status: 'awaiting_approval', waitingOn }];
      expect(rows({ jobs })).toEqual([['Background', '2 jobs, 2 waiting']]);
      expect(rows({ jobs, resolved: true })).toEqual([['Background', '2 jobs']]);
    }
  );

  it('gives the jobs as a lower bound when the room has jobs no agent lists', () => {
    expect(rows({ jobs: [{ status: 'running' }], jobsUnlisted: true })).toEqual([
      ['Background', '≥ 1 job'],
    ]);
    // With no listed job here, nothing is known about the others.
    expect(rows({ jobsUnlisted: true })).toEqual([]);
  });

  it('gives the total cost, as a lower bound while older replies are not loaded', () => {
    expect(rows({ cost: cost([0.25, 1], true) })).toEqual([['Cost', '$1.25']]);
    expect(rows({ cost: cost([0.25, 1], false) })).toEqual([['Cost', '≥ $1.25']]);
  });

  it('keeps one order with every row', () => {
    const all = threadLiveStatusRows(
      {
        streaming: true,
        pendingApproval: false,
        pendingQuestion: false,
        runningTools: { count: 1, names: ['shell'] },
        activeSubagents: 1,
        jobs: [{ status: 'running' }],
        cost: cost([0.5], true),
      },
      t,
      'en'
    );
    expect(all.map(({ key }) => key)).toEqual([
      'status',
      'tools',
      'subagents',
      'background',
      'cost',
    ]);
  });
});

const AGENT = '@mindroom_code:example.org';
const PERSON = '@alice:example.org';

const message = (id: string, sender: string, usd?: string, extra: Record<string, unknown> = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(usd === undefined
        ? {}
        : { 'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { usd } } }),
      ...extra,
    },
  });

describe('summarizeLoadedThreadCost', () => {
  const ROOM_ID = '!room:example.org';
  const inThread = (event: MatrixEvent) =>
    new MatrixEvent({
      ...event.event,
      content: {
        ...event.getContent(),
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      },
    });
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  const setup = async (replies: MatrixEvent[], { fetched = false } = {}) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: PERSON });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const root = message('$root', PERSON);
    // The root's own request answers with the root, every page with no event.
    vi.spyOn(mx.http, 'authedRequest').mockImplementation(async (_method, path) =>
      path.includes('/event/') ? root.event : { chunk: [] }
    );
    const room = new Room(ROOM_ID, mx, PERSON);
    mx.store.storeRoom(room);
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = room.createThread('$root', root, [], false);
    if (fetched) await thread.initialize();
    thread.addEvents(replies.map(inThread), false);
    await vi.waitFor(() => expect(thread.events.length).toBeGreaterThanOrEqual(replies.length));
    return thread;
  };

  it("sums the agents' priced replies the thread holds, as a lower bound until it is fetched", async () => {
    const thread = await setup([
      message('$r1', AGENT, '0.25'),
      message('$fake', PERSON, '9'),
      message('$r2', AGENT, '1'),
    ]);

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.25 },
      { eventId: '$r2', usd: 1 },
    ]);
    expect(cost?.complete).toBe(false);
  });

  it('does not count nested or ordinary room replies attached to the SDK window', async () => {
    const thread = await setup([message('$r1', AGENT, '2')], { fetched: true });
    thread.events.push(
      message('$nested', AGENT, '4', {
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$other-root' },
      })
    );
    const roomReply = message('$room-reply', AGENT, '4', {
      'm.relates_to': { 'm.in_reply_to': { event_id: thread.id } },
    });
    roomReply.setThreadId(thread.id);
    thread.events.push(roomReply);
    const cost = summarizeLoadedThreadCost(thread, PERSON);
    expect(cost?.complete).toBe(true);
    expect(cost?.replies).toEqual([{ eventId: '$r1', usd: 2 }]);
  });

  it('is complete once the thread is fetched with no older page', async () => {
    const thread = await setup([message('$r1', AGENT, '0.25')], { fetched: true });

    expect(summarizeLoadedThreadCost(thread, PERSON)?.complete).toBe(true);
  });

  // An older segment the SDK holds before the live one, as a jump or a sync gap leaves it.
  const linkOlderSegment = (thread: Thread, events: MatrixEvent[], backToken: string | null) => {
    const timelineSet = thread.getUnfilteredTimelineSet();
    const live = timelineSet.getLiveTimeline();
    const older = timelineSet.addTimeline();
    events.forEach((event) =>
      timelineSet.addEventToTimeline(event, older, { toStartOfTimeline: false, addToState: false })
    );
    older.setPaginationToken(backToken, Direction.Backward);
    older.setNeighbouringTimeline(live, Direction.Forward);
    live.setNeighbouringTimeline(older, Direction.Backward);
  };

  it('sums the replies of older linked segments, as a lower bound while the oldest pages back', async () => {
    const thread = await setup([message('$new', AGENT, '1')]);
    thread.initialEventsFetched = true;
    linkOlderSegment(thread, [inThread(message('$old', AGENT, '2'))], 'older');

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.byEventId.get('$new')).toEqual({ usd: 3, replyCount: 2, hasUnknownCost: false });
    expect(cost?.complete).toBe(false);
  });

  it('is complete once the oldest linked segment starts at the root', async () => {
    const thread = await setup([message('$new', AGENT, '1')]);
    thread.initialEventsFetched = true;
    linkOlderSegment(thread, [thread.rootEvent!, inThread(message('$old', AGENT, '2'))], null);

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.byEventId.get('$new')?.usd).toBe(3);
    expect(cost?.complete).toBe(true);
  });

  it('is a lower bound when the first page was marked fetched but never reached the root', async () => {
    // A standalone root's thread is marked fetched before its first page loads, and stays so when
    // that page fails; a reply /sync brings is then all it holds.
    const thread = await setup([message('$r1', AGENT, '0.25')]);
    thread.initialEventsFetched = true;

    expect(summarizeLoadedThreadCost(thread, PERSON)?.complete).toBe(false);
  });

  it('is undefined when no reply is priced', async () => {
    const thread = await setup([message('$r1', AGENT)]);

    expect(summarizeLoadedThreadCost(thread, PERSON)).toBeUndefined();
  });
});
