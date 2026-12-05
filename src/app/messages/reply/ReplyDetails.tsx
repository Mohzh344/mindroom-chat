import React, { ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Text } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { ProviderModelIcon } from '../../ui/ProviderModelIcon';
import { IconTooltip } from '../../ui/IconTooltip';
import type { ThreadConversationCost } from '../../event-store/threads/threadConversationCost';
import { useThreadConversationCost } from '../../event-store/threads/useThreadConversationCost';
import type { AiRunInfo } from '../../matrix/protocol/aiRun';
import {
  formatAiRunCompactNumber,
  formatAiRunNumber,
  formatAiRunPercentage,
  formatAiRunTimeToFirstToken,
  formatAiRunTokensPerSecond,
  formatCostUsd,
  formatConversationCostUsd,
  getAiRunContextBarSegments,
  getAiRunContextLabel,
  getAiRunTokenCountParts,
  getAiRunTokenParts,
  isFlaggedAiRunStatus,
} from '../agent-run/aiRunDisplay';
import { getAiRunCompactModelLabel } from '../../matrix/protocol/aiRunModelLabel';
import * as segmented from '../../ui/styles/Segmented.css';
import * as css from './ReplyDetails.css';
import { ReplyTechnicalDetails } from './ReplyTechnicalDetails';

// Enough bars to read a long thread's shape without each one shrinking to a hairline.
const MAX_HISTORY_BARS = 40;

