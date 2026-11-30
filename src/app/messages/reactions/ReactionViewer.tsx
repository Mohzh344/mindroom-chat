import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar, Box, Icon, Icons, Text, config } from 'folds';
import type { Room } from 'matrix-js-sdk';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../matrix/matrix';
import { getMemberAvatarMxc, getMemberDisplayName } from '../../matrix/room';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useRelations } from '../../matrix/hooks/useRelations';
import {
  getActiveAnnotationsByKey,
  reactionShortcode,
} from '../../matrix/protocol/reactionAnnotations';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { AuthenticatedImage } from '../../avatars/AuthenticatedImage';
import { UserAvatar } from '../../avatars/UserAvatar';
import { BottomSheet } from '../../ui/BottomSheet';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { DialogOpenerContext, ModalLayer } from '../../ui/ModalLayer';
import { Header, Modal } from '../../ui/glass/GlassPrimitives';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { byFirstUse } from './reactionOrder';
import { ReactionText } from './Reaction.css';
import * as css from './ReactionViewer.css';

type ReactionViewerProps = {
  room: Room;
  relations: Relations;
  initialKey?: string;
};

const getReactionGroups = (relations: Relations) =>
  byFirstUse(getActiveAnnotationsByKey(relations));

function SenderRow({ room, userId }: { room: Room; userId: string }) {
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  const avatarMxc = getMemberAvatarMxc(room, userId);
  const avatarSrc = avatarMxc
    ? (mxcUrlToHttp(client, avatarMxc, authenticatedMedia, 64, 64, 'crop') ?? undefined)
    : undefined;
  const name = getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId;

  return (
    <Box gap="200" alignItems="Center">
      <Avatar radii="400" size="200">
        <UserAvatar
          alt={name}
          userId={userId}
          src={avatarSrc}
          renderFallback={() => <Icon filled size="50" src={Icons.User} />}
        />
      </Avatar>
      <Box direction="Column" grow="Yes" style={{ minWidth: 0 }}>
        <Text size="T300" truncate {...ownDirectionLine}>
          {name}
        </Text>
        {name !== userId && (
          <Text size="T200" priority="300" truncate {...ownDirectionLine}>
            {userId}
          </Text>
        )}
      </Box>
    </Box>
  );
}

/** Who reacted to a message, one reaction at a time. */
function ReactionViewer({ room, relations, initialKey }: ReactionViewerProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  const groups = useRelations(relations, getReactionGroups);
  const [selectedKey, setSelectedKey] = useState(initialKey);
  const panelId = useId();
  const activeTab = useRef<HTMLButtonElement>(null);
  const selectedIndex = Math.max(
    0,
    groups.findIndex(([key]) => key === selectedKey)
  );
  const selected = groups[selectedIndex];
  const activeKey = selected?.[0];
  const senders = new Set<string>();
  selected?.[1].forEach((event) => {
    const sender = event.getSender();
    if (sender) senders.add(sender);
  });

  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeKey, selectedIndex]);

  const moveTab = (evt: KeyboardEvent<HTMLButtonElement>) => {
    const tablist = evt.currentTarget.parentElement;
    if (!tablist) return;
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = tabs.indexOf(evt.currentTarget);
    const rtl = getComputedStyle(tablist).direction === 'rtl';
    let next: number;
    if (evt.key === 'Home') next = 0;
    else if (evt.key === 'End') next = tabs.length - 1;
    else if (evt.key === 'ArrowLeft' || evt.key === 'ArrowRight') {
      const step = (evt.key === 'ArrowRight') !== rtl ? 1 : -1;
      next = (index + step + tabs.length) % tabs.length;
    } else return;
    evt.preventDefault();
    tabs[next]?.focus();
    tabs[next]?.click();
  };

  if (!selected) return null;

  return (
    <Box direction="Column" style={{ minHeight: 0 }}>
      <div
        className={css.Tabs}
        role="tablist"
        aria-label={t('featureUi.room.reactionViewer.title')}
      >
        {groups.map(([key, events], index) => {
          const active = index === selectedIndex;
          const custom = key.startsWith('mxc://');
          const src = custom ? mxcUrlToHttp(client, key, authenticatedMedia) : undefined;
          const label = revealDirectionControls(
            (custom ? reactionShortcode(events) : undefined) ?? key
          );
          const fallback = (
            <Text as="span" size="Inherit" className={ReactionText}>
              {label}
            </Text>
          );
          return (
            <button
              key={key}
              ref={active ? activeTab : undefined}
              id={`${panelId}-${index}`}
              className={css.Pill}
              role="tab"
              type="button"
              aria-controls={panelId}
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setSelectedKey(key)}
              onKeyDown={moveTab}
            >
              {src ? (
                <AuthenticatedImage
                  client={client}
                  src={src}
                  alt={label}
                  fallback={fallback}
                  showFallbackWhileLoading
                  style={{ width: '1.25em', height: '1.25em', objectFit: 'contain' }}
                />
              ) : (
                fallback
              )}
              <Text as="span" size="T300" style={{ fontWeight: 'inherit' }}>
                {events.size}
              </Text>
            </button>
          );
        })}
      </div>
      <SheetScrollArea
        role="tabpanel"
        id={panelId}
        aria-labelledby={`${panelId}-${selectedIndex}`}
        tabIndex={0}
        viewportClassName={css.SenderList}
      >
        <Box direction="Column" gap="200" style={{ padding: config.space.S400 }}>
          {[...senders].map((userId) => (
            <SenderRow key={userId} room={room} userId={userId} />
          ))}
        </Box>
      </SheetScrollArea>
    </Box>
  );
}

