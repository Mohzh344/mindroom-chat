import { useEffect, useReducer, useState, type ComponentPropsWithRef } from 'react';
import { Box, Text, Tooltip } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { RelationsEvent, type Relations } from 'matrix-js-sdk/lib/models/relations';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { reactionShortcode } from '../../matrix/protocol/reactionAnnotations';
import { Reaction, ReactionTooltipMsg } from './Reaction';
import { ReactionsDialog } from './ReactionViewer';
import { byFirstUse } from './reactionOrder';
import {
  getRenderableAnnotationsByKey,
  isAgentStopButton,
} from '../../matrix/protocol/stopReaction';
import { useHiddenQuestionReactions } from '../question/useHiddenQuestionReactions';
import * as css from '../styles.css';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';

type ReactionsProps = {
  room: Room;
  mEventId: string;
  /** The message the reactions annotate; its stream state decides the stop chip. */
  targetEvent?: MatrixEvent;
  canSendReaction?: boolean;
  relations: Relations;
  onReactionToggle: (
    targetEventId: string,
    key: string,
    shortcode: string | undefined,
    relations: Relations,
    /** Stop sends a fresh stop, taking back one an earlier run left. */
    resend?: boolean
  ) => void | Promise<boolean>;
};

/** Follows reactions added, removed, or redacted on a message. */
const useRelationsUpdates = (relations: Relations): void => {
  const [, forceUpdate] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    relations.on(RelationsEvent.Add, forceUpdate);
    relations.on(RelationsEvent.Remove, forceUpdate);
    relations.on(RelationsEvent.Redaction, forceUpdate);
    return () => {
      relations.removeListener(RelationsEvent.Add, forceUpdate);
      relations.removeListener(RelationsEvent.Remove, forceUpdate);
      relations.removeListener(RelationsEvent.Redaction, forceUpdate);
    };
  }, [relations]);
};

type ReactionChipProps = ComponentPropsWithRef<typeof Reaction<'button'>> & {
  onInspect?: () => void;
  viewing: boolean;
};

function ReactionChip({ onInspect, onClick, viewing, ...props }: ReactionChipProps) {
  const longPress = useLongPress(
    () => onInspect?.(),
    () => true
  );
  if (!onInspect) return <Reaction {...props} onClick={onClick} />;

  return (
    <Reaction
      {...props}
      // Read-only chips can't toggle, but their reactors are still inspectable.
      disabled={false}
      aria-disabled={!onClick || undefined}
      {...longPress}
      data-reaction-chip=""
      onTouchEnd={(evt) => {
        // Android can dispatch contextmenu before the timer fires.
        if (viewing && evt.cancelable) evt.preventDefault();
        longPress.onTouchEnd(evt);
      }}
      onKeyDown={(evt) => {
        if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) {
          evt.preventDefault();
          evt.stopPropagation();
          onInspect();
        }
      }}
      onContextMenu={(evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        onInspect();
      }}
      onClick={
        onClick &&
        ((evt) => {
          // A trailing touch click can't toggle the chip behind the viewer. Once dismissed,
          // the first activation must work even if it has no pointer or keyboard event.
          if (viewing) {
            evt.preventDefault();
            evt.stopPropagation();
          } else onClick(evt);
        })
      }
    />
  );
}

/**
 * The reaction chips under a message. The MindRoom agent's own 🛑 on a reply
 * that still streams is the stop button; once the reply finished, a leftover
 * stop chip is hidden.
 */
