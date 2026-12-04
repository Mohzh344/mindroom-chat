import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RoomEvent, type EventTimelineSet, type MatrixEvent, type Thread } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import { getThreadReadState, isThreadFinishRead } from '../event-store/threads/roomThreadList';
import {
  collectThreadReceiptEdits,
  getFinishingEdit,
  getThreadReplyActivityTs,
} from '../event-store/threads/streamFinish';
import { isVisibleThreadReplyEvent } from '../event-store/threads/threadUtils';
import { isEventStreaming } from '../event-store/threads/useThreadStreamingState';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useDocumentFocusChange } from '../lib/hooks/useDocumentFocusChange';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useConversationOutOfSightAtom } from '../navigation/conversationView';
import { getAiRunInfo, readOwnStreamStatus } from '../matrix/protocol/aiRun';
import { getEditedEvent, getEventReactions } from '../matrix/room';
import { receiptThreadIds } from '../threads/overview/threadOverviewRefreshCounter';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ThreadTurnFoldView } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';
import { useReaderSees } from './useReaderSees';
import { readVirtualizerHoldOffset } from './widthReflowAnchor';

type Candidate = {
  replyId: string;
  senderId: string;
  anchorId: string;
  index: number;
  ts: number;
} & (
  | { kind: 'streaming' }
  | {
      kind: 'finished' | 'stopped' | 'failed';
      finish: MatrixEvent;
      finishId: string;
      canNotify: boolean;
    }
);

export type ThreadReplyAboveStatus = Candidate['kind'];

type CandidateOptions = {
  events: readonly MatrixEvent[];
  threadId: string;
  thread?: Thread;
  timelineSet: EventTimelineSet;
  indexOffset: number;
  isHidden: (event: MatrixEvent) => boolean;
  folds: ThreadTurnFoldView;
};

/** Finishes to check for visibility, and streams with a later visible row, newest first. */
export const threadReplyAboveCandidates = ({
  events,
  threadId,
  thread,
  timelineSet,
  indexOffset,
  isHidden,
  folds,
}: CandidateOptions): Candidate[] => {
  const anchors = new Map<string, number>();
  const candidates: Candidate[] = [];
  let newestBelow = -Infinity;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const id = event.getId();
    if (!id || event.isRedacted() || isRowlessTimelineEvent(event) || isHidden(event)) continue;
    const fold = folds.breaks.get(id);
    if (fold && !fold.open) anchors.set(id, index + indexOffset);
    const senderId = event.getSender();
    if (senderId && id !== threadId && event.threadRootId === threadId) {
      const base = {
        replyId: id,
        senderId,
        index: index + indexOffset,
        ts: event.getTs(),
        anchorId: id,
      };
      const finish = getFinishingEdit(event, thread);
      const finishId = finish?.getId();
      if (finish && finishId) {
        const content = finish.getContent();
        const status = readOwnStreamStatus(content) ?? getAiRunInfo(content)?.status?.toLowerCase();
        const kind =
          status === 'error' || status === 'failed'
            ? 'failed'
            : status === 'cancelled' || status === 'interrupted' || status === 'stopped'
              ? 'stopped'
              : 'finished';
        candidates.push({
          ...base,
          kind,
          finish,
          finishId,
          ts: getThreadReplyActivityTs(event, finish),
          canNotify: newestBelow !== -Infinity && finish.getTs() > newestBelow,
        });
      } else if (
        newestBelow !== -Infinity &&
        !finish &&
        isEventStreaming(event, getEventReactions(timelineSet, id), timelineSet)
      ) {
        candidates.push({ ...base, kind: 'streaming' });
      }
    }
    if (!folds.hiddenIds.has(id) && fold?.open !== false) {
      newestBelow = Math.max(newestBelow, event.getTs());
    }
  }
  // A closed turn's break stands in for its replies; the jump pins the reply and opens its turn.
  for (const [id, index] of anchors) {
    const hiddenIds = folds.breaks.get(id)!.fold.hiddenIds;
    for (const candidate of candidates) {
      if (hiddenIds.includes(candidate.replyId)) Object.assign(candidate, { anchorId: id, index });
    }
  }
  return candidates.sort((a, b) => b.ts - a.ts);
};