type ReactionsDialogProps = ReactionViewerProps & {
  open: boolean;
  onDismiss: () => void;
};

function ReactionSheet({
  title,
  closeLabel,
  onDismiss,
  children,
}: {
  title: string;
  closeLabel: string;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const hideOpener = useContext(DialogOpenerContext);
  const [ready, setReady] = useState(!hideOpener);
  useLayoutEffect(() => {
    const restoreOpener = hideOpener?.();
    // The sheet and the message menu use different focus traps. Mount the sheet after
    // the opener has been hidden and its trap disabled, before the next paint.
    setReady(true);
    return restoreOpener;
  }, [hideOpener]);
  return ready ? (
    <BottomSheet title={title} closeLabel={closeLabel} requestClose={onDismiss} fitContent>
      {children}
    </BottomSheet>
  ) : null;
}

/** The same reaction viewer in a phone sheet or a compact desktop dialog. */
export function ReactionsDialog({ open, onDismiss, initialKey, ...props }: ReactionsDialogProps) {
  const { t } = useTranslation();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const hideOpener = useContext(DialogOpenerContext);
  if (!open) return null;

  const title = t('featureUi.room.reactionViewer.title');
  const closeLabel = t('featureUi.room.membersDrawer.close');
  const viewer = <ReactionViewer key={initialKey} initialKey={initialKey} {...props} />;
  if (mobile) {
    return (
      <ReactionSheet title={title} closeLabel={closeLabel} onDismiss={onDismiss}>
        {viewer}
      </ReactionSheet>
    );
  }

  return (
    <ModalLayer
      onClose={onDismiss}
      focus={hideOpener ? { initialFocus: false, returnFocusOnDeactivate: false } : undefined}
    >
      <Modal
        size="300"
        flexHeight
        variant="Surface"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ maxHeight: 'min(75vh, 32rem)' }}
      >
        <Header
          size="500"
          style={{ paddingBlock: 0, paddingInline: `${config.space.S400} ${config.space.S200}` }}
        >
          <Box grow="Yes">
            <Text as="h2" size="H4">
              {title}
            </Text>
          </Box>
          <DialogCloseButton label={closeLabel} onClick={onDismiss} />
        </Header>
        {viewer}
      </Modal>
    </ModalLayer>
  );
}
