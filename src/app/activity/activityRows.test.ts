import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import {
  activityNeedsYouAtom,
  activityRowsAtom,
  activityUnreadCountAtom,
  threadsNeedsYouCountAtom,
} from './activityState';
import type { CrossRoomThreadIndexEntry } from '../threads/cross-room/crossRoomThreadIndex';
import type { ThreadApprovalRecord } from '../matrix/protocol/threadApprovalModel';
import type { ThreadSignals } from '../threads/cross-room/threadSignals';
import {
  ACTIVITY_READ_WINDOW_MS,
  activityDay,
  buildActivityRows,
  filterActivityRows,
  needsYou,
  unreadCount,
  type ActivityRow,
} from './activityRows';

const DAY = 24 * 3600_000;
const NOW = new Date(2026, 10, 9, 15, 0).getTime();

const entry = (key: string, overrides: Partial<CrossRoomThreadIndexEntry> = {}) =>
  ({
    key,
    roomId: `!${key}:x`,
    threadRootId: `$${key}`,
    isInvolved: true,
    isUnread: false,
    lastActivityTs: NOW - 3600_000,
    threadRecord: { presentation: {}, status: {} },
    ...overrides,
  }) as CrossRoomThreadIndexEntry;

const quiet: ThreadSignals = {
  mentionedMe: false,
  newCount: 0,
  newSenderIds: [],
  automation: false,
};
const approvalRecord = { eventId: '$ask', sender: '@mindroom_code:x' } as ThreadApprovalRecord;
const reply = (senderId: string, ts = NOW - 3600_000) => ({
  eventId: '$reply',
  senderId,
  ts,
  preview: { kind: 'text' as const, text: 'Done' },
  event: { sender: senderId, content: {} },
});

const build = (
  items: [CrossRoomThreadIndexEntry, Partial<ThreadSignals>][],
  extra: Partial<Parameters<typeof buildActivityRows>[0]> = {}
) => {
  // Signals as a thread with a counted reply has them, unless the case says otherwise.
  const byKey = new Map(
    items.map(([e, s]) => [
      e.key,
      { ...quiet, lastOtherReply: reply('@tom:x', e.lastActivityTs), ...s },
    ])
  );
  return buildActivityRows({
    entries: items.map(([e]) => e),
    signals: (e) => byKey.get(e.key) ?? quiet,
    invites: [],
    now: NOW,
    showAutomations: false,
    ...extra,
  });
};

const kinds = (rows: ActivityRow[]) => rows.map((row) => `${row.key}:${row.kind}`);

