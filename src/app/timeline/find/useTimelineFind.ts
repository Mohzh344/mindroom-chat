import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { subscribeLongTextHydration } from '../../matrix/protocol/longText';
import { getPendingEdits } from '../../matrix/room';
import { useFindTarget } from '../../shortcuts/findTarget';
import { isComposingKey } from '../../shortcuts/shortcuts';
import type { TimelineFindBarProps } from './TimelineFindBar';
import {
  matchTimelineFindEntries,
  prepareTimelineFindEntries,
  resolveActiveMatchIndex,
  sameTimelineFindOccurrence,
  type TimelineFindEntry,
  type TimelineFindOccurrence,
} from './timelineFindIndex';
import type { FindRevealRequest } from '../../messages/findReveal';
import { useFindOlderHistory, type FindOlderHistory } from './useFindOlderHistory';
import { useFindViewport } from './useFindViewport';

type Options = {
  scopeKey: string;
  findEnabled?: boolean;
  passiveHighlightTerms?: readonly string[];
  priority?: number;
  paneRef?: RefObject<HTMLElement | null>;
  containerRef?: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  makeEntries: () => TimelineFindEntry[];
  events: readonly MatrixEvent[];
  timelineSetFor: (event: MatrixEvent) => TimelineFindEntry['timelineSet'];
  mx: MatrixClient;
  encrypted: boolean;
  onDecrypted?: () => void;
  onSearchActivity?: (searching: boolean) => void;
  scrollToEvent: (eventId: string) => boolean;
  onRevealEvent?: (eventId: string) => void;
  older?: FindOlderHistory;
};

type Draft = {
  scope?: string;
  query: string;
  visible?: ReadonlySet<string>;
  selected?: TimelineFindOccurrence;
  revealRequest?: FindRevealRequest;
};
const EMPTY_DRAFT: Draft = { query: '' };

const visibleIds = (root: HTMLElement | null) => {
  const viewport = root?.getBoundingClientRect();
  const ids = new Set<string>();
  if (viewport && viewport.height > 0) {
    root?.querySelectorAll<HTMLElement>('[data-message-id]').forEach((row) => {
      const rect = row.getBoundingClientRect();
      if (row.dataset.messageId && rect.bottom > viewport.top && rect.top < viewport.bottom)
        ids.add(row.dataset.messageId);
    });
  }
  return ids;
};

let lastOpenedPane: string | undefined;

