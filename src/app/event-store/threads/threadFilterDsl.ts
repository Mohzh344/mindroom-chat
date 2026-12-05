import {
  isRestrictedTriState,
  normalizeThreadTextTerms,
  type CrossRoomThreadFilters,
  type DslTextFilter,
} from './threadCrossRoomFilters';
import { isThreadTimeFilterDays } from './threadTimeFilter';
import type { ThreadFilterState, ThreadTimeFilter, TriState } from './roomThreadOverviewModel';

export const THREAD_FILTER_KEYS = [
  'resolved',
  'snoozed',
  'streaming',
  'scheduled',
  'unread',
  'idle',
] as const;
export type ThreadFilterKey = (typeof THREAD_FILTER_KEYS)[number];
export const AGENT_ONLY_STATUS_KEYS = ['streaming', 'scheduled', 'idle'] as const;

export type ThreadFilterDslOptions = { crossRoom?: boolean };
type ParseOptions = ThreadFilterDslOptions & { agentFilters?: boolean };
type CrossRoomQuery = Pick<CrossRoomThreadFilters, 'waiting' | 'dm' | 'inTerms' | 'fromTerms'>;

const TAG_NAME = /^[a-z0-9-]{1,50}$/;
const isOrToken = (token: string) => token.toLowerCase() === 'or';
const stripNegation = (token: string) => (token.startsWith('-') ? token.slice(1) : token);
const textKey = (body: string) => {
  const lowered = body.toLowerCase();
  if (lowered.startsWith('in:')) return 'inTerms';
  if (lowered.startsWith('from:')) return 'fromTerms';
  return undefined;
};
const looksLikeDslToken = (token: string, crossRoom: boolean) => {
  const lowered = stripNegation(token).toLowerCase();
  return (
    lowered.startsWith('is:') ||
    lowered.startsWith('tag:') ||
    lowered.startsWith('updated:') ||
    (crossRoom && textKey(lowered) !== undefined)
  );
};

