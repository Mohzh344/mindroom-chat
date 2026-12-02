import type { MatrixEvent } from 'matrix-js-sdk';
import { isEventOrderedAfter, reactionOrEditEvent, resolveMessageEdits } from '../../matrix/room';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  AI_RUN_TOKEN_KINDS,
  MICROS_PER_USD,
  getAiRunInfo,
  getAiRunTokenCounts,
  type AiRunInfo,
  type AiRunTokenCounts,
  getStreamStatusFromContent,
} from '../../matrix/protocol/aiRun';

type ConversationCostTotal = {
  usd: number;
  hasUnknownCost: boolean;
  /** Replies that carried a cost. */
  replyCount: number;
};

type ConversationTokenTotal = {
  counts: AiRunTokenCounts;
  hasUnknownUsage: boolean;
  /** Replies that reported tokens. */
  replyCount: number;
};

export type ThreadConversationCost = {
  historyComplete: boolean;
  /** Whether history and cost are both complete across the whole thread. */
  complete: boolean;
  /** The conversation's cost through priced replies, or the prior floor at unreadable replies. */
  byEventId: ReadonlyMap<string, ConversationCostTotal>;
  /** Each priced reply's cost, its subagents' included, in thread order. */
  replies: readonly { eventId: string; usd: number }[];
  /**
   * The conversation's tokens by kind through replies that reported any, or the prior floor at
   * unreadable replies. The metadata gives subagents' cost, not their tokens.
   */
  tokensByEventId: ReadonlyMap<string, ConversationTokenTotal>;
};

type SummarizeOptions = {
  historyComplete: boolean;
  /** Senders whose cost metadata counts; anyone else can write the same keys. */
  isTrustedSender: (userId: string) => boolean;
  ignoredUserIds?: ReadonlySet<string>;
  getEdits?: (event: MatrixEvent) => readonly MatrixEvent[];
  supersedableIds?: ReadonlySet<string>;
};

// Replies that ended so, by their run's status or, on a terminal note without run metadata, their
// stream status: their usage can be unknown, and then the backend leaves the cost out. A completed
// run leaves it out only when it used no priced model, so it cost nothing.
export const UNKNOWN_COST_ENDINGS = new Set(['cancelled', 'error', 'interrupted']);
export const unknownRunAmounts = (run: AiRunInfo | undefined, content: Record<string, unknown>) => {
  const endedEarly = [run?.status, getStreamStatusFromContent(content)].some(
    (ending) => ending && UNKNOWN_COST_ENDINGS.has(ending)
  );
  return {
    cost:
      run?.costUnknown === true ||
      (endedEarly && run?.costUnknown !== false && run?.costUsd === undefined),
    usage: endedEarly && run?.inputTokens === undefined && run?.outputTokens === undefined,
  };
};

export const summarizeThreadConversationCost = (
  events: readonly MatrixEvent[],
  { historyComplete, isTrustedSender, getEdits, ignoredUserIds, supersedableIds }: SummarizeOptions
): ThreadConversationCost | undefined => {
  const byEventId = new Map<string, ConversationCostTotal>();
  const replies: { eventId: string; usd: number }[] = [];
  let micros = 0;
  let replyCount = 0;
  let hasUnknownCost = false;
  let hasUnknownUsage = false;
  const tokensByEventId = new Map<string, ConversationTokenTotal>();
  let tokens: AiRunTokenCounts = {};
  let tokenReplyCount = 0;
  events.forEach((event) => {
    const eventId = event.getId();
    const sender = event.getSender() ?? '';
    // Edits and reactions carry no cost of their own; a reply's latest edit is read through it.
    if (!eventId || reactionOrEditEvent(event) || event.isRedacted()) return;
    if (!isTrustedSender(sender) || ignoredUserIds?.has(sender)) return;
    const { shown, content, pending, aiRunSource } = resolveMessageEdits(
      event,
      getEdits?.(event) ?? []
    );
    const run = getAiRunInfo(content);
    const runSource = run ? (aiRunSource ?? event) : shown;
    const originalUnreadable = isUnreadableYet(event);
    if (
      supersedableIds?.has(eventId) ||
      (!shown && originalUnreadable) ||
      pending.some(
        (edit) =>
          !shown ||
          isEventOrderedAfter(edit, shown) ||
          (runSource && isEventOrderedAfter(edit, runSource))
      )
    ) {
      // A superseded revision's spend and usage need not be part of the final reply.
      hasUnknownCost = true;
      hasUnknownUsage = true;
      byEventId.set(eventId, { usd: micros / MICROS_PER_USD, replyCount, hasUnknownCost });
      if (tokenReplyCount > 0) {
        tokensByEventId.set(eventId, {
          counts: tokens,
          replyCount: tokenReplyCount,
          hasUnknownUsage,
        });
      }
      return;
    }
    const replyTokens = run ? getAiRunTokenCounts(run) : {};
    const hasTokens = Object.keys(replyTokens).length > 0;
    const olderUnreadable = !aiRunSource && pending.length > 0;
    const unknown = unknownRunAmounts(run, content);
    hasUnknownCost ||=
      (olderUnreadable &&
        run?.costUsd === undefined &&
        run?.subagentsCostUsd === undefined &&
        run?.costUnknown === undefined) ||
      unknown.cost;
    hasUnknownUsage ||= (olderUnreadable && !hasTokens) || unknown.usage;
    if (hasTokens) {
      // A copy, since each reply keeps the sum through it.
      tokens = { ...tokens };
      AI_RUN_TOKEN_KINDS.forEach((kind) => {
        const count = replyTokens[kind];
        if (count) tokens[kind] = (tokens[kind] ?? 0) + count;
      });
      tokenReplyCount += 1;
      tokensByEventId.set(eventId, {
        counts: tokens,
        replyCount: tokenReplyCount,
        hasUnknownUsage,
      });
    }
    // A reply's spend is its own cost plus its subagents'; either alone prices it.
    const costs = [run?.costUsd, run?.subagentsCostUsd].filter(
      (usd): usd is number => usd !== undefined
    );
    if (costs.length === 0) return;
    const replyMicros = costs.reduce((sum, usd) => sum + Math.round(usd * MICROS_PER_USD), 0);
    micros += replyMicros;
    replyCount += 1;
    replies.push({ eventId, usd: replyMicros / MICROS_PER_USD });
    byEventId.set(eventId, { usd: micros / MICROS_PER_USD, replyCount, hasUnknownCost });
  });
  if (byEventId.size === 0 && tokenReplyCount === 0) return undefined;
  return {
    historyComplete,
    complete: historyComplete && !hasUnknownCost,
    byEventId,
    replies,
    tokensByEventId,
  };
};
