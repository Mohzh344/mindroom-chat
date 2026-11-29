import { describe, expect, it } from 'vitest';
import type { ThreadFilterState } from './roomThreadOverviewModel';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  serializeThreadFilterQuery,
} from './threadFilterDsl';

const makeState = (overrides: Partial<ThreadFilterState> = {}): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'lastReply',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  ...overrides,
});
const expectParsed = (
  text: string,
  expected: {
    status?: Partial<
      Record<
        keyof Pick<
          ThreadFilterState,
          'resolved' | 'snoozed' | 'streaming' | 'scheduled' | 'unread' | 'idle'
        >,
        ThreadFilterState['resolved']
      >
    >;
    tags?: [string, ThreadFilterState['resolved']][];
    statusMode?: 'and' | 'or';
    freeText?: string;
    unsupportedTail?: string;
  }
) => {
  const parsed = parseThreadFilterQuery(text);
  expect(parsed.status).toEqual(expected.status ?? {});
  expect([...parsed.tags]).toEqual(expected.tags ?? []);
  expect(parsed.statusMode).toBe(expected.statusMode ?? 'and');
  expect(parsed.freeText).toBe(expected.freeText ?? '');
  expect(parsed.unsupportedTail).toBe(expected.unsupportedTail ?? '');
};
describe('threadFilterDsl', () => {
  it.each<[string, Parameters<typeof expectParsed>[1]]>([
    ['', {}],
    ['is:streaming', { status: { streaming: 'include' } }],
    [
      'is:streaming OR is:scheduled',
      { status: { streaming: 'include', scheduled: 'include' }, statusMode: 'or' },
    ],
    ['-is:resolved', { status: { resolved: 'exclude' } }],
    ['tag:bug', { tags: [['bug', 'include']] }],
    ['-tag:bug', { tags: [['bug', 'exclude']] }],
    ['is:streaming foo bar', { status: { streaming: 'include' }, freeText: 'foo bar' }],
    [
      'IS:STREAMING or IS:SCHEDULED',
      { status: { streaming: 'include', scheduled: 'include' }, statusMode: 'or' },
    ],
    ['is:bogus', { unsupportedTail: 'is:bogus' }],
    ['tag:a OR tag:b', { unsupportedTail: 'tag:a OR tag:b' }],
    [
      'is:streaming OR is:scheduled tag:bug',
      {
        status: { streaming: 'include', scheduled: 'include' },
        statusMode: 'or',
        tags: [['bug', 'include']],
      },
    ],
    ['is:streaming OR tag:bug', { unsupportedTail: 'is:streaming OR tag:bug' }],
    [
      'is:streaming OR is:scheduled is:unread OR is:idle',
      {
        status: { streaming: 'include', scheduled: 'include' },
        statusMode: 'or',
        unsupportedTail: 'is:unread OR is:idle',
      },
    ],
  ])('parses %s', (text, expected) => expectParsed(text, expected));

  it('parses and writes is:snoozed and -is:snoozed', () => {
    expectParsed('is:snoozed', { status: { snoozed: 'include' } });
    expectParsed('-is:snoozed -is:resolved', {
      status: { snoozed: 'exclude', resolved: 'exclude' },
    });
    expect(serializeThreadFilterQuery(makeState({ snoozed: 'include' }))).toBe('is:snoozed');
    expect(serializeThreadFilterQuery(makeState({ resolved: 'exclude', snoozed: 'exclude' }))).toBe(
      '-is:resolved -is:snoozed'
    );
  });

  it('keeps colon-bearing free text searchable when it is not DSL syntax', () => {
    expectParsed('!room:server hello world', {
      freeText: '!room:server hello world',
    });
  });

  it('serializes canonical filter text in the expected order', () => {
    expect(
      serializeThreadFilterQuery(
        makeState({
          streaming: 'include',
          scheduled: 'include',
          unread: 'exclude',
          tags: new Map([
            ['zebra', 'exclude'],
            ['bug', 'include'],
          ]),
          statusMode: 'or',
          freeText: 'foo bar',
          unsupportedQuery: 'tag:a OR tag:b',
        })
      )
    ).toBe('is:streaming OR is:scheduled -is:unread tag:bug -tag:zebra foo bar tag:a OR tag:b');
  });

  it.each([
    'is:streaming',
    'is:streaming OR is:scheduled',
    '-is:resolved',
    'tag:bug',
    '-tag:bug',
    'is:streaming OR is:scheduled -is:resolved tag:bug -tag:blocked foo bar',
  ])('round-trips %s', (text) => {
    const parsed = parseThreadFilterQuery(text);
    expect(
      serializeThreadFilterQuery(
        makeState({
          ...parsed.status,
          tags: parsed.tags,
          statusMode: parsed.statusMode,
          freeText: parsed.freeText,
          unsupportedQuery: parsed.unsupportedTail,
        })
      )
    ).toBe(text);
  });
});