describe('buildActivityRows', () => {
  it('gives each thread its most pressing kind', () => {
    const { rows } = build([
      [entry('a'), { pendingApproval: approvalRecord, mentionedMe: true, newCount: 2 }],
      [entry('b'), { mentionedMe: true, mentionedBy: '@maya:x', newCount: 2 }],
      [entry('c'), { newCount: 1, newSenderIds: ['@tom:x'] }],
      [
        entry('d'),
        {
          newCount: 1,
          outcome: {
            kind: 'stopped',
            senderId: '@mindroom_code:x',
            ts: NOW - 3600_000,
            durationMs: 1,
          },
        },
      ],
    ]);
    expect(kinds(rows)).toEqual(['a:approval', 'b:mention', 'c:reply', 'd:stopped']);
  });

  it('omits ignored threads from Activity and its counters despite stale mention signals', () => {
    const herbs = entry('herbs');
    const pottery = entry('pottery');
    const invitation = { roomId: '!garden:x', ts: NOW };
    const { rows, hiddenAutomations } = build(
      [
        [herbs, { mentionedMe: true, newCount: 2 }],
        [pottery, { newCount: 1 }],
      ],
      { invites: [invitation], isThreadIgnored: (thread) => thread === herbs }
    );
    expect(kinds(rows)).toEqual(['invite:!garden:x:invite', 'pottery:reply']);
    expect(unreadCount(rows)).toBe(2);
    expect(hiddenAutomations).toBe(0);
  });

  it('keeps old background approvals unread in Needs you, even without a reply or involvement', () => {
    const job = entry('job', { isInvolved: false, lastActivityTs: NOW - 8 * DAY });
    job.threadRecord.status.hasBackgroundApproval = true;
    const { rows, hiddenAutomations } = build([[job, { automation: true }]], {
      signals: () => ({ ...quiet, automation: true }),
    });
    expect(kinds(rows)).toEqual(['job:approval']);
    expect(rows[0]).toMatchObject({ actorIds: [] });
    expect(filterActivityRows(rows, 'needsYou', true)).toEqual(rows);
    expect(unreadCount(rows)).toBe(1);
    expect(hiddenAutomations).toBe(0);
  });

  it.each([
    { isResolved: true, resolvedTs: NOW },
    { snoozedUntilTs: NOW + DAY, snoozedAtTs: NOW },
  ])('still hides background approvals under %j', (state) => {
    const job = entry('job', state);
    job.threadRecord.status.hasBackgroundApproval = true;
    expect(build([[job, {}]]).rows).toEqual([]);
  });

  it('keeps read threads of the last 7 days and drops older ones', () => {
    const { rows } = build([
      [entry('recent', { lastActivityTs: NOW - 2 * DAY }), {}],
      [entry('old', { lastActivityTs: NOW - ACTIVITY_READ_WINDOW_MS - DAY }), {}],
    ]);
    expect(rows.map((row) => [row.key, row.unread])).toEqual([['recent', false]]);
  });

  it('leaves out older threads with unread replies, unless they name the user', () => {
    const old = { lastActivityTs: NOW - ACTIVITY_READ_WINDOW_MS - DAY, isUnread: true };
    const { rows } = build([
      [entry('stale', old), { newCount: 3, newSenderIds: ['@mindroom_mind:x'] }],
      [entry('named', old), { newCount: 1, mentionedMe: true }],
    ]);
    expect(kinds(rows)).toEqual(['named:mention']);
  });

  it('hides a snoozed thread until a person writes after the snooze', () => {
    const snoozed = { snoozedUntilTs: NOW + 3600_000, snoozedAtTs: 100 };
    const keys = (overrides: Partial<CrossRoomThreadIndexEntry>, newsTs: number) =>
      build([
        [entry('t', overrides), { newCount: 1, newsTs, otherNewsTs: newsTs, personNewsTs: newsTs }],
      ]).rows.map((row) => row.key);

    expect(keys(snoozed, 90)).toEqual([]);
    expect(keys(snoozed, 110)).toEqual(['t']);
    expect(keys({ ...snoozed, snoozedUntilTs: NOW }, 90)).toEqual(['t']);
    // An agent's reply after the snooze, such as the one confirming it, is no such news, also
    // when an older mention or approval still waits in the thread.
    const agentNews = (signals: Partial<ThreadSignals>) =>
      build([
        [
          entry('t', snoozed),
          { newCount: 1, newsTs: 110, otherNewsTs: 110, personNewsTs: 50, ...signals },
        ],
      ]).rows.map((row) => row.key);
    expect(agentNews({})).toEqual([]);
    expect(agentNews({ mentionedMe: true })).toEqual([]);
    // Hidden, it is not counted among the automations either.
    expect(
      build([
        [
          entry('bot', { ...snoozed, isInvolved: false }),
          { automation: true, newCount: 1, newsTs: 90, otherNewsTs: 90 },
        ],
      ]).hiddenAutomations
    ).toBe(0);
  });

  it('leaves out a resolved thread, whatever waits in it or names the user', () => {
    const question = { eventId: '$q', senderId: '@mindroom_mind:x', text: 'q', options: [] };
    const resolved = { isResolved: true, resolvedTs: NOW - 60_000 };
    // Its news came before the resolve, though its last activity (a title notice) came after.
    const before = { newsTs: NOW - 120_000, otherNewsTs: NOW - 120_000 };
    const { rows, hiddenAutomations } = build([
      [
        entry('asks', { ...resolved, lastActivityTs: NOW }),
        { ...before, pendingQuestion: question },
      ],
      [entry('approval', resolved), { ...before, pendingApproval: approvalRecord }],
      [entry('named', resolved), { ...before, mentionedMe: true, newCount: 1 }],
      [entry('reply', resolved), { ...before, newCount: 1, newSenderIds: ['@tom:x'] }],
      [entry('quiet', resolved), {}],
      [
        entry('run', { ...resolved, isInvolved: false }),
        { ...before, automation: true, newCount: 1 },
      ],
      [entry('open'), { ...before, pendingQuestion: question }],
    ]);
    expect(kinds(rows)).toEqual(['open:question']);
    expect(hiddenAutomations).toBe(0);
  });

  it('lists a resolved thread again once news comes in it after', () => {
    const resolved = { isResolved: true, resolvedTs: NOW - 2 * 3600_000 };
    const after = { newsTs: NOW - 3600_000, otherNewsTs: NOW - 3600_000 };
    const { rows } = build([
      [entry('named', resolved), { ...after, mentionedMe: true, newCount: 1 }],
      [entry('approval', resolved), { ...after, pendingApproval: approvalRecord }],
    ]);
    expect(kinds(rows)).toEqual(['approval:approval', 'named:mention']);
  });

  it('lists a resolved thread with a background approval for its news, not as waiting', () => {
    const job = entry('job', { isResolved: true, resolvedTs: NOW - 2 * 3600_000 });
    job.threadRecord.status.hasBackgroundApproval = true;
    const news = {
      newsTs: NOW - 3600_000,
      otherNewsTs: NOW - 3600_000,
      newCount: 1,
      newSenderIds: ['@tom:x'],
    };
    expect(kinds(build([[job, news]]).rows)).toEqual(['job:reply']);
  });

  it('lists a resolved thread with news as a reply even if its signals carry a question', () => {
    const thread = entry('asks', { isResolved: true, resolvedTs: NOW - 2 * 3600_000 });
    const pendingQuestion = {
      eventId: '$q',
      senderId: '@mindroom_mind:x',
      text: 'Which deck should I polish?',
      options: [],
    };
    const { rows } = build([
      [thread, { newsTs: NOW - 3600_000, otherNewsTs: NOW - 3600_000, pendingQuestion }],
    ]);
    expect(kinds(rows)).toEqual(['asks:reply']);
  });

  it('calls a thread whose root names the user unread, though no reply is new', () => {
    const { rows } = build([[entry('root'), { mentionedMe: true, newCount: 0 }]]);
    expect(rows.map((row) => [row.key, row.kind, row.unread])).toEqual([['root', 'mention', true]]);
  });

  it('leaves out a thread with nothing to tell: no reply counted, nobody to name', () => {
    // An agent still on its thinking placeholder, or only notices since the root.
    const { rows } = build([[entry('quiet'), { lastOtherReply: undefined }]]);
    expect(rows).toEqual([]);
  });

  it('names no mentioner for a mention known only from the highlight count', () => {
    // Who wrote last is not who mentioned the user: the row leads with no one.
    const { rows } = build([
      [entry('hl'), { mentionedMe: true, newCount: 1, newSenderIds: ['@mindroom_mind:x'] }],
    ]);
    expect(rows.map((row) => row.type === 'thread' && row.actorIds)).toEqual([[]]);
  });

  it('keeps an older thread while it waits for the user', () => {
    const old = { lastActivityTs: NOW - ACTIVITY_READ_WINDOW_MS - DAY };
    const question = { eventId: '$q', senderId: '@mindroom_mind:x', text: 'q', options: [] };
    const { rows } = build([[entry('asks', old), { pendingQuestion: question }]]);
    expect(kinds(rows)).toEqual(['asks:question']);
  });

  it('lists a thread the user is not part of only when it names them or waits for them', () => {
    const { rows } = build([
      [entry('named', { isInvolved: false }), { mentionedMe: true, newCount: 1 }],
      [entry('waits', { isInvolved: false }), { pendingApproval: approvalRecord }],
      [entry('other', { isInvolved: false }), { newCount: 3 }],
    ]);
    expect(rows.map((row) => row.key).sort()).toEqual(['named', 'waits']);
  });

  it('counts automations apart unless they name the user or Show is on', () => {
    const items: [CrossRoomThreadIndexEntry, Partial<ThreadSignals>][] = [
      [entry('digest', { isInvolved: false, isUnread: true }), { automation: true, newCount: 1 }],
      [entry('sweep', { isInvolved: false }), { automation: true }],
      [
        entry('ping', { isInvolved: false, isUnread: true }),
        { automation: true, mentionedMe: true, newCount: 1 },
      ],
    ];
    const hidden = build(items);
    expect(hidden.rows.map((row) => row.key)).toEqual(['ping']);
    expect(hidden.hiddenAutomations).toBe(2);

    const shown = build(items, { showAutomations: true });
    expect(shown.rows.map((row) => row.key).sort()).toEqual(['digest', 'ping', 'sweep']);
    expect(shown.hiddenAutomations).toBe(0);
    // Showing them lists them; it does not make the bell count them.
    expect(unreadCount(shown.rows)).toBe(unreadCount(hidden.rows));
  });

  it('does not call a thread unread when only noise came in', () => {
    const { rows } = build([[entry('noise', { isUnread: true }), { newCount: 0 }]]);
    expect(rows[0]).toMatchObject({ key: 'noise', unread: false });
  });

  it('puts what needs the user first, then the newest', () => {
    const { rows } = build(
      [
        [entry('reply', { lastActivityTs: NOW - 60_000 }), { newCount: 1 }],
        [entry('ask', { lastActivityTs: NOW - 3 * 3600_000 }), { pendingApproval: approvalRecord }],
        [entry('older', { lastActivityTs: NOW - 2 * 3600_000 }), { newCount: 1 }],
      ],
      { invites: [{ roomId: '!inv:x', inviterId: '@tom:x', ts: NOW - 4 * 3600_000 }] }
    );
    expect(kinds(rows)).toEqual([
      'ask:approval',
      'invite:!inv:x:invite',
      'reply:reply',
      'older:reply',
    ]);
    expect(rows.slice(0, 2).every(needsYou)).toBe(true);
  });

  it('names who mentioned first, then the others who replied', () => {
    const { rows } = build([
      [
        entry('t'),
        {
          mentionedMe: true,
          mentionedBy: '@maya:x',
          newCount: 2,
          newSenderIds: ['@tom:x', '@maya:x'],
        },
      ],
    ]);
    expect(rows[0]).toMatchObject({ actorIds: ['@maya:x', '@tom:x'] });
  });

  it("omits threads where only the user's reply is present, recent, or post-resolve", () => {
    const staleTs = NOW - ACTIVITY_READ_WINDOW_MS - DAY;
    const resolved = { isResolved: true, resolvedTs: NOW - 60_000, lastActivityTs: NOW };
    const ownAfterResolve = {
      newsTs: NOW,
      otherNewsTs: NOW - 120_000,
      lastReply: reply('@alice:x', NOW),
      lastOtherReply: reply('@tom:x', NOW - 120_000),
    };
    const { rows } = build([
      [
        entry('own', { lastActivityTs: NOW }),
        { newsTs: NOW, lastReply: reply('@alice:x', NOW), lastOtherReply: undefined },
      ],
      [
        entry('stale', { lastActivityTs: NOW }),
        {
          newsTs: NOW,
          otherNewsTs: staleTs,
          lastReply: reply('@alice:x', NOW),
          lastOtherReply: reply('@tom:x', staleTs),
        },
      ],
      [entry('res-reply', resolved), ownAfterResolve],
      [entry('res-named', resolved), { ...ownAfterResolve, mentionedMe: true, newCount: 1 }],
      [entry('res-approval', resolved), { ...ownAfterResolve, pendingApproval: approvalRecord }],
    ]);
    expect(rows).toEqual([]);
  });

  it("keeps the other sender's actor, reply and timestamp when the user replies after", () => {
    const otherTs = NOW - 2 * 3600_000;
    const tomReply = reply('@tom:x', otherTs);
    const { rows } = build([
      [
        entry('chat', { lastActivityTs: NOW }),
        {
          newsTs: NOW,
          otherNewsTs: otherTs,
          lastReply: reply('@alice:x', NOW),
          lastOtherReply: tomReply,
        },
      ],
    ]);
    expect(rows).toMatchObject([
      {
        key: 'chat',
        kind: 'reply',
        unread: false,
        actorIds: ['@tom:x'],
        ts: otherTs,
        signals: { lastOtherReply: tomReply },
      },
    ]);
  });

  it('keeps an agent outcome after the user replies until another sender replies', () => {
    const outcomeTs = NOW - 3600_000;
    const now = { lastActivityTs: NOW };
    const base = { senderId: '@mindroom_code:x', ts: outcomeTs, durationMs: 90_000 };
    const afterOwn = {
      newsTs: NOW,
      otherNewsTs: outcomeTs,
      lastReply: reply('@alice:x', NOW),
      lastOtherReply: reply('@mindroom_code:x', outcomeTs),
    };
    const { rows } = build([
      [entry('fin', now), { ...afterOwn, outcome: { ...base, kind: 'finished' } }],
      [entry('stop', now), { ...afterOwn, outcome: { ...base, kind: 'stopped' } }],
      [
        entry('after', now),
        {
          newsTs: NOW,
          otherNewsTs: NOW,
          lastReply: reply('@tom:x', NOW),
          lastOtherReply: reply('@tom:x', NOW),
          outcome: { ...base, kind: 'finished' },
        },
      ],
    ]);
    expect(kinds(rows)).toEqual(['after:reply', 'fin:finished', 'stop:stopped']);
  });

  it('timestamps mentions with no other reply by root, index activity, or 0 for own-only', () => {
    const rootTs = NOW - 5 * 3600_000;
    const loaded = { rootTs, lastActivityTs: NOW };
    const ownOnly = { lastReply: reply('@alice:x', NOW), lastOtherReply: undefined };
    const { rows } = build([
      [entry('root-own', loaded), { mentionedMe: true, mentionedBy: '@maya:x', ...ownOnly }],
      [
        entry('root-unloaded', loaded),
        { mentionedMe: true, mentionedBy: '@maya:x', lastOtherReply: undefined },
      ],
      [entry('hl-unloaded', loaded), { mentionedMe: true, lastOtherReply: undefined }],
      [entry('hl-own', loaded), { mentionedMe: true, ...ownOnly }],
    ]);
    expect(rows.map((row) => [row.key, row.kind, row.ts])).toEqual([
      ['root-unloaded', 'mention', NOW],
      ['hl-unloaded', 'mention', NOW],
      ['root-own', 'mention', rootTs],
      ['hl-own', 'mention', 0],
    ]);
  });

  it('keeps an unfinished streamed reply at send time and moves it up when its finishing edit lands', () => {
    const sendTs = NOW - 120_000;
    const otherTs = NOW - 60_000;
    const streaming = build([
      [
        entry('stream', { lastActivityTs: sendTs }),
        {
          newCount: 1,
          lastOtherReply: reply('@mindroom_code:x', sendTs),
          otherNewsTs: sendTs,
        },
      ],
      [entry('newer', { lastActivityTs: otherTs }), { newCount: 1 }],
    ]);
    expect(streaming.rows.map((row) => row.key)).toEqual(['newer', 'stream']);

    const finished = build([
      [
        entry('stream', { lastActivityTs: NOW }),
        {
          newCount: 1,
          lastOtherReply: reply('@mindroom_code:x', sendTs),
          otherNewsTs: NOW,
        },
      ],
      [entry('newer', { lastActivityTs: otherTs }), { newCount: 1 }],
    ]);
    expect(finished.rows.map((row) => row.key)).toEqual(['stream', 'newer']);
  });
});

