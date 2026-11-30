import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Relations, Room } from 'matrix-js-sdk';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import { MenuEntry } from '../../ui/MenuEntry';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRelevantImagePacks } from '../../emoji/useImagePacks';
import { AuthenticatedImage } from '../../avatars/AuthenticatedImage';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { ImageUsage } from '../../emoji/custom/types';
import { type RecentEmoji, useRecentEmoji } from '../../emoji/useRecentEmoji';
import { ReactionsDialog } from './ReactionViewer';
import * as css from '../styles.css';

const QUICK_REACTION_COUNT = 4;

/** Called with the reaction key (Unicode emoji or mxc URL) and a custom emoji's shortcode. */
export type ReactionHandler = (key: string, shortcode?: string) => void;

type QuickReactionProps = {
  label: string;
  onSelect: () => void;
  children: ReactNode;
};

function QuickReaction({ label, onSelect, children }: QuickReactionProps) {
  return (
    <IconButton
      // One of the message menu's rows.
      role="menuitem"
      className={css.MessageQuickReaction}
      size="300"
      radii="300"
      variant="SurfaceVariant"
      aria-label={label}
      title={label}
      onClick={onSelect}
    >
      {children}
    </IconButton>
  );
}

const isCustomEmoji = (emoji: RecentEmoji): emoji is Extract<RecentEmoji, { url: string }> =>
  typeof (emoji as { url?: unknown }).url === 'string';

const unicodeEmojiName = (emoji: RecentEmoji): string => {
  const { label, shortcode, unicode } = emoji as {
    label?: string;
    shortcode?: string;
    unicode?: string;
  };
  return label ?? shortcode ?? unicode ?? '';
};

/** The user's most used emoji, Unicode and custom, as one-tap reactions. */
export function MessageQuickReactions({
  imagePackRooms,
  onReaction,
  onAddReaction,
}: {
  imagePackRooms: Room[];
  /** Called with the chosen emoji; custom emoji come from the packs of `imagePackRooms`. */
  onReaction: ReactionHandler;
  /** Opens the full emoji picker at the strip's end, or as a fallback row when recent is empty. */
  onAddReaction?: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  // Custom emoji load through authenticated media when the server supports it.
  const authenticatedMedia = useMediaAuthentication();
  const packs = useRelevantImagePacks(ImageUsage.Emoticon, imagePackRooms);
  const recent = useRecentEmoji(client, QUICK_REACTION_COUNT, packs);

  if (recent.length === 0) {
    if (!onAddReaction) return null;
    return (
      <MenuEntry
        label={t('mindroomUi.messages.mindroomMessage.addReaction')}
        icon={Icons.SmilePlus}
        onSelect={onAddReaction}
      />
    );
  }

  return (
    <Box alignItems="Center" justifyContent="Center" gap="100">
      {recent.map((emoji) => {
        if (isCustomEmoji(emoji)) {
          const src = mxcUrlToHttp(client, emoji.url, authenticatedMedia) ?? emoji.url;
          return (
            <QuickReaction
              key={emoji.url}
              label={emoji.shortcode}
              onSelect={() => onReaction(emoji.url, emoji.shortcode)}
            >
              <AuthenticatedImage
                client={client}
                src={src}
                alt={emoji.shortcode}
                style={{ width: '1.25rem', height: '1.25rem', objectFit: 'contain' }}
              />
            </QuickReaction>
          );
        }
        return (
          <QuickReaction
            key={emoji.unicode}
            label={unicodeEmojiName(emoji)}
            onSelect={() => onReaction(emoji.unicode)}
          >
            <Text as="span" size="T400">
              {emoji.unicode}
            </Text>
          </QuickReaction>
        );
      })}
      {onAddReaction && (
        <QuickReaction
          label={t('mindroomUi.messages.mindroomMessage.addReaction')}
          onSelect={onAddReaction}
        >
          <Icon size="100" src={Icons.SmilePlus} />
        </QuickReaction>
      )}
    </Box>
  );
}

/** "View reactions": every reaction on the message and who sent it. */
export function MessageAllReactionItem({
  room,
  relations,
  onClose,
}: {
  room: Room;
  relations: Relations;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState(false);

  // Leaving the viewer also closes the message menu it was opened from.
  const stopViewing = () => {
    setViewing(false);
    onClose?.();
  };

  return (
    <>
      <ReactionsDialog room={room} relations={relations} open={viewing} onDismiss={stopViewing} />
      <MenuEntry
        label={t('mindroomUi.messages.messageReactionActions.viewReactions')}
        icon={Icons.Smile}
        aria-haspopup="dialog"
        aria-expanded={viewing}
        onSelect={() => setViewing(true)}
      />
    </>
  );
}