describe('updated filter syntax', () => {
  it.each([
    ['updated:today', { kind: 'within', days: 1 }],
    ['updated:24h', { kind: 'within', days: 1 }],
    ['updated:7d', { kind: 'within', days: 7 }],
    ['updated:30d', { kind: 'within', days: 30 }],
    ['updated:>7d', { kind: 'olderThan', days: 7 }],
    ['updated:>3650d', { kind: 'olderThan', days: 3650 }],
  ])('parses %s without serializing it into search text', (token, time) => {
    const parsed = parseThreadFilterQuery(`hello ${token} world`);
    expect(parsed).toMatchObject({ time, freeText: 'hello world', unsupportedTail: '' });
    expect(serializeThreadFilterQuery(applyParsedThreadFilterQuery(makeState(), parsed))).toBe(
      'hello world'
    );
  });

  it.each([
    'updated:0d',
    'updated:>3651d',
    'updated:1.5d',
    'updated:48h',
    '-updated:7d',
    'updated:7d OR is:unread',
  ])('keeps invalid syntax %s as unsupported text', (token) => {
    const parsed = parseThreadFilterQuery(token);
    expect(parsed.time).toBeUndefined();
    expect(parsed.unsupportedTail).toBe(token);
  });

  it('only replaces a stored time when the query contains a valid updated filter', () => {
    const time = { kind: 'within', days: 7 } as const;
    const state = makeState({ time });
    expect(applyParsedThreadFilterQuery(state, parseThreadFilterQuery('hello')).time).toBe(time);
    expect(applyParsedThreadFilterQuery(state, parseThreadFilterQuery('updated:0d')).time).toBe(
      time
    );
    expect(
      applyParsedThreadFilterQuery(state, parseThreadFilterQuery('updated:>30d')).time
    ).toEqual({
      kind: 'olderThan',
      days: 30,
    });
  });
});

const crossRoom = { crossRoom: true };

it('gates cross-room syntax without changing what single-room searches treat as text', () => {
  const query = 'in:"Sample Space" -from:"Sample Name" is:dm -is:waiting';
  expectParsed(query, {
    freeText: 'in:"Sample Space" -from:"Sample Name"',
    unsupportedTail: 'is:dm -is:waiting',
  });
  const parsed = parseThreadFilterQuery(query, crossRoom);
  expect(parsed).toMatchObject({
    freeText: '',
    unsupportedTail: '',
    crossRoom: {
      dm: 'include',
      waiting: 'exclude',
      inTerms: [{ value: 'Sample Space', state: 'include' }],
      fromTerms: [{ value: 'Sample Name', state: 'exclude' }],
    },
  });
  const state = applyParsedThreadFilterQuery(
    makeState({ time: { kind: 'within', days: 7 } }),
    parsed
  );
  expect(serializeThreadFilterQuery(state)).toBe('');
  expect(parseThreadFilterQuery(serializeThreadFilterQuery(state, crossRoom), crossRoom)).toEqual(
    parsed
  );
  expect(
    applyParsedThreadFilterQuery(state, parseThreadFilterQuery('hello', crossRoom))
  ).toMatchObject({
    dm: undefined,
    waiting: undefined,
    inTerms: undefined,
    fromTerms: undefined,
    time: { kind: 'within', days: 7 },
    freeText: 'hello',
  });
});

it('supports escaped operands and negation while keeping unsupported combinations out of filters', () => {
  const query = String.raw`is:waiting -is:dm -in:"Design \"Bench\"" FROM:me from:"Tape OR Glue" notebook`;
  const parsed = parseThreadFilterQuery(query, crossRoom);
  expect(parsed.freeText).toBe('notebook');
  expect(parsed.crossRoom).toEqual({
    waiting: 'include',
    dm: 'exclude',
    inTerms: [{ value: 'Design "Bench"', state: 'exclude' }],
    fromTerms: [
      { value: 'me', state: 'include' },
      { value: 'Tape OR Glue', state: 'include' },
    ],
  });
  const state = applyParsedThreadFilterQuery(makeState(), parsed);
  expect(parseThreadFilterQuery(serializeThreadFilterQuery(state, crossRoom), crossRoom)).toEqual(
    parsed
  );
  expect(parseThreadFilterQuery('is:dm OR is:waiting in: from:""', crossRoom)).toMatchObject({
    unsupportedTail: 'is:dm OR is:waiting in: from:""',
    crossRoom: { dm: undefined, waiting: undefined, inTerms: undefined, fromTerms: undefined },
  });
});

it('combines Time with cross-room DSL in agentless views', () => {
  const parsed = parseThreadFilterQuery('updated:>7d is:dm -is:snoozed in:"Sample Space"', {
    crossRoom: true,
    agentFilters: false,
  });
  expect(parsed).toMatchObject({
    time: { kind: 'olderThan', days: 7 },
    status: { snoozed: 'exclude' },
    crossRoom: { dm: 'include', inTerms: [{ value: 'Sample Space', state: 'include' }] },
    unsupportedTail: '',
  });
});
