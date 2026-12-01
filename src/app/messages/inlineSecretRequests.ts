import {
  createContext,
  use,
  useContext,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import {
  MINDROOM_SECRET_REQUEST_KEY,
  parseSecretRequestContent,
  type SecretRequest,
} from '../matrix/protocol/secretRequest';

const EMPTY_IDS: ReadonlySet<string> = new Set();

/** A done secret request the reply whose tool call asked may draw, at that call's line. */
export type InlineSecretRequest = {
  /** The card's event, whose own row hides once the line draws it. */
  eventId: string;
  request: SecretRequest;
  /** The card's sender, the agent that asked. */
  agentUserId: string;
};

/**
 * A mounted line claims its card's standalone row. The claim outlives virtualizer eviction
 * to keep row heights stable. It ends when the reply stops drawing the line, remounts without
 * it, is folded away, or loses permission to draw it.
 */
export type DrawnSecretRequests = {
  subscribe: (listener: () => void) => () => void;
  /** Claimed card IDs, including detached claims; only adding or removing an ID changes this. */
  getIds: () => ReadonlySet<string>;
  /** The mounted drawer, if any. A detached claim has no drawer. */
  drawerOf: (cardId: string) => object | undefined;
  /** Whether the card's mounted line shows, not kept hidden with its reply's calls. */
  shows: (cardId: string) => boolean;
  /**
   * `drawer` mounted the card's line, `hidden` with its reply's calls or not. False when another
   * drawer's line is mounted (one per card), unless that one is hidden and this one shows.
   */
  take: (cardId: string, drawer: object, hidden?: boolean) => boolean;
  /** The reply no longer draws the line. */
  release: (cardId: string, drawer: object) => void;
  /** The reply left the virtual window, so keep the claim but not the drawer. */
  detach: (cardId: string, drawer: object) => void;
  /** The reply is back or is folded away; drop any claims without a drawer. */
  reconcile: (cardIds: Iterable<string>) => void;
  /** Drop all claims and drawers the plan no longer allows. */
  prune: (allowedCardIds: ReadonlySet<string>) => void;
};

export const createDrawnSecretRequests = (): DrawnSecretRequests => {
  // An absent key is unclaimed; a null value keeps the claim without a mounted drawer.
  const claims = new Map<string, { drawer: object; hidden: boolean } | null>();
  const listeners = new Set<() => void>();
  let ids: ReadonlySet<string> = EMPTY_IDS;
  const notify = (idsChanged: boolean) => {
    if (idsChanged) ids = claims.size === 0 ? EMPTY_IDS : new Set(claims.keys());
    [...listeners].forEach((listener) => listener());
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getIds: () => ids,
    drawerOf: (cardId) => claims.get(cardId)?.drawer,
    shows: (cardId) => {
      const current = claims.get(cardId);
      return Boolean(current && !current.hidden);
    },
    take: (cardId, drawer, hidden = false) => {
      const current = claims.get(cardId);
      if (current?.drawer === drawer) {
        if (current.hidden === hidden) return true;
      } else if (current && (hidden || !current.hidden)) return false;
      claims.set(cardId, { drawer, hidden });
      notify(current === undefined);
      return true;
    },
    release: (cardId, drawer) => {
      if (claims.get(cardId)?.drawer !== drawer) return;
      claims.delete(cardId);
      notify(true);
    },
    detach: (cardId, drawer) => {
      if (claims.get(cardId)?.drawer !== drawer) return;
      claims.set(cardId, null);
      notify(false);
    },
    reconcile: (cardIds) => {
      let idsChanged = false;
      for (const id of cardIds) {
        if (claims.get(id) === null && claims.delete(id)) idsChanged = true;
      }
      if (idsChanged) notify(true);
    },
    prune: (allowedCardIds) => {
      let idsChanged = false;
      for (const id of claims.keys()) {
        if (allowedCardIds.has(id)) continue;
        claims.delete(id);
        idsChanged = true;
      }
      if (idsChanged) notify(true);
    },
  };
};

export type InlineSecretRequestPlan = {
  /** The requests each reply may draw, by the reply's event ID, then by the ID of the call. */
  byReply: ReadonlyMap<string, ReadonlyMap<string, InlineSecretRequest>>;
  /** Replies with a request not done yet (its card a row of its own): their work stays unfolded. */
  waitingReplyIds: ReadonlySet<string>;
  drawn: DrawnSecretRequests;
};

export const inlineSecretRequestCardIds = (
  byReply: InlineSecretRequestPlan['byReply']
): ReadonlySet<string> => {
  const ids = new Set<string>();
  byReply.forEach((calls) => calls.forEach(({ eventId }) => ids.add(eventId)));
  return ids;
};

export const NO_INLINE_SECRET_REQUESTS: InlineSecretRequestPlan = {
  byReply: new Map(),
  waitingReplyIds: new Set(),
  drawn: createDrawnSecretRequests(),
};

/** The agent cards among `events` that carry a request, the ones a plan reads. */
export const secretRequestCards = (
  events: readonly MatrixEvent[],
  isAgent: (userId: string | undefined) => boolean
): MatrixEvent[] =>
  events.filter(
    (event) =>
      // A card's first content has the key too.
      MINDROOM_SECRET_REQUEST_KEY in event.getOriginalContent() && isAgent(event.getSender())
  );

/**
 * Which secret request cards a thread's replies may draw at their tool calls, and nothing about
 * whether they do: a reply draws a request where the body it shows has the named call's line
 * (HtmlBlocks.tsx `ToolRun`), and that line claims the card's row (`drawn`). Only
 * a request the agent's edit marked done may move: one still open keeps its row, the form in it,
 * right under the reply its call blocks. A done card may move to the reply it names, loaded in
 * the thread from the card's agent, at the call it names. Not the thread's root, an ignored
 * sender's card or one the route or a jump opened (`revealed`), and one card per call: a later
 * card that names the same call keeps its row.
 */
export const planInlineSecretRequests = ({
  cards,
  getEvent,
  getContent,
  ignored,
  revealed,
  threadId,
}: {
  cards: readonly MatrixEvent[];
  getEvent: (eventId: string) => MatrixEvent | undefined;
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  ignored: ReadonlySet<string>;
  revealed: ReadonlySet<string>;
  threadId?: string;
}): Omit<InlineSecretRequestPlan, 'drawn'> => {
  const waitingReplyIds = new Set<string>();
  const byReply = new Map<string, Map<string, InlineSecretRequest>>();
  cards.forEach((card) => {
    const eventId = card.getId();
    const agentUserId = card.getSender();
    if (!eventId || !agentUserId || card.isRedacted() || ignored.has(agentUserId)) return;
    const request = parseSecretRequestContent(getContent(card));
    const anchor = request?.anchor;
    if (!request || !anchor || eventId === threadId) return;
    const replyId = anchor.responseEventId;
    const reply = getEvent(replyId);
    if (!reply || reply === card || reply.isRedacted() || reply.getSender() !== agentUserId) return;
    if (request.status === 'pending') {
      waitingReplyIds.add(replyId);
      return;
    }
    if (revealed.has(eventId)) return;
    const calls = byReply.get(replyId) ?? new Map<string, InlineSecretRequest>();
    if (calls.has(anchor.toolCallId)) return;
    calls.set(anchor.toolCallId, { eventId, request, agentUserId });
    byReply.set(replyId, calls);
  });
  return { byReply, waitingReplyIds };
};

/** Plain data the same, as parsed requests are: objects, arrays and primitives. */
const sameData = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) =>
      sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    )
  );
};