// Only cross-room operands can contain quoted whitespace. Preserve old free-text tokenization.
const QUOTED_OPERAND = /-?(?:in|from):"(?:[^"\\]|\\["\\])*"(?!\S)|\S+/gi;
const QUOTED_VALUE = /^"((?:[^"\\]|\\["\\])*)"$/;
const readTextValue = (raw: string): string => {
  const quoted = QUOTED_VALUE.exec(raw);
  return (quoted ? quoted[1]!.replace(/\\(["\\])/g, '$1') : raw.includes('"') ? '' : raw).trim();
};

export type ParsedThreadFilterQuery = {
  status: Partial<Record<ThreadFilterKey, TriState>>;
  tags: Map<string, TriState>;
  statusMode: 'and' | 'or';
  freeText: string;
  unsupportedTail: string;
  time?: ThreadTimeFilter;
  crossRoom?: CrossRoomQuery;
};

type ParsedAtom =
  | { kind: 'status'; key: ThreadFilterKey; state: DslTextFilter['state'] }
  | { kind: 'tag'; key: string; state: DslTextFilter['state'] }
  | { kind: 'time'; time: ThreadTimeFilter }
  | { kind: 'crossStatus'; key: 'waiting' | 'dm'; state: DslTextFilter['state'] }
  | { kind: 'crossText'; key: 'inTerms' | 'fromTerms'; term: DslTextFilter };

const parseAtom = (token: string, crossRoom: boolean, agentFilters: boolean): ParsedAtom | null => {
  const state = token.startsWith('-') ? 'exclude' : 'include';
  const body = stripNegation(token);
  const lowered = body.toLowerCase();
  if (lowered.startsWith('is:')) {
    const key = lowered.slice(3);
    if (crossRoom && (key === 'waiting' || key === 'dm'))
      return { kind: 'crossStatus', key, state };
    const status = THREAD_FILTER_KEYS.find((candidate) => candidate === key);
    return status &&
      (agentFilters ||
        status === 'unread' ||
        (crossRoom && !AGENT_ONLY_STATUS_KEYS.some((agentOnly) => agentOnly === status)))
      ? { kind: 'status', key: status, state }
      : null;
  }
  if (lowered.startsWith('updated:') && state === 'include') {
    if (lowered === 'updated:today' || lowered === 'updated:24h') {
      return { kind: 'time', time: { kind: 'within', days: 1 } };
    }
    const match = /^updated:(>?)([0-9]+)d$/.exec(lowered);
    if (!match) return null;
    const days = Number(match[2]);
    if (!isThreadTimeFilterDays(days)) return null;
    return { kind: 'time', time: { kind: match[1] === '>' ? 'olderThan' : 'within', days } };
  }
  const field = crossRoom ? textKey(body) : undefined;
  if (field) {
    const value = readTextValue(body.slice(body.indexOf(':') + 1));
    return value ? { kind: 'crossText', key: field, term: { value, state } } : null;
  }
  if ((!agentFilters && !crossRoom) || !body.startsWith('tag:')) return null;
  const key = body.slice(4);
  return TAG_NAME.test(key) ? { kind: 'tag', key, state } : null;
};

const analyzeThreadFilterQuery = (
  text: string,
  { crossRoom = false, agentFilters = true }: ParseOptions = {}
) => {
  const matches = [...text.matchAll(crossRoom ? QUOTED_OPERAND : /\S+/g)];
  const tokens = matches.map(([token]) => token);
  let freeTextSpan: [start: number, end: number] | undefined;
  let lastFreeToken = -2;
  const cross: CrossRoomQuery = {};
  const parse = (token: string) => parseAtom(token, crossRoom, agentFilters);
  const status: ParsedThreadFilterQuery['status'] = {};
  const tags = new Map<string, TriState>();
  const freeText: string[] = [];
  const unsupported: string[] = [];
  let statusMode: 'and' | 'or' = 'and';
  let time: ThreadTimeFilter | undefined;

  for (let i = 0; i < tokens.length;) {
    if (i + 1 < tokens.length && isOrToken(tokens[i + 1]!)) {
      let end = i;
      while (end + 2 < tokens.length && isOrToken(tokens[end + 1]!)) end += 2;
      if (end === i) end = Math.min(i + 1, tokens.length - 1);
      const run = tokens.slice(i, end + 1);
      const atoms = run.filter((_, index) => index % 2 === 0).map(parse);
      const validOrRun =
        run.length >= 3 &&
        run.every((token, index) => index % 2 === 0 || isOrToken(token)) &&
        atoms.every((atom) => atom?.kind === 'status' && atom.state === 'include') &&
        statusMode !== 'or';
      if (validOrRun) {
        atoms.forEach((atom) => {
          status[(atom as Extract<ParsedAtom, { kind: 'status' }>).key] = 'include';
        });
        statusMode = 'or';
      } else {
        unsupported.push(run.join(' '));
      }
      i = end + 1;
      continue;
    }

    const token = tokens[i]!;
    const atom = parse(token);
    if (atom?.kind === 'status') status[atom.key] = atom.state;
    else if (atom?.kind === 'tag') tags.set(atom.key, atom.state);
    else if (atom?.kind === 'time') time = atom.time;
    else if (atom?.kind === 'crossStatus') cross[atom.key] = atom.state;
    else if (atom?.kind === 'crossText') (cross[atom.key] ??= []).push(atom.term);
    else if (isOrToken(token) || looksLikeDslToken(token, crossRoom)) unsupported.push(token);
    else {
      freeText.push(token);
      const { index } = matches[i]!;
      // A native selection is contiguous. For an interleaved draft, select the last free-text run.
      freeTextSpan = [lastFreeToken === i - 1 ? freeTextSpan![0] : index, index + token.length];
      lastFreeToken = i;
    }
    i += 1;
  }

  const parsed: ParsedThreadFilterQuery = {
    status,
    tags,
    statusMode,
    freeText: freeText.join(' '),
    unsupportedTail: unsupported.join(' '),
    ...(time ? { time } : {}),
    ...(crossRoom
      ? {
          crossRoom: {
            waiting: cross.waiting,
            dm: cross.dm,
            inTerms: normalizeThreadTextTerms(cross.inTerms),
            fromTerms: normalizeThreadTextTerms(cross.fromTerms),
          },
        }
      : {}),
  };
  return { parsed, freeTextSpan };
};

export const parseThreadFilterQuery = (text: string, options?: ParseOptions) =>
  analyzeThreadFilterQuery(text, options).parsed;

export const threadFilterFreeTextSpan = (text: string, options?: ParseOptions) =>
  analyzeThreadFilterQuery(text, options).freeTextSpan;

export const applyParsedThreadFilterQuery = (
  state: ThreadFilterState,
  parsed: ParsedThreadFilterQuery
): ThreadFilterState => {
  const next = { ...state, tags: new Map(parsed.tags) };
  THREAD_FILTER_KEYS.forEach((key) => {
    next[key] = parsed.status[key] ?? 'any';
  });
  if (parsed.time) next.time = parsed.time;
  Object.assign(next, parsed.crossRoom);
  next.statusMode = parsed.statusMode;
  next.freeText = parsed.freeText;
  next.unsupportedQuery = parsed.unsupportedTail;
  return next;
};

export const serializeThreadTextTerm = (
  key: 'in' | 'from',
  { state, value }: DslTextFilter
): string => {
  const operand = /[\s"\\]/.test(value) ? `"${value.replace(/["\\]/g, '\\$&')}"` : value;
  return `${state === 'exclude' ? '-' : ''}${key}:${operand}`;
};

const crossRoomTokens = ({ waiting, dm, inTerms, fromTerms }: ThreadFilterState): string[] => [
  ...(isRestrictedTriState(waiting) ? [`${waiting === 'exclude' ? '-' : ''}is:waiting`] : []),
  ...(isRestrictedTriState(dm) ? [`${dm === 'exclude' ? '-' : ''}is:dm`] : []),
  ...(inTerms ?? []).map((term) => serializeThreadTextTerm('in', term)),
  ...(fromTerms ?? []).map((term) => serializeThreadTextTerm('from', term)),
];

// Time is serialized separately in the filter state and shown in the Time control.
export const serializeThreadFilterQuery = (
  state: ThreadFilterState,
  { crossRoom = false }: ThreadFilterDslOptions = {}
): string => {
  const statuses = (triState: TriState, prefix: 'is:' | '-is:') =>
    THREAD_FILTER_KEYS.filter((key) => state[key] === triState).map((key) => `${prefix}${key}`);
  const tags = [...state.tags.entries()].sort(([left], [right]) => left.localeCompare(right));
  const positives = statuses('include', 'is:');
  const negatives = statuses('exclude', '-is:');
  const positiveTags = tags.filter(([, value]) => value === 'include').map(([key]) => `tag:${key}`);
  const negativeTags = tags
    .filter(([, value]) => value === 'exclude')
    .map(([key]) => `-tag:${key}`);

  return [
    state.statusMode === 'or' && positives.length > 1
      ? positives.join(' OR ')
      : positives.join(' '),
    negatives.join(' '),
    positiveTags.join(' '),
    negativeTags.join(' '),
    ...(crossRoom ? crossRoomTokens(state) : []),
    state.freeText ?? '',
    state.unsupportedQuery ?? '',
  ]
    .filter(Boolean)
    .join(' ');
};