describe('filterActivityRows', () => {
  const { rows } = build(
    [
      [entry('m'), { mentionedMe: true, newCount: 1 }],
      [entry('r'), { newCount: 1 }],
      [entry('read'), {}],
      [
        entry('f'),
        {
          newCount: 1,
          outcome: { kind: 'finished', senderId: '@mindroom_code:x', ts: NOW, durationMs: 90_000 },
        },
      ],
      [entry('q'), { pendingQuestion: { eventId: '$q', senderId: 'a', text: 'q', options: [] } }],
    ],
    { invites: [{ roomId: '!inv:x', ts: NOW }] }
  );

  it('keeps each tab to its kinds', () => {
    const keys = (tab: Parameters<typeof filterActivityRows>[1]) =>
      filterActivityRows(rows, tab, false)
        .map((row) => row.key)
        .sort();
    expect(keys('all')).toHaveLength(6);
    expect(keys('mentions')).toEqual(['m']);
    expect(keys('replies')).toEqual(['f', 'r', 'read']);
    expect(keys('needsYou')).toEqual(['invite:!inv:x', 'q']);
  });

  it('keeps a read row the page shows beside the list, also when only unread ones are asked for', () => {
    const shown = (row: ActivityRow) => row.key === 'read';
    expect(filterActivityRows(rows, 'replies', true, shown).map((row) => row.key)).toContain(
      'read'
    );
  });

  it('keeps the row shown beside the list in its tab, though reading turned its mention to a reply', () => {
    // Opened from Mentions: reading it clears the mention, and the row becomes a read reply.
    const shown = (row: ActivityRow) => row.key === 'read';
    expect(filterActivityRows(rows, 'mentions', true, shown).map((row) => row.key)).toContain(
      'read'
    );
  });

  it('hides read rows when only unread ones are asked for', () => {
    expect(
      filterActivityRows(rows, 'replies', true)
        .map((row) => row.key)
        .sort()
    ).toEqual(['f', 'r']);
  });
});