/** Whether two plans allow the same: the timeline keeps the older, so its replies do not redraw. */
export const sameInlineSecretRequestPlan = (
  a: Omit<InlineSecretRequestPlan, 'drawn'>,
  b: Omit<InlineSecretRequestPlan, 'drawn'>
): boolean =>
  a.waitingReplyIds.size === b.waitingReplyIds.size &&
  [...a.waitingReplyIds].every((id) => b.waitingReplyIds.has(id)) &&
  a.byReply.size === b.byReply.size &&
  [...a.byReply].every(([replyId, calls]) => {
    const others = b.byReply.get(replyId);
    return (
      others?.size === calls.size &&
      [...calls].every(([callId, drawn]) => {
        const other = others.get(callId);
        return other?.eventId === drawn.eventId && sameData(other.request, drawn.request);
      })
    );
  });

/** The timeline's inline secret requests (planInlineSecretRequests), for its replies to draw. */
export const InlineSecretRequestsContext =
  createContext<InlineSecretRequestPlan>(NO_INLINE_SECRET_REQUESTS);

const NO_CALLS: ReadonlyMap<string, InlineSecretRequest> = new Map();

/** The requests a reply may draw, by call ID; none outside a timeline that plans them. */
export const useInlineSecretRequests = (
  replyEventId: string | undefined
): ReadonlyMap<string, InlineSecretRequest> =>
  (replyEventId && use(InlineSecretRequestsContext).byReply.get(replyEventId)) || NO_CALLS;

