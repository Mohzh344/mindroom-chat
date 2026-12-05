import classNames from 'classnames';
import {
  matchesAnyThreadFreeTextTerm,
  threadFreeTextTerms,
  threadPersonSearchNames,
} from '../../event-store/threads/threadFreeText';
import { highlightMatchText } from './highlightMatchText';
import * as findCss from './CompactThreadCard.css';
import { memo, type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { IconCalendarEvent, IconClock } from '@tabler/icons-react';
import * as threadIndicatorCss from '../../messages/ThreadIndicator.css';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import { useSnoozedUntilText } from '../tags/useSnoozedUntilText';
import { isRestingLater } from '../../event-store/threads/threadWorkflow';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import * as css from './CompactRoomView.css';
import { FailedSendIndicator, PendingSendIndicator } from '../../ui/PendingSendIndicator';
import { iconSizeStyle } from '../../ui/iconSize';
import { ThreadStreamingDot } from '../ThreadStreamingDot';
import { ThreadTagPill } from '../tags/ThreadTagPill';
import { ownDirectionBlock } from '../../ui/directional';
import { popBadge, restartCssAnimation } from '../../ui/cssMotion';
import { motionAllowed } from '../../ui/listMotion';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { OverflowChip } from '../ThreadContextBanner.css';
import { ThreadForkedBadge } from '../fork/ThreadForkedBadge';
import { useForkParentRoom, useThreadTitle } from '../fork/ThreadForkDivider';
import type { ThreadForkRef } from '../../event-store/threads/threadFork';
import type { Room } from 'matrix-js-sdk';
import { TriggersIcon } from '../../triggers/TriggersIcon';

export type CompactThreadCardProps = {
  viewModel: CompactThreadCardViewModel;
  freeText?: string;
  otherMatchingParticipants?: string[];
  onClick: (threadRootId: string, summaryText?: string) => void;
  /**
   * Shown in the card under the thread's summary, with controls of its own, such as a call's row:
   * the card then holds the button that opens the thread, beside it.
   */
  attachment?: ReactNode;
  /**
   * Shown in the metadata row before the thread's tags, inside the button: marks with no control of
   * their own, such as client plugins' thread card badges. Keep the node the same across renders,
   * or the memoized card renders again for it.
   */
  badges?: ReactNode;
  /** The card's room, which names the thread a fork was made from. */
  room?: Room;
  /** Included in the button's accessible name when cards from several rooms share one list. */
  roomName?: string;
};

/** How long ago a thread's last activity may be for its card to show it as just happened. */
const JUST_NOW_MS = 60_000;

type Shown = Pick<CompactThreadCardViewModel, 'lastActivityTs' | 'isStreaming' | 'messageCount'>;

/**
 * Shows that a thread changed while its card was up: a reply that just came, or an agent's run
 * that ended, tints the card once, brings in the new preview and pops a reply count that grew.
 * Activity that only loads (older than a minute) plays nothing, and neither does each part of an
 * answer still being written: the card would glow for as long as the agent writes.
 */
const useShowChange = (cardRef: RefObject<HTMLElement | null>, now: Shown): void => {
  const { lastActivityTs, isStreaming, messageCount } = now;
  const shownRef = useRef<Shown>(now);
  const active = useRef(new Set<() => void>());
  useEffect(() => () => active.current.forEach((cancel) => cancel()), []);
  useEffect(() => {
    const before = shownRef.current;
    shownRef.current = { lastActivityTs, isStreaming, messageCount };
    const card = cardRef.current;
    const justReplied =
      !isStreaming &&
      lastActivityTs !== undefined &&
      lastActivityTs > (before.lastActivityTs ?? 0) &&
      Date.now() - lastActivityTs < JUST_NOW_MS;
    const runEnded = before.isStreaming && !isStreaming;
    if (!card || !(justReplied || runEnded) || !motionAllowed()) return;
    const show = (
      element: HTMLElement | null,
      start: (element: HTMLElement, onCleanup: () => void) => () => void
    ) => {
      if (!element) return;
      const cancel = start(element, () => active.current.delete(cancel));
      active.current.add(cancel);
    };
    show(card, (element, onCleanup) =>
      restartCssAnimation(element, 'data-compact-card-changed', 1650, {
        animationName: css.cardTint,
        pseudoElement: '::after',
        onCleanup,
      })
    );
    show(card.querySelector('[data-compact-card-preview]'), (element, onCleanup) =>
      restartCssAnimation(element, 'data-compact-card-preview-in', 320, {
        animationName: css.previewIn,
        onCleanup,
      })
    );
    if (messageCount > before.messageCount) {
      show(card.querySelector('[data-compact-card-reply-count]'), popBadge);
    }
  }, [cardRef, lastActivityTs, isStreaming, messageCount]);
};

// As many whole tags as the thread banner shows, then a count of the rest.
const DESKTOP_MAX_TAGS = 3;
const MOBILE_MAX_TAGS = 2;

function CompactThreadCardBase({
  viewModel,
  onClick,
  attachment,
  badges,
  roomName,
  forkedFromLabel,
  freeText,
  otherMatchingParticipants,
}: Omit<CompactThreadCardProps, 'room'> & {
  /** "Forked from <the parent's title>", for a fork. */
  forkedFromLabel?: string;
}) {
  const { t } = useTranslation();
  const terms = threadFreeTextTerms(freeText);
  const matches = (value: string) => matchesAnyThreadFreeTextTerm(value, terms);
  const maxTags = useScreenSizeContext() === ScreenSize.Mobile ? MOBILE_MAX_TAGS : DESKTOP_MAX_TAGS;
  const {
    id,
    titleText,
    displayTitleText,
    previewText,
    messageCount,
    messageCountLabel,
    messageCountText,
    attentionState,
    attentionStatusText,
    participants,
    tags,
    isResolved,
    isIgnored,
    resolvedByDisplayName,
    isUnread,
    isStreaming,
    hasPendingSend,
    hasFailedSend,
    snoozedUntilTs,
    scheduledDisplayText,
    scheduledTaskLabel,
    triggerDisplayText,
    triggerLabel,
    hasBackgroundWork,
    hasBackgroundApproval,
    hasWaitingSignal,
    lastActivityTs,
    lastActivityTitle,
    primarySummaryText,
  } = viewModel;
  // The card is a button, or a box around one: the same node either way for what plays on it.
  const cardRef = useRef<HTMLButtonElement & HTMLDivElement>(null);
  useShowChange(cardRef, { lastActivityTs, isStreaming, messageCount });
  const relativeTime = useRelativeTime(lastActivityTs, 'compact');
  const snoozedText = useSnoozedUntilText(isResolved ? undefined : snoozedUntilTs);
  const hasScheduled = Boolean(scheduledDisplayText && scheduledTaskLabel);
  const hasTrigger = Boolean(triggerDisplayText && triggerLabel);
  const restingLater = isRestingLater(
    {
      isResolved,
      isUnread,
      isStreaming,
      snoozedUntilTs,
      hasBackgroundJob: hasBackgroundWork,
      hasBackgroundApproval,
      hasWaitingSignal,
      scheduledTaskCount: Number(hasScheduled),
      activeTriggerCount: Number(hasTrigger),
    },
    Date.now()
  );
  // A thread nobody has replied to shows no count, as the Threads view shows no chip under it.
  const hasReplies = messageCount > 0;
  const resolvedByLabel =
    isResolved && resolvedByDisplayName
      ? t('thread.resolvedBy', { name: resolvedByDisplayName })
      : undefined;
  const ariaLabel = [
    t('thread.aria.openThread', { title: titleText }),
    roomName,
    forkedFromLabel,
    attentionStatusText,
    previewText,
    hasReplies ? messageCountLabel : undefined,
    isResolved
      ? (resolvedByLabel ?? t('thread.aria.resolvedThread'))
      : t('thread.aria.unresolvedThread'),
    isUnread ? t('thread.aria.unreadMessages') : undefined,
    isStreaming ? t('thread.aria.agentStreaming') : undefined,
    hasFailedSend ? t('thread.aria.messageFailed') : undefined,
    hasPendingSend ? t('thread.aria.messageSending') : undefined,
    snoozedText,
    scheduledTaskLabel,
    triggerLabel,
    lastActivityTitle || relativeTime
      ? t('thread.aria.lastActivity', { time: lastActivityTitle || relativeTime })
      : undefined,
    isIgnored ? t('threadActions.ignored') : undefined,
  ]
    .filter(Boolean)
    .join('. ');

  // Unread threads carry an accent edge and an accented time rather than a
  // dot, so no card reserves a leading gutter that most of them never use.
  const cardClassName = [
    css.Card,
    isResolved && css.CardResolved,
    snoozedText && css.CardSnoozed,
    restingLater && css.CardLater,
    isUnread && css.CardUnread,
    isIgnored && css.CardIgnored,
  ]
    .filter(Boolean)
    .join(' ');

  const card = (
    <button
      ref={attachment ? undefined : cardRef}
      className={attachment ? css.CardButton : cardClassName}
      type="button"
      onClick={() => onClick(id.threadRootId, primarySummaryText)}
      data-thread-root-id={id.threadRootId}
      data-thread-later-resting={restingLater ? 'true' : undefined}
      data-attention-state={attentionState}
      data-thread-ignored={isIgnored ? 'true' : undefined}
      data-thread-unread={isUnread ? 'true' : undefined}
      aria-label={ariaLabel}
    >
      <Box className={css.TitleRow}>
        <Text className={css.TitleText} size="B300" title={titleText} {...ownDirectionBlock}>
          {isResolved ? (
            <span className={css.ResolvedBadge} data-compact-card-resolved-badge="true">
              <Icon size="50" src={Icons.Check} aria-hidden="true" />
            </span>
          ) : snoozedText ? (
            <span className={css.SnoozedBadge}>
              <IconClock style={iconSizeStyle(12)} stroke={2.2} aria-hidden="true" />
            </span>
          ) : (
            (hasScheduled || hasTrigger) && (
              <span
                className={css.LaterBadge}
                data-compact-card-later-badge={hasScheduled ? 'scheduled' : 'trigger'}
              >
                {hasScheduled ? (
                  <IconCalendarEvent style={iconSizeStyle(12)} stroke={2.2} aria-hidden="true" />
                ) : (
                  <Icon size="50" src={TriggersIcon} aria-hidden="true" />
                )}
              </span>
            )
          )}
          {highlightMatchText(displayTitleText, terms)}
        </Text>
        {relativeTime && (
          <Text
            as="span"
            className={isUnread ? `${css.TimeText} ${css.TimeTextUnread}` : css.TimeText}
            size="T200"
            priority="400"
            title={lastActivityTitle}
          >
            {relativeTime}
          </Text>
        )}
      </Box>

      <Box className={css.MessagePreview} alignItems="Center">
        <Text
          className={css.MessageText}
          size="T200"
          priority="300"
          truncate
          data-compact-card-preview="true"
          {...ownDirectionBlock}
        >
          {highlightMatchText(previewText, terms)}
        </Text>
        {hasFailedSend ? <FailedSendIndicator /> : hasPendingSend && <PendingSendIndicator />}
      </Box>

      <Box className={css.MetadataRow} data-compact-card-metadata="true">
        {participants.length > 0 && (
          <Box
            className={classNames(
              css.Participants,
              otherMatchingParticipants?.length && findCss.SearchAccent
            )}
            title={otherMatchingParticipants?.join(', ')}
            alignItems="Center"
          >
            {participants.map((participant, index) => (
              <Avatar
                key={participant.userId}
                className={classNames(
                  css.ParticipantAvatar,
                  threadIndicatorCss.ThreadParticipant,
                  threadPersonSearchNames(participant.userId, participant.displayName).some(
                    matches
                  ) && findCss.SearchAccent
                )}
                size="200"
                radii="400"
                title={participant.displayName}
                style={
                  index === 0
                    ? { zIndex: participants.length - index }
                    : {
                        marginInlineStart: '-0.375rem',
                        zIndex: participants.length - index,
                      }
                }
              >
                <UserAvatar
                  userId={participant.userId}
                  src={participant.avatarUrl}
                  alt={participant.displayName}
                  renderFallback={() => <Icon size="100" src={Icons.User} filled />}
                />
              </Avatar>
            ))}
          </Box>
        )}
        {/* The marks that can run out of room on a phone: each shows whole or, wrapped onto the
        row's hidden second line, not at all, so none is squeezed to a blob and none pushes the
        count under the menu button. A plugin's badges come before the tags, so on a phone the
        pull request a thread works on keeps its place. */}
        <span className={css.Chips}>
          {isIgnored && (
            <Text
              as="span"
              size="T200"
              className={css.IgnoredBadge}
              data-compact-card-ignored-badge="true"
            >
              <Icon size="50" src={Icons.EyeBlind} aria-hidden="true" />
              {t('threadActions.ignored')}
            </Text>
          )}
          {resolvedByLabel && (
            <Text
              as="span"
              className={css.ResolutionByline}
              data-compact-card-resolution-byline="true"
              size="T200"
            >
              <span className={css.ResolutionBylineLabel}>{resolvedByLabel}</span>
            </Text>
          )}
          {forkedFromLabel && <ThreadForkedBadge label={forkedFromLabel} />}
          {badges}
          {tags.slice(0, maxTags).map((tagName) => (
            <ThreadTagPill
              key={tagName}
              name={tagName}
              label={highlightMatchText(tagName, terms)}
            />
          ))}
          {tags.length > maxTags && (
            <span
              className={classNames(
                OverflowChip,
                tags.slice(maxTags).some(matches) && findCss.SearchAccent
              )}
              title={tags.slice(maxTags).join(', ')}
            >
              +{tags.length - maxTags}
            </span>
          )}
        </span>
        <span className={css.Stats}>
          {isStreaming && (
            <Text as="span" className={css.StreamingStatus} size="T200" priority="300">
              <ThreadStreamingDot aria-hidden="true" />
              <span className={css.StreamingLabel}>
                {t('mindroomUi.threads.compactThreadCard.streaming')}
              </span>
            </Text>
          )}
          {snoozedText && (
            <Text
              as="span"
              className={`${css.ScheduledIndicator} ${css.SnoozedIndicator}`}
              size="T200"
              title={snoozedText}
              truncate
              data-thread-snoozed="true"
            >
              {snoozedText}
            </Text>
          )}
          {hasScheduled && (
            <Box
              as="span"
              className={`${css.ScheduledIndicator} ${css.LaterIndicator}`}
              alignItems="Center"
              gap="100"
              role="img"
              aria-label={scheduledTaskLabel}
              title={scheduledTaskLabel}
            >
              <IconCalendarEvent
                style={iconSizeStyle(12)}
                stroke={1.8}
                className={threadIndicatorCss.ThreadScheduledIcon}
                aria-hidden="true"
              />
              <Text as="span" size="T200" truncate>
                {scheduledDisplayText}
              </Text>
            </Box>
          )}
          {hasTrigger && (
            <Box
              as="span"
              className={`${css.ScheduledIndicator} ${css.LaterIndicator}`}
              alignItems="Center"
              gap="100"
              role="img"
              aria-label={triggerLabel}
              title={triggerLabel}
              data-thread-triggers="true"
            >
              <Icon size="50" src={TriggersIcon} aria-hidden="true" />
              <Text as="span" size="T200" truncate>
                {triggerDisplayText}
              </Text>
            </Box>
          )}
          {hasReplies && (
            <Text
              as="span"
              className={css.ReplyCount}
              size="T200"
              priority="400"
              title={messageCountLabel}
              data-compact-card-reply-count="true"
            >
              <Icon size="50" src={Icons.Thread} aria-hidden="true" />
              {messageCountText}
            </Text>
          )}
        </span>
      </Box>
    </button>
  );
  if (!attachment) return card;
  return (
    <div ref={cardRef} className={cardClassName}>
      {card}
      {attachment}
    </div>
  );
}

function JoinedForkCompactThreadCard({
  parentRoom,
  parent,
  roomName,
  ...props
}: Omit<CompactThreadCardProps, 'room'> & {
  parentRoom: Room;
  parent: ThreadForkRef;
  roomName?: string;
}) {
  const { t } = useTranslation();
  const title = useThreadTitle(parentRoom, parent.threadId, undefined, undefined);
  const label = roomName
    ? t('threadFork.forkedFromInRoom', { title, room: roomName })
    : t('threadFork.forkedFrom', { title });
  return <CompactThreadCardBase {...props} forkedFromLabel={label} />;
}

/** A fork's card, whose badge and label name the thread (and room, if cross-room) it was forked from. */
function ForkCompactThreadCard({
  room,
  parent,
  ...props
}: Omit<CompactThreadCardProps, 'room'> & { room: Room; parent: ThreadForkRef }) {
  const { t } = useTranslation();
  const isCrossRoom = Boolean(parent.roomId && parent.roomId !== room.roomId);
  const parentRoom = useForkParentRoom(room, parent.roomId);
  if (!parentRoom) {
    return (
      <CompactThreadCardBase {...props} forkedFromLabel={t('threadFork.forkedFromAnotherRoom')} />
    );
  }
  return (
    <JoinedForkCompactThreadCard
      {...props}
      parentRoom={parentRoom}
      parent={parent}
      roomName={isCrossRoom ? parentRoom.name || parentRoom.roomId : undefined}
    />
  );
}

function CompactThreadCardOfThread({ room, ...props }: CompactThreadCardProps) {
  const parent = props.viewModel.forkedFrom;
  return room && parent ? (
    <ForkCompactThreadCard {...props} room={room} parent={parent} />
  ) : (
    <CompactThreadCardBase {...props} />
  );
}

// Memoized: the compact overview re-renders on every thread-index refresh
// (each streaming edit anywhere in the room); with content-stable view models
// only the cards whose content changed re-render.
export const CompactThreadCard = memo(CompactThreadCardOfThread);