export function useTimelineFind(options: Options) {
  const {
    scopeKey,
    findEnabled = true,
    priority,
    scrollRef,
    makeEntries,
    events,
    mx,
    encrypted,
    older,
  } = options;
  const current = useLatestRef(options);
  const paneId = useId();
  const localContainerRef = useRef<HTMLDivElement>(null);
  const containerRef = options.containerRef ?? localContainerRef;
  const paneRef = options.paneRef ?? containerRef;
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const nonce = useRef(0);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const { query, selected, visible } = draft;
  const open = findEnabled && draft.scope === scopeKey;
  const revealRequest = open ? draft.revealRequest : undefined;
  const searching = open && !!query.trim();
  useLayoutEffect(() => {
    current.current.onSearchActivity?.(searching);
  }, [current, searching]);
  useLayoutEffect(() => {
    setDraft(EMPTY_DRAFT);
    previousFocus.current = null;
  }, [scopeKey, findEnabled]);

  const [contentRevision, repaint] = useState(0);
  useLayoutEffect(() => {
    if (!searching) return undefined;
    return subscribeLongTextHydration(mx, () => repaint((n) => n + 1));
  }, [mx, searching]);
  const preparedEntries = useMemo(() => {
    void contentRevision;
    return searching ? prepareTimelineFindEntries(makeEntries(), mx) : [];
  }, [makeEntries, contentRevision, mx, searching]);
  const occurrences = useMemo(
    () => (searching ? matchTimelineFindEntries(preparedEntries, query) : []),
    [preparedEntries, query, searching]
  );
  const activeIndex = resolveActiveMatchIndex(occurrences, selected, visible);
  const active = occurrences[activeIndex];

  const jump = useCallback(
    (match: TimelineFindOccurrence) => {
      const request = { eventId: match.eventId, nonce: ++nonce.current };
      setDraft((d) => ({ ...d, selected: match, revealRequest: request }));
      current.current.onRevealEvent?.(match.eventId);
    },
    [current]
  );
  // A prepend preserves the same occurrence without jumping. If an edit or redaction removes it,
  // reveal the fallback match instead of leaving the reader at a now-unrelated row.
  useLayoutEffect(() => {
    if (active && !sameTimelineFindOccurrence(active, selected)) jump(active);
  }, [active, jump, selected]);

  const close = useCallback(() => {
    setDraft(({ query: retainedQuery }) => ({ query: retainedQuery }));
    const focus = previousFocus.current;
    if (focus?.isConnected && !focus.closest('[inert]')) focus.focus({ preventScroll: true });
    else scrollRef.current?.focus({ preventScroll: true });
    previousFocus.current = null;
  }, [scrollRef]);
  const navigate = (delta: number) => {
    if (!open) return false;
    const match = occurrences[(activeIndex + delta + occurrences.length) % occurrences.length];
    if (match) jump(match);
    return true;
  };
  useFindTarget({
    containerRef: paneRef,
    enabled: findEnabled,
    priority,
    handlers: {
      open: () => {
        lastOpenedPane = paneId;
        if (open) {
          inputRef.current?.focus();
          inputRef.current?.select();
          if (active) jump(active);
        } else {
          const origin = document.activeElement;
          previousFocus.current =
            origin instanceof HTMLElement && paneRef.current?.contains(origin) ? origin : null;
          setDraft({ scope: scopeKey, query, visible: visibleIds(scrollRef.current) });
        }
        return true;
      },
      next: () => navigate(1),
      previous: () => navigate(-1),
      isOpen: () => open,
    },
  });
  useLayoutEffect(() => {
    if (!open) return undefined;
    inputRef.current?.focus();
    inputRef.current?.select();
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isComposingKey(event) ||
        hasOpenOverlay()
      )
        return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-search-bar]')) return;
      const ownsFocus = target instanceof Node && paneRef.current?.contains(target);
      if (!ownsFocus && !(lastOpenedPane === paneId && target === document.body)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    // Focused editors/popovers get first refusal; the room's window Escape handler runs next.
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (lastOpenedPane === paneId) lastOpenedPane = undefined;
    };
  }, [close, open, paneId, paneRef]);

  const settled = useFindViewport({
    paneId,
    query,
    passiveHighlightTerms: options.passiveHighlightTerms,
    searching,
    active,
    inputRef,
    scrollRef,
    revealRequest,
    scrollToEvent: options.scrollToEvent,
  });
  const history = useFindOlderHistory(
    older,
    searching ? JSON.stringify([scopeKey, query]) : undefined,
    settled
  );

  useEffect(() => {
    if (!searching || !encrypted) return undefined;
    const candidates = new Set<MatrixEvent>();
    events.forEach((event) => {
      candidates.add(event);
      getPendingEdits(event.getId() ?? '', event, current.current.timelineSetFor(event)).forEach(
        (edit) => candidates.add(edit)
      );
    });
    const pending = [...candidates].filter(
      (event) => event.shouldAttemptDecryption() || event.isBeingDecrypted()
    );
    let index = 0;
    let cancelled = false;
    let timer = 0;
    const batch = () => {
      if (cancelled) return;
      const page = pending.slice(index, index + 12);
      index += page.length;
      void Promise.allSettled(page.map(async (event) => mx.decryptEventIfNeeded(event))).then(
        () => {
          if (cancelled) return;
          if (page.some((event) => event.getClearContent())) {
            current.current.onDecrypted?.();
            repaint((n) => n + 1);
          }
          if (index < pending.length) timer = window.setTimeout(batch, 0);
        }
      );
    };
    if (pending.length) timer = window.setTimeout(batch, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [current, encrypted, events, mx, scopeKey, searching]);

  const bar: TimelineFindBarProps = {
    inputRef,
    query,
    activeIndex,
    matchCount: occurrences.length,
    hasMoreOlder: older?.hasMore,
    ...history,
    onQueryChange: (value) =>
      setDraft({ scope: scopeKey, query: value, visible: visibleIds(scrollRef.current) }),
    onNext: () => navigate(1),
    onPrevious: () => navigate(-1),
    onClose: close,
  };
  return { open, containerRef, revealRequest, bar };
}