/** Whether a request of the reply's tool calls is not done yet, its card a row under the reply. */
export const useSecretRequestWaiting = (replyEventId: string | undefined): boolean =>
  !!replyEventId && use(InlineSecretRequestsContext).waitingReplyIds.has(replyEventId);

/** The cards whose rows hide: claims still allowed by the current plan, even before pruning. */
export const useDrawnSecretRequestIds = ({
  byReply,
  drawn,
}: InlineSecretRequestPlan): ReadonlySet<string> => {
  const ids = useSyncExternalStore(drawn.subscribe, drawn.getIds);
  return useMemo(() => {
    if (ids.size === 0) return ids;
    const allowed = inlineSecretRequestCardIds(byReply);
    const kept = [...ids].filter((id) => allowed.has(id));
    return kept.length === ids.size ? ids : kept.length > 0 ? new Set(kept) : EMPTY_IDS;
  }, [byReply, ids]);
};

export type SecretRequestRowScope = { mounted: boolean };
export const SecretRequestRowScopeContext = createContext<SecretRequestRowScope | undefined>(
  undefined
);

/**
 * Mount the requested card's line on `lineRef`, even when `hidden` with the reply's calls.
 * If the place is `taken` by another mounted drawer or is inside a `<details>`, render an
 * ordinary tool line instead. A shown line can take over from a hidden one.
 *
 * The mounted line claims the standalone row. Unmounting normally releases the claim, but
 * virtualizer eviction detaches only the drawer. A detached claim does not block a new drawer.
 */
export const useSecretRequestLine = (
  cardId: string,
  wanted: boolean,
  hidden = false
): { line: boolean; taken: boolean; lineRef: RefObject<HTMLDivElement | null> } => {
  const { drawn } = useContext(InlineSecretRequestsContext);
  const rowScope = useContext(SecretRequestRowScopeContext);
  const [self] = useState(() => ({}));
  const lineRef = useRef<HTMLDivElement>(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const [inDetails, setInDetails] = useState(false);
  const [, giveWay] = useReducer((count: number) => count + 1, 0);
  const drawer = useSyncExternalStore(drawn.subscribe, () => drawn.drawerOf(cardId));
  const holderShows = useSyncExternalStore(drawn.subscribe, () => drawn.shows(cardId));
  const taken = inDetails || (drawer !== undefined && drawer !== self && (hidden || holderShows));
  const line = wanted && !taken;
  useLayoutEffect(() => {
    if (!line) return undefined;
    if (lineRef.current?.closest('details')) {
      setInDetails(true);
      return undefined;
    }
    if (!drawn.take(cardId, self, hiddenRef.current)) giveWay();
    return () =>
      rowScope && !rowScope.mounted ? drawn.detach(cardId, self) : drawn.release(cardId, self);
  }, [cardId, drawn, line, rowScope, self]);
  useLayoutEffect(() => {
    if (line && drawn.drawerOf(cardId) === self) drawn.take(cardId, self, hidden);
  }, [cardId, drawn, hidden, line, self]);
  return { line, taken, lineRef };
};