export const useThreadReplyAbove = ({
  viewKey,
  enabled,
  viewerId,
  scrollElement,
  list,
  events,
  threadId,
  thread,
  timelineSet,
  indexOffset,
  isHidden,
  folds,
  onVisibleFinish,
}: CandidateOptions & {
  viewKey: string;
  enabled: boolean;
  viewerId?: string;
  scrollElement: HTMLDivElement | null;
  list: TimelineListLedger;
  onVisibleFinish: (finish: MatrixEvent) => void;
}) => {
  const readerSees = useReaderSees();
  const outOfSight = useAtomValue(useConversationOutOfSightAtom());
  const [{ viewed, dismissed, sent }] = useViewScopedState(viewKey, () => ({
    viewed: new Set<string>(),
    dismissed: new Set<string>(),
    sent: new Set<string>(),
  }));
  const [shown, setShown] = useState<Candidate>();
  const previous = useRef<string>(undefined);
  const candidates = useMemo(
    () =>
      enabled
        ? threadReplyAboveCandidates({
            events,
            threadId,
            thread,
            timelineSet,
            indexOffset,
            isHidden,
            folds,
          })
        : [],
    [enabled, events, threadId, thread, timelineSet, indexOffset, isHidden, folds]
  );
  const { receiptEdits, finishByReply } = useMemo(() => {
    const byReply = new Map<string, MatrixEvent>();
    for (const candidate of candidates) {
      if (candidate.kind !== 'streaming') byReply.set(candidate.replyId, candidate.finish);
    }
    const known =
      thread && byReply.size
        ? events
            .filter((event) => event.threadRootId === threadId && isVisibleThreadReplyEvent(event))
            .map((event) => ({
              edit: getEditedEvent(event.getId()!, event, thread.timelineSet),
              finish: byReply.get(event.getId()!) ?? getFinishingEdit(event, thread),
            }))
        : [];
    return { receiptEdits: collectThreadReceiptEdits(known), finishByReply: byReply };
  }, [candidates, events, thread, threadId]);
  const foldedAnchors = useMemo(() => {
    const anchors = new Map<string, string>();
    for (const [anchorId, { fold, open }] of folds.breaks) {
      if (!open) for (const id of fold.hiddenIds) anchors.set(id, anchorId);
    }
    return anchors;
  }, [folds]);
  const refresh = () => {
    const inner = list.ledger.virtualInnerRef.current;
    let next: Candidate | undefined;
    if (scrollElement?.clientHeight && inner && candidates.length) {
      const { top, bottom } = readableScrollBounds(scrollElement);
      const origin =
        inner.getBoundingClientRect().top - readVirtualizerHoldOffset(list.virtualizer);
      const { elementsCache, measurementsCache } = list.virtualizer;
      const mountedTile = (id: string) => {
        const tile = elementsCache.get(id);
        return tile?.isConnected && inner.contains(tile) ? tile : undefined;
      };
      const replyBounds = (id: string, tile?: Element) =>
        (foldedAnchors.has(id) ? tile : getEventElementById(tile, id))?.getBoundingClientRect();
      const isVisible = (row: DOMRect | undefined) =>
        !!row && row.bottom > row.top && row.bottom > top && row.top < bottom;
      const state =
        thread && receiptEdits.size
          ? getThreadReadState(thread, viewerId, undefined, receiptEdits)
          : undefined;
      const hasUnseenReplyBelow = (candidate: Extract<Candidate, { finish: MatrixEvent }>) => {
        // A receipt on a finish also reads any intervening replies that precede that edit.
        // Don't advance the receipt over one the reader hasn't seen, even if its row is mounted.
        for (let index = candidate.index - indexOffset + 1; index < events.length; index += 1) {
          const event = events[index]!;
          const id = event.getId();
          if (
            !id ||
            event.threadRootId !== threadId ||
            event.getSender() === viewerId ||
            event.getTs() > candidate.finish.getTs() ||
            !isVisibleThreadReplyEvent(event) ||
            isHidden(event)
          )
            continue;
          const finish = finishByReply.get(id);
          const unreadReply =
            event.getTs() > (state?.readUpToTs ?? -Infinity) && !state?.readEventIds.has(id);
          const unreadFinish =
            finish &&
            finish.getTs() <= candidate.finish.getTs() &&
            (!thread || !viewerId || !isThreadFinishRead(thread, viewerId, finish, state));
          if (!unreadReply && !unreadFinish) continue;
          const tile = mountedTile(foldedAnchors.get(id) ?? id);
          if (!isVisible(replyBounds(id, tile) ?? tile?.getBoundingClientRect())) return true;
        }
        return false;
      };
      const reading = !outOfSight && readerSees();
      let finishToRead: Extract<Candidate, { finish: MatrixEvent }> | undefined;
      for (const candidate of candidates) {
        const mounted = mountedTile(candidate.anchorId);
        const row = replyBounds(candidate.replyId, mounted);
        if (candidate.kind !== 'streaming') {
          const { finish, finishId } = candidate;
          const visible = isVisible(row);
          const viewedBefore = viewed.has(finishId);
          if (!visible && !viewedBefore && !candidate.canNotify) continue;
          if (thread && viewerId && isThreadFinishRead(thread, viewerId, finish, state)) continue;
          if (reading && visible) viewed.add(finishId);
          if (
            reading &&
            !finishToRead &&
            (visible || viewedBefore) &&
            !sent.has(finishId) &&
            viewerId !== candidate.senderId &&
            !hasUnseenReplyBelow(candidate)
          )
            finishToRead = candidate;
          if (visible || viewedBefore || dismissed.has(finishId)) continue;
        }
        const item = measurementsCache[candidate.index];
        const end =
          row?.bottom ??
          mounted?.getBoundingClientRect().bottom ??
          (item?.key === candidate.anchorId ? origin + item.end : Infinity);
        if (end <= top) next ??= candidate;
      }
      // The SDK can emit Receipt without accepting its local echo. Record dispatch before sending.
      if (finishToRead) {
        sent.add(finishToRead.finishId);
        onVisibleFinish(finishToRead.finish);
      }
    }
    const key = next && (next.kind === 'streaming' ? `active:${next.replyId}` : next.finishId);
    if (key !== previous.current) {
      previous.current = key;
      setShown(next);
    }
  };
  const refreshRef = useLatestRef(refresh);
  // The virtual window may not re-render for small scrolls, but the readable edge still moves.
  useLayoutEffect(() => {
    if (!scrollElement || !candidates.length) return undefined;
    const onScroll = () => refreshRef.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [scrollElement, candidates.length, refreshRef]);
  const room = thread?.room;
  useLayoutEffect(() => {
    if (!room || !viewerId) return undefined;
    const onReceipt = (receipt: MatrixEvent) => {
      const ids = receiptThreadIds(receipt, viewerId);
      if (!ids || ids.includes(threadId)) refreshRef.current();
    };
    room.on(RoomEvent.Receipt, onReceipt);
    return () => {
      room.removeListener(RoomEvent.Receipt, onReceipt);
    };
  }, [room, threadId, viewerId, refreshRef]);
  useLayoutEffect(refresh);
  useDocumentFocusChange(
    useCallback(
      (inFocus) => {
        if (inFocus) refreshRef.current();
      },
      [refreshRef]
    )
  );

  return {
    shown,
    clear: () => {
      if (shown && shown.kind !== 'streaming') {
        dismissed.add(shown.finishId);
        refresh();
      }
    },
  };
};
