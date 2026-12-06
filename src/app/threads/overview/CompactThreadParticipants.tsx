import classNames from 'classnames';
import { Avatar, Box, Icon, Icons } from 'folds';
import { UserAvatar } from '../../avatars/UserAvatar';
import { threadPersonSearchNames } from '../../event-store/threads/threadFreeText';
import type { ThreadParticipantViewModel } from '../../event-store/threads/types';
import * as threadIndicatorCss from '../../messages/ThreadIndicator.css';
import { ProviderModelIcon } from '../../ui/ProviderModelIcon';
import * as css from './CompactRoomView.css';
import { SearchAccent } from './CompactThreadCard.css';

export function CompactThreadParticipants({
  participants,
  matches,
  otherMatchingParticipants,
}: {
  participants: ThreadParticipantViewModel[];
  matches: (text: string) => boolean;
  otherMatchingParticipants?: string[];
}) {
  if (!participants.length) return null;
  const models = participants.map(({ model }) =>
    model?.provider || model?.id ? model : undefined
  );
  return (
    <Box
      className={classNames(css.Participants, otherMatchingParticipants?.length && SearchAccent)}
      title={otherMatchingParticipants?.join(', ')}
      alignItems="Center"
    >
      {participants.map((participant, index) => {
        const model = models[index];
        return (
          <span
            key={participant.userId}
            className={css.ParticipantAvatarFrame}
            style={{
              zIndex: participants.length - index,
              marginInlineStart:
                index === 0 ? undefined : models[index - 1] ? '-0.125rem' : '-0.375rem',
              marginInlineEnd: model && index === participants.length - 1 ? '0.125rem' : undefined,
            }}
          >
            <Avatar
              className={classNames(
                css.ParticipantAvatar,
                threadIndicatorCss.ThreadParticipant,
                threadPersonSearchNames(participant.userId, participant.displayName).some(
                  matches
                ) && SearchAccent
              )}
              size="200"
              radii="400"
              title={participant.displayName}
            >
              <UserAvatar
                userId={participant.userId}
                src={participant.avatarUrl}
                alt={participant.displayName}
                renderFallback={() => <Icon size="100" src={Icons.User} filled />}
              />
            </Avatar>
            {model && (
              <span
                className={css.ParticipantModelBadge}
                aria-hidden="true"
                data-compact-card-model-badge="true"
                data-model-provider={model.provider}
              >
                <ProviderModelIcon provider={model.provider} id={model.id} size={9} />
              </span>
            )}
          </span>
        );
      })}
    </Box>
  );
}