describe('activityDay', () => {
  it('splits at local midnight', () => {
    const midnight = new Date(2026, 10, 9).getTime();
    expect(activityDay(midnight, NOW)).toBe('today');
    expect(activityDay(midnight - 1, NOW)).toBe('yesterday');
    expect(activityDay(midnight - DAY - 1, NOW)).toBe('earlier');
  });
});

describe('derived activity badge atoms', () => {
  it('do not notify badge subscribers when unrelated row fields update without changing counts', () => {
    const store = createStore();
    const row = (ts: number): ActivityRow => ({
      type: 'invite',
      key: 'invite:!room',
      kind: 'invite',
      roomId: '!room',
      unread: true,
      ts,
    });
    store.set(activityRowsAtom, { rows: [row(1000)], hiddenAutomations: 0 });
    const onUnread = vi.fn();
    const onNeedsYou = vi.fn();
    const onThreadsNeedsYou = vi.fn();
    const unsubs = [
      store.sub(activityUnreadCountAtom, onUnread),
      store.sub(activityNeedsYouAtom, onNeedsYou),
      store.sub(threadsNeedsYouCountAtom, onThreadsNeedsYou),
    ];
    try {
      store.set(activityRowsAtom, { rows: [row(2000)], hiddenAutomations: 0 });
      expect(onUnread).not.toHaveBeenCalled();
      expect(onNeedsYou).not.toHaveBeenCalled();
      expect(onThreadsNeedsYou).not.toHaveBeenCalled();
      expect(store.get(activityUnreadCountAtom)).toBe(1);
      expect(store.get(activityNeedsYouAtom)).toBe(true);
      expect(store.get(threadsNeedsYouCountAtom)).toBe(0);
    } finally {
      unsubs.forEach((unsub) => unsub());
    }
  });
});