function Section({
  title,
  value,
  action,
  children,
}: {
  title: string;
  value?: string;
  /** A control in place of the value. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={css.Section}>
      <div className={css.SectionHeader}>
        <Text as="h3" size="L400" priority="300">
          {title}
        </Text>
        {value && (
          <Text size="T200" className={css.HeaderValue}>
            {value}
          </Text>
        )}
        {action}
      </div>
      {children}
    </section>
  );
}

type MeterPart = {
  key: keyof typeof css.Segment;
  label: string;
  tokens: number;
  percentage: number;
};

/**
 * A bar split into parts, each naming its tokens and share on hover. A bar without a legend
 * names its parts to screen readers itself.
 */
function Meter({ parts, legend = false }: { parts: MeterPart[]; legend?: boolean }) {
  const language = useAppLanguageCode();
  const amount = (part: MeterPart) =>
    `${formatAiRunNumber(part.tokens, language)} · ${formatAiRunPercentage(
      part.percentage,
      language
    )}`;
  return (
    <div
      className={css.Meter}
      aria-hidden={legend || undefined}
      role={legend ? undefined : 'img'}
      aria-label={
        legend ? undefined : parts.map((part) => `${part.label} ${amount(part)}`).join(', ')
      }
    >
      {parts.map((part) => (
        <IconTooltip key={part.key} label={part.label} hint={amount(part)} position="Top">
          {(triggerRef) => (
            <span
              ref={triggerRef}
              className={css.Segment[part.key]}
              style={{ width: `${part.percentage}%` }}
            />
          )}
        </IconTooltip>
      ))}
    </div>
  );
}

/** Each priced reply's cost as a bar, this reply highlighted, in a window around it for long threads. */
function CostHistory({ threadCost, index }: { threadCost: ThreadConversationCost; index: number }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  // The reply under the pointer, which the caption names in place of this one. It is kept by
  // event ID, because replies can arrive or be redacted while the dialog is open.
  const [pointedId, setPointedId] = useState<string>();
  const { replies, historyComplete } = threadCost;
  const pointedIndex = replies.findIndex((reply) => reply.eventId === pointedId);
  const pointed = pointedIndex < 0 ? undefined : pointedIndex;
  const start = Math.max(
    0,
    Math.min(index - MAX_HISTORY_BARS / 2, replies.length - MAX_HISTORY_BARS)
  );
  const shown = replies.slice(start, start + MAX_HISTORY_BARS);
  const highest = Math.max(...shown.map(({ usd }) => usd));
  // Without older replies the numbers would be wrong, so a reply is named by its cost alone.
  const replyLabel = (position: number) => {
    const cost = formatCostUsd(replies[position]!.usd, language);
    return historyComplete
      ? t('mindroomUi.messages.mindroomReplyDetails.costHistoryBar', { index: position + 1, cost })
      : cost;
  };
  // Reading the bar from the pointer's position lets a finger drag across the bars as a mouse does.
  const point = (event: React.PointerEvent<HTMLOListElement>) => {
    const x = event.clientX;
    const bars = [...event.currentTarget.children].map((bar) => bar.getBoundingClientRect());
    if (!bars.some((bar) => x >= bar.left) || !bars.some((bar) => x <= bar.right)) {
      setPointedId(undefined);
      return;
    }
    // The nearest bar, whichever way the bars run, so right-to-left languages point right too.
    const distance = (bar: DOMRect) => Math.abs(x - (bar.left + bar.right) / 2);
    const offset = bars.reduce(
      (nearest, bar, candidate) => (distance(bar) < distance(bars[nearest]!) ? candidate : nearest),
      0
    );
    setPointedId(shown[offset]!.eventId);
  };
  let caption: string;
  if (pointed !== undefined) caption = replyLabel(pointed);
  else if (historyComplete) {
    caption = t('mindroomUi.messages.mindroomReplyDetails.costHistoryPosition', {
      index: index + 1,
      count: replies.length,
    });
  } else caption = t('mindroomUi.messages.mindroomReplyDetails.thisReply');
  return (
    <div>
      {/* A list, so a screen reader reads each reply's cost without pointing at it. */}
      <ol
        className={css.Bars}
        aria-label={t('mindroomUi.messages.mindroomReplyDetails.costHistory')}
        onPointerDown={point}
        onPointerMove={point}
        onPointerLeave={(event) => {
          // A tap keeps its reply named after the finger lifts.
          if (event.pointerType === 'mouse') setPointedId(undefined);
        }}
        // A finger that starts a vertical scroll on the bars did not mean to point at one.
        onPointerCancel={() => setPointedId(undefined)}
      >
        {shown.map(({ eventId, usd }, offset) => {
          const position = start + offset;
          const place = position < index ? 'earlier' : position === index ? 'current' : 'later';
          return (
            <li
              key={eventId}
              data-position={place}
              data-pointed={position === pointed ? 'true' : undefined}
              aria-current={place === 'current' ? 'true' : undefined}
              className={css.Bar[place]}
              style={{ height: `${Math.max(8, highest > 0 ? (usd / highest) * 100 : 0)}%` }}
            >
              <span className={css.HiddenLabel}>{replyLabel(position)}</span>
            </li>
          );
        })}
      </ol>
      <div className={css.Caption}>
        <span>{caption}</span>
        {/* A long thread shows a window of its replies; the range says which. */}
        {historyComplete && shown.length < replies.length && (
          <span className={css.Range}>
            {start + 1}–{start + shown.length}
          </span>
        )}
      </div>
    </div>
  );
}

const replyCountLabel = (t: TFunction, count: number, historyComplete?: boolean) =>
  t(
    historyComplete
      ? 'mindroomUi.messages.mindroomReplyDetails.replyCount'
      : 'mindroomUi.messages.mindroomReplyDetails.loadedReplyCount',
    { count }
  );

function CostCard({
  info,
  eventId,
  threadCost,
  loading,
  retry,
}: {
  info: AiRunInfo;
  eventId?: string;
  threadCost?: ThreadConversationCost;
  loading: boolean;
  retry?: ReactNode;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const { costUsd, subagentsCostUsd } = info;
  const throughReply = eventId ? threadCost?.byEventId.get(eventId) : undefined;
  const index =
    threadCost && eventId ? threadCost.replies.findIndex((reply) => reply.eventId === eventId) : -1;
  const historyComplete = threadCost?.historyComplete === true;
  const conversationCost =
    throughReply &&
    formatConversationCostUsd(
      throughReply.usd,
      historyComplete && !throughReply.hasUnknownCost,
      t,
      language
    );
  const replyCount = throughReply && replyCountLabel(t, throughReply.replyCount, historyComplete);
  const subagentsLabel = t('mindroomUi.messages.mindroomReplyDetails.subagents');
  return (
    <section
      className={css.CostCard}
      aria-label={t('mindroomUi.messages.mindroomReplyDetails.cost')}
    >
      <div className={throughReply || loading || retry ? css.CostFigures.two : css.CostFigures.one}>
        <div className={css.CostFigure}>
          <span className={css.CostLabel}>
            {costUsd === undefined
              ? subagentsLabel
              : t('mindroomUi.messages.mindroomReplyDetails.thisReply')}
          </span>
          <span className={css.CostValue}>
            {formatCostUsd(costUsd ?? subagentsCostUsd ?? 0, language)}
          </span>
          {costUsd !== undefined && subagentsCostUsd !== undefined && (
            <span className={css.CostPart}>
              <span>{subagentsLabel}</span>
              <span className={css.CostPartValue}>{formatCostUsd(subagentsCostUsd, language)}</span>
            </span>
          )}
        </div>
        {(throughReply || loading || retry) && (
          <div className={css.CostFigure}>
            <span className={css.CostLabel}>
              {t('mindroomUi.messages.mindroomReplyDetails.conversationSoFar')}
            </span>
            {loading ? (
              <span role="status">{t('mindroomUi.messages.mindroomReplyDetails.calculating')}</span>
            ) : (
              <>
                {conversationCost && <span className={css.CostValue}>{conversationCost}</span>}
                {throughReply && (
                  <span className={css.CostNote}>
                    {throughReply.hasUnknownCost
                      ? t('mindroomUi.messages.mindroomReplyDetails.someSpendUnknown', {
                          replies: replyCount,
                        })
                      : replyCount}
                  </span>
                )}
                {retry}
              </>
            )}
          </div>
        )}
      </div>
      {!loading && threadCost && index >= 0 && threadCost.replies.length > 1 && (
        <CostHistory threadCost={threadCost} index={index} />
      )}
    </section>
  );
}

const TOKEN_VIEWS = ['thisReply', 'conversation'] as const;

/** What this reply's tokens, or in a thread the conversation's through it, were spent on. */
function Tokens({
  info,
  eventId,
  threadCost,
}: {
  info: AiRunInfo;
  eventId?: string;
  threadCost?: ThreadConversationCost;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [view, setView] = useState<(typeof TOKEN_VIEWS)[number]>('thisReply');
  const throughReply = eventId ? threadCost?.tokensByEventId.get(eventId) : undefined;
  const reply = getAiRunTokenParts(info, t);
  const conversation = throughReply && getAiRunTokenCountParts(throughReply.counts, t);
  if (!reply) return null;
  const tokens = view === 'conversation' && conversation ? conversation : reply;
  const complete =
    tokens === reply || (!!threadCost?.historyComplete && !throughReply?.hasUnknownUsage);
  // The conversation's sums read short, but a lower bound stays exact: a rounded-up short count
  // would claim more than was counted.
  const amount = (count: number) =>
    tokens === reply || !complete
      ? formatAiRunNumber(count, language)
      : formatAiRunCompactNumber(count, language);
  let label = t('mindroomUi.messages.mindroomReplyDetails.thisReply');
  if (tokens !== reply && throughReply) {
    const replies = replyCountLabel(t, throughReply.replyCount, threadCost?.historyComplete);
    label = `${t('mindroomUi.messages.mindroomReplyDetails.conversationSoFar')} · ${replies}`;
  }
  const total = amount(tokens.total);
  return (
    <Section
      title={t('mindroomUi.messages.mindroomReplyDetails.tokens')}
      action={
        conversation && (
          // Two toggle buttons rather than a radio group, which would owe roving focus and arrow keys.
          <div
            className={segmented.Segments}
            role="group"
            aria-label={t('mindroomUi.messages.mindroomReplyDetails.tokens')}
          >
            {TOKEN_VIEWS.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={view === id}
                className={segmented.Segment}
                onClick={() => setView(id)}
              >
                {t(`mindroomUi.messages.mindroomReplyDetails.${id}`)}
              </button>
            ))}
          </div>
        )
      }
    >
      <Text as="div" size="T200" className={css.TokenTotal}>
        <Text as="span" size="T200" priority="300">
          {label}
        </Text>
        <span className={css.HeaderValue}>
          {complete
            ? total
            : t('mindroomUi.messages.mindroomReplyDetails.atLeastCost', { cost: total })}
        </span>
      </Text>
      <Meter parts={tokens.parts} legend />
      <ul className={css.Legend}>
        {tokens.parts.map((part) => (
          <Text as="li" key={part.key} size="T200" className={css.LegendItem}>
            <span className={css.Swatch[part.key]} aria-hidden />
            <Text as="span" size="T200" priority="300">
              {part.label}
            </Text>{' '}
            {amount(part.tokens)}
          </Text>
        ))}
      </ul>
    </Section>
  );
}

function ContextWindow({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const usage = getAiRunContextLabel(info, t, language);
  if (!usage) return null;
  const segments = getAiRunContextBarSegments(info, t);
  return (
    <Section title={t('mindroomUi.messages.mindroomReplyDetails.contextWindow')} value={usage}>
      {/* The bar's track is the unused part of the window. */}
      {segments && <Meter parts={segments} />}
    </Section>
  );
}

function Activity({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const firstToken = formatAiRunTimeToFirstToken(info.timeToFirstToken);
  const speed = formatAiRunTokensPerSecond(info.outputTokensPerSecond, language);
  if (info.toolCount === undefined && !firstToken && !speed) return null;
  return (
    <Text as="div" size="T200" priority="300" className={css.Meta}>
      {info.toolCount !== undefined && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.toolCallCount', { count: info.toolCount })}
        </span>
      )}
      {firstToken && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.timeToFirstToken')}{' '}
          <span className={css.MetaValue}>{firstToken}</span>
        </span>
      )}
      {speed && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.speed')}{' '}
          <bdi dir="ltr" className={css.MetaValue}>
            {speed}
          </bdi>
        </span>
      )}
    </Text>
  );
}

const STATUS_LABEL_KEYS = {
  error: 'mindroomUi.messages.mindroomReplyDetails.failed',
  cancelled: 'mindroomUi.messages.mindroomReplyDetails.stopped',
} as const;

/**
 * What a MindRoom reply ran on, what it and the conversation cost, and what it used.
 * Keep any new rendered section in sync with `hasRenderableAiRunDetails` in `../agent-run/aiRunDisplay.ts`.
 */
export function ReplyDetails({ info, eventId }: { info: AiRunInfo; eventId?: string }) {
  const { t } = useTranslation();
  const showCost = info.costUsd !== undefined || info.subagentsCostUsd !== undefined;
  const {
    cost: threadCost,
    status: historyStatus,
    retry: retryHistory,
  } = useThreadConversationCost(showCost || !!getAiRunTokenParts(info, t));
  const loading = historyStatus === 'loading';
  const retry = historyStatus === 'failed' && retryHistory && (
    <button type="button" className={segmented.Segment} onClick={retryHistory}>
      {t('mindroomUi.messages.mindroomReplyDetails.retryHistory')}
    </button>
  );
  const modelLabel = getAiRunCompactModelLabel(info);
  const modelSource = [info.modelProvider, info.modelId].filter(Boolean).join(' · ');
  const status = info.status?.toLowerCase();

  return (
    <div className={css.Body}>
      {(modelLabel || isFlaggedAiRunStatus(status)) && (
        <div className={css.Lead}>
          {modelLabel && (
            <span className={css.Tile}>
              <ProviderModelIcon provider={info.modelProvider} id={info.modelId} size={20} />
            </span>
          )}
          <div className={css.ModelName}>
            {modelLabel && (
              <Text size="T400" truncate>
                <b>{modelLabel}</b>
              </Text>
            )}
            {modelSource && (
              <Text size="T200" priority="300" className={css.ModelSource}>
                {modelSource}
              </Text>
            )}
          </div>
          {isFlaggedAiRunStatus(status) && (
            <span className={css.Status[status]}>{t(STATUS_LABEL_KEYS[status])}</span>
          )}
        </div>
      )}
      {showCost ? (
        <CostCard
          info={info}
          eventId={eventId}
          threadCost={threadCost}
          loading={loading}
          retry={retry}
        />
      ) : loading ? (
        <span role="status">{t('mindroomUi.messages.mindroomReplyDetails.calculating')}</span>
      ) : (
        retry
      )}
      <Tokens info={info} eventId={eventId} threadCost={loading ? undefined : threadCost} />
      <ContextWindow info={info} />
      <Activity info={info} />
      <ReplyTechnicalDetails info={info} />
    </div>
  );
}