export function Reactions({
  room,
  mEventId,
  targetEvent,
  canSendReaction,
  relations,
  onReactionToggle,
}: ReactionsProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  useRelationsUpdates(relations);
  // The agent's 🛑 the viewer pressed: the run it marks is stopping from the press on, through
  // taking back an earlier run's stop and sending this one; a refused request makes it pressable.
  const [pressedStop, setPressedStop] = useState<string>();
  const [viewingKey, setViewingKey] = useState<string>();

  const myUserId = client.getUserId();
  // A MindRoom agent's question card shows its options and the answer; their chips would repeat them.
  const optionKeys = useHiddenQuestionReactions(targetEvent, room.roomId, myUserId ?? undefined);
  const annotations = byFirstUse(
    getRenderableAnnotationsByKey(relations, targetEvent).filter(([key]) => !optionKeys.has(key))
  );
  // Local echoes carry a transaction ID until the server confirms them; they cannot be reacted to.
  const canToggle = !!canSendReaction && isConfirmedMatrixEventId(mEventId);

  if (annotations.length === 0 && viewingKey === undefined) return null;

  // The agent's 🛑 on its streaming reply is the reply's Stop. Pressed, it reads Stopping… while
  // that 🛑 stays; a new run brings a new 🛑.
  const stopEntry = annotations.find(([key, set]) => isAgentStopButton(key, [...set], targetEvent));
  const stopMarker = [...(stopEntry?.[1] ?? [])]
    .find((e) => e.getSender() === targetEvent?.getSender())
    ?.getId();
  const stopping = !!stopMarker && stopMarker === pressedStop;
  const stopLabel = (text: string, shown: boolean) => (
    <span className={shown ? css.StopLabel : css.StopLabelHidden} aria-hidden={!shown}>
      {text}
    </span>
  );

  const chips = (
    <Box className={css.ReactionsContainer} gap="200" wrap="Wrap">
      {/* Mounted with the Stop, so its Stopping… is announced once; the Stop keeps its name. */}
      {stopEntry && (
        <span role="status" className={css.StopStatus}>
          {stopping ? t('mindroomUi.messages.stopReply.stopping') : ''}
        </span>
      )}
      {annotations.map((annotation) => {
        const [key, eventSet] = annotation;
        const events = Array.from(eventSet);
        const stopButton = annotation === stopEntry;
        const pending = stopButton && stopping;
        const mine = events.some((event) => event.getSender() === myUserId);
        const shortcode = reactionShortcode(events);
        return (
          <TooltipProvider
            key={key}
            delay={500}
            offset={4}
            position="Top"
            tooltip={
              <Tooltip>
                <Text className={css.ReactionsTooltipText} size="T300">
                  <ReactionTooltipMsg room={room} reaction={key} events={events} />
                </Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <ReactionChip
                ref={triggerRef}
                // Stop is a command, not a toggle.
                aria-pressed={stopButton ? undefined : mine}
                aria-label={stopButton ? t('mindroomUi.messages.stopReply.label') : undefined}
                onInspect={stopButton ? undefined : () => setViewingKey(key)}
                viewing={viewingKey === key}
                mx={client}
                useAuthentication={authenticatedMedia}
                reaction={key}
                count={events.length}
                // Both labels in one cell: the chip keeps the wider one's size.
                label={
                  stopButton && (
                    <span className={css.StopLabels}>
                      {stopLabel(t('mindroomUi.messages.stopReply.label'), !pending)}
                      {stopLabel(t('mindroomUi.messages.stopReply.stopping'), pending)}
                    </span>
                  )
                }
                // Stopping keeps the chip, and the keyboard on it, until the reply ends.
                {...(pending && { 'aria-disabled': true, disabled: false })}
                onClick={
                  canToggle && !pending
                    ? () => {
                        if (stopButton) setPressedStop(stopMarker);
                        void Promise.resolve(
                          onReactionToggle(mEventId, key, shortcode, relations, stopButton)
                        ).then(
                          (sent) =>
                            sent === false &&
                            // A failure reopens only its own marker's Stop, not a newer run's.
                            setPressedStop((pressed) =>
                              pressed === stopMarker ? undefined : pressed
                            )
                        );
                      }
                    : undefined
                }
              />
            )}
          </TooltipProvider>
        );
      })}
    </Box>
  );

  return (
    <>
      {chips}
      {viewingKey !== undefined && (
        <ReactionsDialog
          room={room}
          relations={relations}
          open
          initialKey={viewingKey}
          onDismiss={() => setViewingKey(undefined)}
        />
      )}
    </>
  );
}
