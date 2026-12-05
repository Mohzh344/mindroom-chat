import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEventHandler,
  type MouseEvent,
  type MouseEventHandler,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { useFocusWithin, useHover } from 'react-aria';
import { FocusTrap } from 'focus-trap-react';
import type { MatrixEvent, Relations, Room } from 'matrix-js-sdk';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Line,
  Text,
  color,
  config,
  toRem,
  type IconSrc,
  type RectCords,
} from 'folds';
import { PopOut } from '../ui/directional';
import { DialogOpenerContext } from '../ui/ModalLayer';
import { Menu } from '../ui/glass/GlassPrimitives';
import { ActionDialog } from '../ui/ActionDialog';
import { MenuEntry, MenuGroup } from '../ui/MenuEntry';
import { ForkIcon } from './ForkIcon';
import { RunStatsIcon } from './RunStatsIcon';
import { IconTooltip } from '../ui/IconTooltip';
import { EmojiBoard } from '../emoji/board/LazyEmojiBoard';
import { useMemberEventParser } from './useMemberEventParser';
import { describeRoomStateChange, RoomStateSentence } from './roomStateChange';
import { Time } from './Time';
import type { ReplyTiming } from './replyTiming';
import { LONG_PRESS_SLOP, useLongPress } from '../lib/hooks/useLongPress';
import {
  AvatarBase,
  BubbleLayout,
  CompactLayout,
  MessageBase,
  ModernLayout,
  Username,
  UsernameBold,
} from './layout/layout';
import { UserAvatar } from '../avatars/UserAvatar';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { MessageLayout, settingsAtom, type MessageSpacing } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import { canEditEvent, getMemberAvatarMxc, getMemberDisplayName } from '../matrix/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../matrix/matrix';
import { copyToClipboard, selectableTextNear } from '../lib/dom';
import { getMatrixToRoomEvent } from '../matrix/matrix-to';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import type { LongTextSource } from '../matrix/protocol/longText';
import { getViaServers } from '../matrix/via-servers';
import { MessageEditor } from './edit/MessageEditor';
import { MessageBugReportItem, useCanReportMessageBug } from '../bug-reports/MessageBugReportItem';
import { useThreadPinning } from '../event-store/threads/useThreadPinning';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { AvatarModelMark, ModelBadge } from './agent-run/ModelBadge';
import { MidTurnLiveChip } from './agent-run/MidTurnLiveChip';
import {
  isKeyboardFocus,
  MessageInlineCanvasContext,
  useToolbarClearance,
} from './hoverToolbarPlacement';
import { getSenderNameTone } from './senderNameTone';
import {
  AiRunControls,
  AiRunMenuItem,
  DownloadOriginalMenuItem,
  useMessageControls,
} from './MessageControls';
import { AiRunDetailsTarget as aiRunDetailsTarget } from './MessageControls.css';
import { isCopyTextMessageContent } from './messageCopyText';
import { MessageToolbarCopyButton, resolveMessageCopyTexts } from './MessageToolbarCopyButton';
import {
  MessageAllReactionItem,
  MessageQuickReactions,
  type ReactionHandler,
} from './reactions/MessageReactionActions';
import { MessageReadReceiptItem, MessageSourceCodeItem } from './MessageInspectionActions';
import * as css from './styles.css';
import * as copyCss from './MessageCopyActions.css';
import * as stateCss from './roomStateChange.css';

type ToolbarActionProps = {
  label: string;
  icon: IconSrc;
  onClick: MouseEventHandler<HTMLButtonElement>;
  /** For buttons that open something: whether it is open. */
  pressed?: boolean;
  /** For buttons that open a dialog (e.g. Reply details). */
  expanded?: boolean;
  hasPopup?: 'dialog';
  /** Optional accent class on the toolbar button itself. */
  buttonClassName?: string;
  /** The icon points along the reading direction, so right-to-left languages mirror it. */
  directional?: boolean;
  /** Moves a glyph that is drawn off-centre in its box back to the middle, or tints it. */
  iconClassName?: string;
};

/** An icon button of the hover toolbar, which shows its name in a tooltip above it. */
function ToolbarAction({
  label,
  icon,
  onClick,
  pressed,
  expanded,
  hasPopup,
  buttonClassName,
  directional,
  iconClassName,
}: ToolbarActionProps) {
  return (
    <IconTooltip label={label} position="Top">
      {(tooltipRef) => (
        <IconButton
          ref={tooltipRef}
          className={classNames(css.MessageToolbarButton, buttonClassName)}
          variant="SurfaceVariant"
          fill="None"
          aria-label={label}
          aria-pressed={pressed}
          aria-expanded={expanded}
          aria-haspopup={hasPopup}
          onClick={onClick}
        >
          <Icon
            src={icon}
            size="50"
            className={iconClassName}
            data-directional={directional || undefined}
          />
        </IconButton>
      )}
    </IconTooltip>
  );
}

/** A small modal for the message actions that need a confirmation or a reason. */
function MessageActionDialog({
  title,
  description,
  confirmLabel,
  busyLabel,
  reasonLabel,
  error,
  done,
  busy,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busyLabel: string;
  reasonLabel?: string;
  error?: string;
  done?: string;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  return (
    <ActionDialog label={title} onClose={onClose} busy={busy} initialFocus={false}>
      <Text size="T300">{description}</Text>
      {reasonLabel && (
        <input
          aria-label={reasonLabel}
          placeholder={reasonLabel}
          value={reason}
          disabled={busy}
          onChange={(evt) => setReason(evt.target.value)}
        />
      )}
      {error && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
      {done && (
        <Text role="status" size="T200" style={{ color: color.Success.Main }}>
          {done}
        </Text>
      )}
      <Box justifyContent="End" gap="200">
        <Button
          type="button"
          size="300"
          variant="Secondary"
          fill="Soft"
          disabled={busy}
          onClick={onClose}
        >
          <Text size="B300">{t('threadActions.cancel')}</Text>
        </Button>
        {!done && (
          <Button
            type="button"
            size="300"
            variant="Critical"
            disabled={busy}
            onClick={() => onConfirm(reason.trim())}
          >
            <Text size="B300">{busy ? busyLabel : confirmLabel}</Text>
          </Button>
        )}
      </Box>
    </ActionDialog>
  );
}

const isCoarsePointer = (): boolean =>
  globalThis.matchMedia?.('(pointer: coarse)').matches ?? false;

/** Whether the primary pointer hovers. A touch screen's emulated mouse after a tap does not. */
const canHover = (): boolean => globalThis.matchMedia?.('(hover: hover)').matches ?? true;

/**
 * "Copy Text": the message body, without the tool call markers MindRoom adds. A reply with tool
 * calls also offers its text with each call written out, as an icon beside the item, or as a
 * labelled row of its own on touch screens. While a long text loads, the item waits for it.
 */
export function MessageCopyTextItem({
  content,
  originalContent,
  resolvedContent,
  toolRows,
  loading = false,
  onClose,
}: {
  content: Record<string, unknown>;
  originalContent?: Record<string, unknown>;
  resolvedContent?: Record<string, unknown>;
  /** Whether the message's tool markers draw tool rows: their lines then stay out of the copy. */
  toolRows: boolean;
  loading?: boolean;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const texts = useMemo(() => {
    if (loading) return undefined;
    return resolveMessageCopyTexts(content, originalContent ?? content, resolvedContent, toolRows);
  }, [content, loading, originalContent, resolvedContent, toolRows]);
  const handleCopy = async (text: string | undefined) => {
    if (text === undefined) return;
    const copied = await copyToClipboard(text);
    setFailed(!copied);
    if (copied) onClose?.();
  };

  let label = t('mindroomUi.messages.messageCopyActions.copyText');
  if (failed) label = t('threadActions.failed');
  else if (loading) label = t('mindroomUi.messages.messageCopyActions.copyTextLoading');
  const copyText = (
    <MenuEntry
      label={label}
      icon={failed ? Icons.Warning : Icons.Text}
      critical={failed}
      disabled={loading}
      onSelect={() => void handleCopy(texts?.text)}
    />
  );
  const withToolCalls = texts?.textWithToolCalls;
  if (withToolCalls === undefined) return copyText;

  const withToolCallsLabel = t('mindroomUi.messages.messageCopyActions.copyTextWithToolCalls');
  if (isCoarsePointer()) {
    return (
      <>
        {copyText}
        <MenuEntry
          label={withToolCallsLabel}
          icon={Icons.Terminal}
          onSelect={() => void handleCopy(withToolCalls)}
        />
      </>
    );
  }
  return (
    <Box alignItems="Center" gap="100">
      <Box grow="Yes" direction="Column">
        {copyText}
      </Box>
      <Line
        className={copyCss.CopyActionDivider}
        direction="Vertical"
        variant="Surface"
        size="300"
      />
      <IconButton
        // The second action of the row, a row of the message menu of its own.
        role="menuitem"
        size="300"
        radii="300"
        variant="Surface"
        aria-label={withToolCallsLabel}
        title={withToolCallsLabel}
        onClick={() => void handleCopy(withToolCalls)}
      >
        <Icon size="100" src={Icons.Terminal} />
      </IconButton>
    </Box>
  );
}

/** "Copy Link": a matrix.to permalink of the message. */
function MessageCopyLinkItem({
  room,
  eventId,
  onClose,
}: {
  room: Room;
  eventId: string;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const handleCopy = async () => {
    const copied = await copyToClipboard(
      getMatrixToRoomEvent(room.roomId, eventId, getViaServers(room))
    );
    setFailed(!copied);
    if (copied) onClose?.();
  };
  return (
    <MenuEntry
      label={
        failed ? t('threadActions.failed') : t('mindroomUi.messages.messageCopyActions.copyLink')
      }
      icon={failed ? Icons.Warning : Icons.Link}
      critical={failed}
      onSelect={() => void handleCopy()}
    />
  );
}

function MessagePinItem({
  eventId,
  pinned,
  updating,
  onTogglePin,
  onClose,
}: {
  eventId: string;
  pinned: boolean;
  updating: boolean;
  onTogglePin: (eventId: string, pinned: boolean) => Promise<boolean>;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const handlePin = async () => {
    const saved = await onTogglePin(eventId, !pinned);
    setFailed(!saved);
    if (saved) onClose?.();
  };
  let label = pinned
    ? t('mindroomUi.messages.messageModerationActions.unpinMessage')
    : t('mindroomUi.messages.messageModerationActions.pinMessage');
  if (failed) label = t('threadActions.failed');
  return (
    <MenuEntry
      label={label}
      icon={failed ? Icons.Warning : Icons.Pin}
      critical={failed}
      disabled={updating}
      onSelect={() => void handlePin()}
    />
  );
}

type ActionState = { busy: boolean; error?: string; done?: string };

/** A message menu entry that acts on one event and closes the menu when it is done. */
type EventActionItemProps = {
  room: Room;
  mEvent: MatrixEvent;
  onClose?: () => void;
};

/** "Delete": redacts the message after a confirmation, with an optional reason. */
function MessageDeleteItem({ room, mEvent, onClose }: EventActionItemProps) {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ActionState>({ busy: false });
  const eventId = mEvent.getId();
  if (!eventId) return null;
  const close = () => {
    setOpen(false);
    setState({ busy: false });
    onClose?.();
  };
  const handleDelete = async (reason: string) => {
    setState({ busy: true });
    try {
      await mx.redactEvent(room.roomId, eventId, undefined, reason ? { reason } : undefined);
      close();
    } catch {
      setState({
        busy: false,
        error: t(
          'mindroomUi.messages.messageModerationActions.failedToDeleteMessagePleaseTryAgain'
        ),
      });
    }
  };
  return (
    <>
      <MenuEntry
        label={t('mindroomUi.messages.messageModerationActions.delete')}
        icon={Icons.Delete}
        critical
        onSelect={() => setOpen(true)}
      />
      {open && (
        <MessageActionDialog
          title={t('mindroomUi.messages.messageModerationActions.deleteMessage')}
          description={t(
            'mindroomUi.messages.messageModerationActions.thisActionIsIrreversibleAreYouSureThatYouWant'
          )}
          reasonLabel={`${t('mindroomUi.messages.messageModerationActions.reason')} ${t(
            'mindroomUi.messages.messageModerationActions.optional'
          )}`}
          confirmLabel={t('mindroomUi.messages.messageModerationActions.delete')}
          busyLabel={t('mindroomUi.messages.messageModerationActions.deleting')}
          busy={state.busy}
          error={state.error}
          onConfirm={(reason) => void handleDelete(reason)}
          onClose={close}
        />
      )}
    </>
  );
}

/** "Report Message": reports the message to the homeserver with a reason. */
function MessageReportItem({ room, mEvent, onClose }: EventActionItemProps) {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ActionState>({ busy: false });
  const eventId = mEvent.getId();
  if (!eventId) return null;
  const close = () => {
    setOpen(false);
    setState({ busy: false });
    onClose?.();
  };
  const handleReport = async (reason: string) => {
    setState({ busy: true });
    try {
      await mx.reportEvent(room.roomId, eventId, -100, reason);
      setState({
        busy: false,
        done: t('mindroomUi.messages.messageModerationActions.messageHasBeenReportedToServer'),
      });
    } catch {
      setState({
        busy: false,
        error: t(
          'mindroomUi.messages.messageModerationActions.failedToReportMessagePleaseTryAgain'
        ),
      });
    }
  };
  return (
    <>
      <MenuEntry
        label={t('mindroomUi.messages.messageModerationActions.reportMessage')}
        icon={Icons.Warning}
        critical
        onSelect={() => setOpen(true)}
      />
      {open && (
        <MessageActionDialog
          title={t('mindroomUi.messages.messageModerationActions.reportMessage')}
          description={t(
            'mindroomUi.messages.messageModerationActions.reportThisMessageToServerWhichMayThenNotifyThe'
          )}
          reasonLabel={t('mindroomUi.messages.messageModerationActions.reason')}
          confirmLabel={t('mindroomUi.messages.messageModerationActions.report')}
          busyLabel={t('mindroomUi.messages.messageModerationActions.reporting')}
          busy={state.busy}
          error={state.error}
          done={state.done}
          onConfirm={(reason) => void handleReport(reason)}
          onClose={close}
        />
      )}
    </>
  );
}

/** The message, its content after edits, and the relations that decorate it. */
type MessageSubject = {
  room: Room;
  mEvent: MatrixEvent;
  /** Content after edits and long-text hydration, used by the controls. */
  resolvedMessageContent?: Record<string, unknown>;
  /** An agent reply's start and finish, which its header's time shows with its duration. */
  replyTiming?: ReplyTiming;
  relations?: Relations;
};

/**
 * What the viewer may do with the message; every flag defaults to off. `canSendReaction` is off
 * for stickers, which take no reactions.
 */
type MessageAbilities = Partial<Record<'canDelete' | 'canPinEvent' | 'canSendReaction', boolean>>;

/** How the row is drawn in the timeline. */
type MessageAppearance = {
  /** Continues the previous sender's group: no avatar or name header. */
  collapse: boolean;
  highlight: boolean;
  messageLayout?: MessageLayout;
  messageSpacing?: MessageSpacing;
  hideReadReceipts?: boolean;
  hour24Clock?: boolean;
  dateFormatString?: string;
};

export type MessageProps = MessageSubject &
  MessageAbilities &
  MessageAppearance & {
    /** Shows the inline editor in place of the body. */
    edit?: boolean;
    onEditId?: (eventId: string | undefined) => void;
    onUserClick?: MouseEventHandler<HTMLButtonElement>;
    onUsernameClick?: MouseEventHandler<HTMLButtonElement>;
    /** Reply to this message, or start (or continue) its thread. */
    onReplyClick?: (eventId: string, startThread?: boolean) => void;
    /** Whether "Reply in Thread" is offered (false when already viewing inside a thread). */
    canReplyInThread?: boolean;
    /** A message shown in a thread it does not belong to (a fork's prefix): opens it in its own. */
    onOpenInOriginalThread?: () => void;
    /** Starts a fork of the message's thread that holds the thread up to this message. */
    onForkClick?: (eventId: string) => void;
    /** Opens the target-room picker to fork the message's thread up to this message into another room. */
    onForkToRoomClick?: (eventId: string) => void;
    /** Rooms whose emoji packs the reaction pickers offer. */
    imagePackRooms?: Room[];
    onReactionToggle?: ReactionHandler;
    children?: ReactNode;
    /** The quoted message this one replies to, shown above the body. */
    reply?: ReactNode;
    /** The reaction chips, shown under the body. */
    reactions?: ReactNode;
    'data-message-id'?: string;
    onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
    ref?: Ref<HTMLDivElement>;
  };

type MessageMenuContentProps = Pick<
  MessageProps,
  | 'room'
  | 'mEvent'
  | 'canDelete'
  | 'canPinEvent'
  | 'canSendReaction'
  | 'canReplyInThread'
  | 'hideReadReceipts'
  | 'relations'
  | 'onReplyClick'
  | 'onOpenInOriginalThread'
  | 'onForkClick'
  | 'onForkToRoomClick'
  | 'onReactionToggle'
> & {
  content: Record<string, unknown>;
  resolvedLongTextContent?: Record<string, unknown>;
  longTextSource?: LongTextSource;
  longTextLoading: boolean;
  toolRows: boolean;
  canEdit: boolean;
  imagePackRooms: Room[];
  onOpenAiRun?: () => void;
  onAddReaction: () => void;
  onEdit: () => void;
  onClose: () => void;
};

/**
 * Grouped message context menu body, mounted only while the menu is open so its hooks
 * (developer tools, pinning, bug-report visibility) add zero per-row overhead.
 */
function MessageMenuContent(props: MessageMenuContentProps) {
  const { room, mEvent, content, longTextSource, onClose } = props;
  const client = useMatrixClient();
  const { t } = useTranslation();
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const pinning = useThreadPinning(room);
  const canReportBug = useCanReportMessageBug();
  const eventId = mEvent.getId() ?? '';
  const senderId = mEvent.getSender() ?? '';
  const confirmed = isConfirmedMatrixEventId(eventId);
  const runAndClose = (action: () => void) => () => {
    action();
    onClose();
  };

  const hasForkActions = Boolean(
    props.onOpenInOriginalThread || (confirmed && (props.onForkClick || props.onForkToRoomClick))
  );
  const groups: Array<{ id: string; label?: string; items: ReactNode[] }> = [
    {
      id: 'reactions',
      items: [
        props.canSendReaction && confirmed && props.onReactionToggle && (
          <MessageQuickReactions
            key="quick-reactions"
            imagePackRooms={props.imagePackRooms}
            onReaction={(key, shortcode) => {
              props.onReactionToggle?.(key, shortcode);
              onClose();
            }}
            onAddReaction={props.onAddReaction}
          />
        ),
      ],
    },
    {
      id: 'primary',
      items: [
        confirmed && props.onReplyClick && (
          <MenuEntry
            key="reply"
            label={t('mindroomUi.messages.mindroomMessage.reply')}
            icon={Icons.ReplyArrow}
            directional
            onSelect={runAndClose(() => props.onReplyClick?.(eventId))}
          />
        ),
        confirmed && props.onReplyClick && props.canReplyInThread && (
          <MenuEntry
            key="reply-in-thread"
            label={t('mindroomUi.messages.mindroomMessage.replyInThread')}
            icon={Icons.ThreadPlus}
            onSelect={runAndClose(() => props.onReplyClick?.(eventId, true))}
          />
        ),
        props.canEdit && (
          <MenuEntry
            key="edit"
            label={t('mindroomUi.messages.mindroomMessage.editMessage')}
            icon={Icons.Pencil}
            onSelect={runAndClose(props.onEdit)}
          />
        ),
        confirmed && props.canPinEvent && pinning.canPin && (
          <MessagePinItem
            key="pin"
            eventId={eventId}
            pinned={pinning.pinnedEventIds.includes(eventId)}
            updating={pinning.updating}
            onTogglePin={pinning.setPinned}
            onClose={onClose}
          />
        ),
      ],
    },
    {
      id: 'copy',
      label: hasForkActions
        ? t('mindroomUi.messages.mindroomMessage.copyAndForkSection')
        : t('mindroomUi.messages.mindroomMessage.copySection'),
      items: [
        (longTextSource || isCopyTextMessageContent(content)) && (
          <MessageCopyTextItem
            key="copy-text"
            content={content}
            originalContent={mEvent.getContent()}
            resolvedContent={props.resolvedLongTextContent}
            toolRows={props.toolRows}
            loading={props.longTextLoading}
            onClose={onClose}
          />
        ),
        confirmed && (
          <MessageCopyLinkItem key="copy-link" room={room} eventId={eventId} onClose={onClose} />
        ),
        props.onOpenInOriginalThread && (
          <MenuEntry
            key="open-in-original-thread"
            label={t('threadFork.openInOriginalThread')}
            icon={Icons.Thread}
            onSelect={runAndClose(props.onOpenInOriginalThread)}
          />
        ),
        confirmed && props.onForkClick && (
          <MenuEntry
            key="fork"
            label={t('threadFork.forkFromHere')}
            icon={ForkIcon}
            onSelect={runAndClose(() => props.onForkClick?.(eventId))}
          />
        ),
        confirmed && props.onForkToRoomClick && (
          <MenuEntry
            key="fork-to-room"
            label={t('threadFork.forkToRoom')}
            icon={ForkIcon}
            onSelect={runAndClose(() => props.onForkToRoomClick?.(eventId))}
          />
        ),
      ],
    },
    {
      id: 'details',
      label: t('threadActions.detailsSection'),
      items: [
        props.onOpenAiRun && <AiRunMenuItem key="ai-run" onOpen={props.onOpenAiRun} />,
        confirmed && props.relations && (
          <MessageAllReactionItem
            key="reactions"
            room={room}
            relations={props.relations}
            onClose={onClose}
          />
        ),
        !props.hideReadReceipts && confirmed && (
          <MessageReadReceiptItem
            key="read-receipts"
            room={room}
            eventId={eventId}
            onClose={onClose}
          />
        ),
        developerTools && longTextSource && (
          <DownloadOriginalMenuItem
            key="download-original"
            source={longTextSource}
            onClose={onClose}
          />
        ),
        developerTools && (
          <MessageSourceCodeItem key="view-source" room={room} mEvent={mEvent} onClose={onClose} />
        ),
        canReportBug && (
          <MessageBugReportItem key="bug-report" room={room} mEvent={mEvent} onClose={onClose} />
        ),
      ],
    },
    {
      id: 'critical',
      items: [
        confirmed && props.canDelete && (
          <MessageDeleteItem key="delete" room={room} mEvent={mEvent} onClose={onClose} />
        ),
        confirmed && senderId !== client.getUserId() && (
          <MessageReportItem key="report" room={room} mEvent={mEvent} onClose={onClose} />
        ),
      ],
    },
  ]
    .map((group) => ({ ...group, items: group.items.filter(Boolean) }))
    .filter((group) => group.items.length > 0);

  return (
    <div className={css.MessageMenuRows}>
      {groups.map((group, index) => (
        <Fragment key={group.id}>
          {index > 0 && <Line variant="Surface" size="300" />}
          <MenuGroup label={group.label}>{group.items}</MenuGroup>
        </Fragment>
      ))}
    </div>
  );
}

const getAnchor = (evt: MouseEvent<HTMLElement>): RectCords => {
  const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
  const rect = target.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
};

const hasSelectedText = (): boolean => (document.getSelection()?.toString() ?? '') !== '';

// Links, fields and selected text keep the browser's own menu, to open a link or copy a selection.
// `readerSelected` says whether the reader selected text before the click (by default: whether
// any text is selected now).
const wantsBrowserMenu = (target: EventTarget, readerSelected = hasSelectedText()): boolean =>
  !!(target as Element).closest('a, input, textarea, [contenteditable="true"]') || readerSelected;

/**
 * The side of `anchor` a pop-out opens on: above it in the lower half of the window, where the
 * newest messages are. folds puts a pop-out that does not fit below its anchor beside it instead,
 * over the member list or past the window's edge.
 */
const popOutSide = (anchor: RectCords): 'Top' | 'Bottom' =>
  typeof window !== 'undefined' && anchor.y + anchor.height / 2 > window.innerHeight / 2
    ? 'Top'
    : 'Bottom';

/** The gap between a message's pop-out and its anchor. */
const POP_OUT_OFFSET = 4;

/**
 * The tallest a pop-out on `side` of `anchor` may be: the room between the anchor and the window's
 * edge, less the status bar or the home indicator a phone draws the page under, and a margin.
 * folds puts a pop-out that does not fit on its side beside the anchor, from where one taller than
 * the window, such as a phone's menu with the keyboard out, reaches under the status bar. Kept to
 * this height it fits on its side, and scrolls.
 */
const popOutMaxHeight = (anchor: RectCords, side: 'Top' | 'Bottom'): string => {
  const margin = config.space.S200;
  if (side === 'Top') {
    return `calc(${
      anchor.y - POP_OUT_OFFSET
    }px - var(--app-inset-top, env(safe-area-inset-top, 0px)) - ${margin})`;
  }
  const below = anchor.y + anchor.height + POP_OUT_OFFSET;
  return `calc(100dvh - ${below}px - env(safe-area-inset-bottom, 0px) - ${margin})`;
};

/**
 * What takes the focus for a press inside a message row: the row itself, which is focusable, or
 * one of its controls, such as a link, a reaction, the tool-call disclosure or a code block's
 * buttons. A press whose nearest match is the row is a press on the message itself.
 */
const ROW_FOCUSABLE =
  'a, button, input, textarea, select, summary, [role="button"], [contenteditable="true"], [tabindex]';

/** A zero-size anchor at one viewport point, so a pop-out opens next to the pointer. */
const pointRect = (left: number, top: number): RectCords => ({
  x: left,
  y: top,
  width: 0,
  height: 0,
});

/** One message in the timeline: avatar, sender, body, hover toolbar and context menu. */
export function Message({
  ref,
  room,
  mEvent,
  collapse,
  highlight,
  // Editing and what the viewer may do with the message.
  edit,
  onEditId,
  canDelete = false,
  canSendReaction = false,
  canPinEvent = false,
  imagePackRooms = [],
  relations,
  // Presentation.
  messageLayout = MessageLayout.Modern,
  messageSpacing = '400',
  hideReadReceipts = false,
  hour24Clock = false,
  dateFormatString,
  reply,
  reactions,
  // Clicks on the avatar and the name.
  onUserClick,
  onUsernameClick,
  // Replying and reacting.
  onReplyClick,
  canReplyInThread = true,
  onOpenInOriginalThread,
  onForkClick,
  onForkToRoomClick,
  onReactionToggle,
  resolvedMessageContent,
  replyTiming,
  children,
  onKeyDown,
  ...props
}: MessageProps) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  // Anchors of the context menu and of the emoji board while they are open.
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [emojiAnchor, setEmojiAnchor] = useState<RectCords>();
  // The menu's entries keep the dialogs they open: the menu hides while one is open rather than
  // stay open behind it, and the entry closes the menu with its dialog.
  const [menuDialogs, setMenuDialogs] = useState(0);
  const hideMenu = useCallback(() => {
    setMenuDialogs((count) => count + 1);
    return () => setMenuDialogs((count) => count - 1);
  }, []);
  const menuShown = menuDialogs === 0;
  // The hover toolbar shows while the pointer or the focus is inside the row. A mouse click
  // also focuses the row, but that focus does not keep the toolbar once the pointer leaves;
  // a tap does, since touch screens have no hover, and the next tap on the message hides it
  // again: a tap on the message toggles its toolbar. Where the pointer cannot hover, the row
  // takes no hover at all: WebKit hovers the row that lands under the finger after a tap with
  // its emulated mouse, and never ends that hover, so the toolbar stayed there.
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [inlineCanvasCount, setInlineCanvasCount] = useState(0);
  const hasInlineCanvas = inlineCanvasCount > 0;
  const { hoverProps } = useHover({
    onHoverChange: (hovered: boolean) => setPointerInside(hovered && canHover()),
  });
  const { focusWithinProps } = useFocusWithin({
    onFocusWithinChange: (inside: boolean) => {
      if (!inside) setFocusInside(false);
    },
  });
  // The kind of pointer that pressed in the row, until the focus that press gives arrives.
  const pressedPointer = useRef<string>(undefined);
  // Whether text was selected when a press that opens a context menu (a right click, or a
  // Control click on macOS) went down, until its contextmenu event. Safari selects the word
  // under the pointer between the two; that word is the click's, not the reader's selection.
  const selectedAtMenuPress = useRef<boolean>(undefined);
  // Whether a touch or pen press went down while the focus showed the toolbar, until its click.
  const tapWhileShown = useRef(false);
  const noteRowPointer = (evt: PointerEvent<HTMLDivElement>) => {
    // The row's portaled dialogs do not press or focus the row itself.
    if (!evt.currentTarget.contains(evt.target as Node)) return;
    pressedPointer.current = evt.pointerType;
    // A press that starts on selected text ends that selection: the browser clears it before the
    // click, so the click can no longer tell.
    tapWhileShown.current =
      !hasInlineCanvas && evt.pointerType !== 'mouse' && focusInside && !edit && !hasSelectedText();
    const opensMenu = evt.button === 2 || (evt.button === 0 && evt.ctrlKey);
    selectedAtMenuPress.current = opensMenu ? hasSelectedText() : undefined;
  };
  // The kind of pointer that last pressed on the header's time: a touch there unfolds the time,
  // other pointers open the reply details. A touchscreen laptop's primary pointer hovers too.
  const timePointer = useRef<string>(undefined);
  const toolbarRef = useRef<HTMLDivElement>(null);
  // Focus from the keyboard, or from a tap on the message itself, shows the toolbar. A tap on one
  // of the row's controls, such as a streaming reply's Stop, does not: the focus stayed in the
  // row and kept the toolbar open over the message above it. A tap on one of the toolbar's own
  // buttons keeps it: Chromium focuses the button on the tap's mousedown, and a toolbar hidden
  // then is gone before the click, so Reply did nothing.
  const noteRowFocus = (evt: FocusEvent<HTMLDivElement>) => {
    if (!evt.currentTarget.contains(evt.target)) return;
    const pointer = pressedPointer.current;
    pressedPointer.current = undefined;
    const tapped = evt.target === evt.currentTarget || !!toolbarRef.current?.contains(evt.target);
    setFocusInside(
      isKeyboardFocus(evt.target) ||
        pointer === undefined ||
        (pointer !== 'mouse' && tapped && !hasInlineCanvas)
    );
  };
  // A tap on the message itself hides the toolbar its focus showed: the row keeps the focus, so
  // the tap gives no focus event, and iOS WebKit does not blur the row for a tap on its text.
  // The row lets go of the focus, so the next tap focuses it and shows the toolbar again. A tap
  // on one of the row's controls, on the toolbar or inside the row's pop-outs, which React
  // passes up through their portals, keeps it, as do the tap that ends a text selection and a
  // menu or an emoji board left open.
  const hideToolbarOnTap = (evt: MouseEvent<HTMLDivElement>) => {
    const shownAtPress = tapWhileShown.current;
    tapWhileShown.current = false;
    const row = evt.currentTarget;
    const target = evt.target as Element;
    if (
      !shownAtPress ||
      menuAnchor ||
      emojiAnchor ||
      hasSelectedText() ||
      !row.contains(target) ||
      toolbarRef.current?.contains(target) ||
      target.closest(ROW_FOCUSABLE) !== row
    )
      return;
    setFocusInside(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && row.contains(focused)) focused.blur();
  };
  const rowActive = !edit && (pointerInside || focusInside || !!menuAnchor || !!emojiAnchor);
  const toolbarVisible = rowActive && !hasInlineCanvas;
  const useAuthentication = useMediaAuthentication();
  const baseRef = useRef<HTMLDivElement | null>(null);
  const setBaseRef = useCallback(
    (node: HTMLDivElement | null) => {
      baseRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref]
  );

  const toolbarClearance = useToolbarClearance(baseRef, toolbarRef, toolbarVisible);

  const eventId = mEvent.getId() ?? '';
  const senderId = mEvent.getSender() ?? '';
  const confirmed = isConfirmedMatrixEventId(eventId);
  const content = useMemo(
    () => resolvedMessageContent ?? mEvent.getContent<Record<string, unknown>>(),
    [mEvent, resolvedMessageContent]
  );
  // An agent reply's run details, and for a long reply the file with its whole text, which
  // loads while the menu is open (never on mere hover) so that Copy Text copies all of it.
  const { aiRunInfo, longTextSource, resolvedLongTextContent, longTextLoading } =
    useMessageControls(content, !!menuAnchor, mEvent);
  const canCopyText = !!longTextSource || isCopyTextMessageContent(content);
  // As the message is drawn (RenderMessageContent): only an agent's markers are rows.
  const toolRows = isMindroomAgentUserIdForViewer(senderId, client.getUserId() ?? undefined);
  const showMidTurn =
    !toolRows && confirmed && !edit && !onOpenInOriginalThread && !mEvent.isRedacted();
  // The sender edits their own confirmed text messages, long texts included.
  const canEdit = !!onEditId && confirmed && canEditEvent(client, mEvent);
  const startEdit = () => onEditId?.(eventId);
  const dismissMenu = () => setMenuAnchor(undefined);
  const menuSide = menuAnchor ? popOutSide(menuAnchor) : 'Bottom';
  const emojiSide = emojiAnchor ? popOutSide(emojiAnchor) : 'Bottom';
  // A right click opens the message's menu where the pointer is. A menu key has no press before
  // it, so text selected then is the reader's. Right clicks inside the row's own pop-outs and
  // the dialogs their entries open, which React passes up through their portals, are not the
  // row's: they keep the browser's menu.
  const openMenuAtPointer = (evt: MouseEvent<HTMLDivElement>) => {
    const selectedBefore = selectedAtMenuPress.current ?? true;
    selectedAtMenuPress.current = undefined;
    if (
      edit ||
      !evt.currentTarget.contains(evt.target as Node) ||
      wantsBrowserMenu(evt.target, selectedBefore && hasSelectedText())
    )
      return;
    evt.preventDefault();
    // The word the click selected would stay highlighted under the menu.
    if (hasSelectedText()) document.getSelection()?.removeAllRanges();
    setMenuAnchor(pointRect(evt.clientX, evt.clientY));
  };
  // Handle the menu shortcuts directly: Chromium on macOS does not emit contextmenu for Shift+F10.
  const openMenuFromKey: KeyboardEventHandler<HTMLDivElement> = (evt) => {
    if (
      evt.defaultPrevented ||
      edit ||
      evt.target !== evt.currentTarget ||
      !(evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) ||
      wantsBrowserMenu(evt.target, hasSelectedText())
    ) {
      onKeyDown?.(evt);
      return;
    }
    evt.preventDefault();
    evt.stopPropagation();
    document.getSelection()?.removeAllRanges();
    const row = evt.currentTarget;
    const rect = row.getBoundingClientRect();
    const end = getComputedStyle(row).direction === 'rtl' ? rect.left : rect.right;
    const top = Math.min(window.innerHeight, Math.max(0, rect.top));
    const bottom = Math.min(window.innerHeight, Math.max(0, rect.bottom));
    setMenuAnchor(pointRect(Math.min(window.innerWidth, Math.max(0, end)), (top + bottom) / 2));
  };
  // A long press opens it where the finger rests, on touch screens whose browser fires no
  // contextmenu for one (iOS Safari). Touches inside the row's own pop-outs, which React passes
  // up through their portals, are not the row's. Reaction chips handle their own holds. A long
  // press on text belongs to the platform, which selects the word and shows handles and Copy.
  // A tap shows the toolbar, whose More Options opens the menu too. Text selected before does
  // not hold a press off the text back; the menu clears it when it opens.
  const longPress = useLongPress(
    (x, y) => setMenuAnchor(pointRect(x, y)),
    (evt) =>
      !edit &&
      evt.currentTarget.contains(evt.target as Node) &&
      !(evt.target as Element).closest('[data-reaction-chip]') &&
      !wantsBrowserMenu(evt.target, false),
    (target, x, y, element) =>
      !edit &&
      element.contains(target as Node) &&
      !selectableTextNear(target, x, y, LONG_PRESS_SLOP)
  );

  const senderDisplayName =
    getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
  const nameTone = getSenderNameTone(room, senderId);
  const avatarMxc = getMemberAvatarMxc(room, senderId);
  // The spec's 96 px crop: sharp at twice the 36 px avatar, and the thumbnail other lists share.
  const avatarUrl = avatarMxc
    ? (mxcUrlToHttp(client, avatarMxc, useAuthentication, 96, 96, 'crop') ?? undefined)
    : undefined;

  const avatarFallback = () => <Icon filled size="200" src={Icons.User} />;
  const renderAvatar = (withModel: boolean) => {
    const avatar = (
      <Avatar size="300" data-user-id={senderId} onClick={onUserClick}>
        <UserAvatar
          alt={senderDisplayName}
          renderFallback={avatarFallback}
          src={avatarUrl}
          userId={senderId}
        />
      </Avatar>
    );
    if (!withModel || !aiRunInfo) return <AvatarBase>{avatar}</AvatarBase>;
    return (
      <AvatarBase>
        <div className={css.MessageAvatarWithModel}>
          <AvatarModelMark info={aiRunInfo}>{avatar}</AvatarModelMark>
          <ModelBadge info={aiRunInfo} />
        </div>
      </AvatarBase>
    );
  };

  const compactLayout = messageLayout === MessageLayout.Compact;
  const renderBody = (controls?: { open: boolean; openDetails: () => void }) => {
    const openAiRun = () => {
      dismissMenu();
      controls?.openDetails();
    };
    // Sender name and timestamp sit together at the start of the header row, freeing the end side
    // for the hover toolbar pill.
    const header = (
      <Box
        className={css.SenderLine}
        data-message-sender-line=""
        gap="200"
        justifyContent="Start"
        alignItems="Center"
      >
        <Username
          as="button"
          data-find-searchable="sender"
          data-user-id={senderId}
          tone={nameTone}
          onClick={onUsernameClick}
        >
          <Text as="span" size="T400" truncate>
            <UsernameBold>{senderDisplayName}</UsernameBold>
          </Text>
        </Username>
        <Box className={controls ? aiRunDetailsTarget : undefined} shrink="No" alignItems="Center">
          <Time
            ts={mEvent.getTs()}
            compact={compactLayout}
            timing={replyTiming}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
            // With a hovering pointer the time opens the reply details. A tap keeps unfolding it.
            onPointerDown={(evt: PointerEvent<HTMLTimeElement>) => {
              timePointer.current = evt.pointerType;
            }}
            onClick={
              controls &&
              ((evt: MouseEvent<HTMLTimeElement>) => {
                if (!canHover() || timePointer.current === 'touch') return;
                evt.preventDefault();
                openAiRun();
              })
            }
          />
        </Box>
      </Box>
    );
    // The quoted reply, then the editor or the content, then the reaction chips.
    const body = (
      <>
        {reply}
        {onEditId && edit ? (
          <MessageEditor room={room} mEvent={mEvent} onDone={() => onEditId(undefined)} />
        ) : (
          children
        )}
        {showMidTurn && <MidTurnLiveChip mx={client} roomId={room.roomId} eventId={eventId} />}
        {reactions}
      </>
    );
    const menu = menuAnchor && (
      <FocusTrap
        active={menuShown}
        focusTrapOptions={{
          initialFocus: false,
          returnFocusOnDeactivate: false,
          clickOutsideDeactivates: () => {
            dismissMenu();
            return true;
          },
          escapeDeactivates: () => {
            dismissMenu();
            return true;
          },
        }}
      >
        {/* The entries scroll inside the menu's rim, which stays put around them. */}
        <Menu
          style={{
            minWidth: `min(${toRem(220)}, calc(100vw - 1rem))`,
            maxWidth: 'calc(100vw - 1rem)',
            maxHeight: popOutMaxHeight(menuAnchor, menuSide),
            display: menuShown ? 'flex' : 'none',
            flexDirection: 'column',
          }}
        >
          <MessageMenuContent
            room={room}
            mEvent={mEvent}
            content={content}
            resolvedLongTextContent={resolvedLongTextContent}
            longTextSource={longTextSource}
            longTextLoading={longTextLoading}
            toolRows={toolRows}
            canSendReaction={canSendReaction}
            canReplyInThread={canReplyInThread}
            canEdit={canEdit}
            canPinEvent={canPinEvent}
            canDelete={canDelete}
            hideReadReceipts={hideReadReceipts}
            imagePackRooms={imagePackRooms}
            relations={relations}
            onOpenAiRun={controls ? openAiRun : undefined}
            onReactionToggle={onReactionToggle}
            onAddReaction={() => {
              setEmojiAnchor(menuAnchor);
              dismissMenu();
            }}
            onReplyClick={onReplyClick}
            onEdit={startEdit}
            onOpenInOriginalThread={onOpenInOriginalThread}
            onForkClick={onForkClick}
            onForkToRoomClick={onForkToRoomClick}
            onClose={dismissMenu}
          />
        </Menu>
      </FocusTrap>
    );
    const menuPopOut = !edit && menuAnchor && (
      <PopOut
        anchor={menuAnchor}
        position={menuSide}
        align="End"
        offset={POP_OUT_OFFSET}
        content={<DialogOpenerContext value={hideMenu}>{menu}</DialogOpenerContext>}
      />
    );
    const emojiBoard = emojiAnchor && onReactionToggle && (
      <PopOut
        anchor={emojiAnchor}
        position={emojiSide}
        align="End"
        offset={POP_OUT_OFFSET}
        content={
          <EmojiBoard
            imagePackRooms={imagePackRooms}
            maxHeight={popOutMaxHeight(emojiAnchor, emojiSide)}
            requestClose={() => setEmojiAnchor(undefined)}
            returnFocusOnDeactivate
            onEmojiSelect={(unicode, shortcode) => {
              onReactionToggle(unicode, shortcode);
              setEmojiAnchor(undefined);
            }}
            onCustomEmojiSelect={(mxc, shortcode) => {
              onReactionToggle(mxc, shortcode);
              setEmojiAnchor(undefined);
            }}
            onTextReaction={(text) => {
              onReactionToggle(text);
              setEmojiAnchor(undefined);
            }}
          />
        }
      />
    );
    // A follow-up row from the same sender drops the name and time, but an agent reply keeps
    // them: each reply is its own run, with its own time and details. A streaming reply has its
    // timing before its run details.
    const showHeader = !collapse || !!aiRunInfo || !!replyTiming;
    const toolbarAnchorClass =
      messageLayout === MessageLayout.Modern
        ? !showHeader && css.MessageOptionsBaseCollapsed
        : css.MessageOptionsBaseAbove;
    const options = (
      <div
        ref={toolbarRef}
        data-find-ignore="true"
        className={classNames(css.MessageOptionsBase, toolbarAnchorClass)}
        style={
          toolbarClearance === undefined ? undefined : { insetBlockStart: `${toolbarClearance}px` }
        }
      >
        <Menu
          role="none"
          variant="SurfaceVariant"
          className={css.MessageOptionsBar}
          data-message-toolbar=""
        >
          <Box className={css.MessageOptionsRow}>
            {controls && (
              <>
                <ToolbarAction
                  label={t('mindroomUi.messages.mindroomMessageControls.replyDetails')}
                  icon={RunStatsIcon}
                  expanded={controls.open}
                  hasPopup="dialog"
                  buttonClassName={css.MessageToolbarRunStatsButton}
                  onClick={openAiRun}
                />
                <span aria-hidden="true" className={css.MessageToolbarSeparator} />
              </>
            )}
            {canCopyText && (
              <MessageToolbarCopyButton
                content={content}
                originalContent={mEvent.getContent<Record<string, unknown>>()}
                longTextSource={longTextSource}
                toolRows={toolRows}
              />
            )}
            {canSendReaction && confirmed && onReactionToggle && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.addReaction')}
                icon={Icons.SmilePlus}
                pressed={!!emojiAnchor}
                onClick={(evt: MouseEvent<HTMLButtonElement>) => setEmojiAnchor(getAnchor(evt))}
              />
            )}
            {confirmed && onReplyClick && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.reply')}
                icon={Icons.ReplyArrow}
                directional
                iconClassName={css.MessageOptionsReplyIcon}
                onClick={() => onReplyClick(eventId)}
              />
            )}
            {confirmed && onReplyClick && canReplyInThread && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.replyInThread')}
                icon={Icons.ThreadPlus}
                onClick={() => onReplyClick(eventId, true)}
              />
            )}
            {canEdit && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.editMessage')}
                icon={Icons.Pencil}
                onClick={startEdit}
              />
            )}
            <ToolbarAction
              label={t('mindroomUi.messages.mindroomMessage.moreOptions')}
              icon={Icons.VerticalDots}
              pressed={!!menuAnchor}
              onClick={(evt: MouseEvent<HTMLButtonElement>) => setMenuAnchor(getAnchor(evt))}
            />
          </Box>
        </Menu>
      </div>
    );

    const collapsedTime =
      !showHeader && rowActive ? (
        <div className={css.CollapsedTime}>
          <Time
            ts={mEvent.getTs()}
            compact
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </div>
      ) : undefined;
    const layout =
      messageLayout === MessageLayout.Compact ? (
        <CompactLayout before={header}>{body}</CompactLayout>
      ) : messageLayout === MessageLayout.Bubble ? (
        <BubbleLayout
          before={renderAvatar(true)}
          header={showHeader && header}
          own={senderId === client.getUserId()}
        >
          {body}
        </BubbleLayout>
      ) : (
        <ModernLayout before={showHeader ? renderAvatar(true) : collapsedTime}>
          {showHeader && header}
          {body}
        </ModernLayout>
      );

    return (
      <MessageBase
        ref={setBaseRef}
        tabIndex={0}
        highlight={highlight}
        className={css.MessageBase}
        collapse={!showHeader}
        space={messageSpacing}
        selected={!!menuAnchor || edit}
        onContextMenu={openMenuAtPointer}
        onKeyDown={openMenuFromKey}
        {...longPress}
        onPointerDownCapture={noteRowPointer}
        onFocusCapture={noteRowFocus}
        onClick={hideToolbarOnTap}
        {...hoverProps}
        {...focusWithinProps}
        {...props}
      >
        {toolbarVisible && options}
        {menuPopOut}
        {emojiBoard}
        <MessageInlineCanvasContext value={setInlineCanvasCount}>
          {layout}
        </MessageInlineCanvasContext>
      </MessageBase>
    );
  };

  // An agent reply owns its Reply details dialog, which its header and menu open. Every message
  // renders through the controls, so a streaming reply whose run details arrive with a later
  // edit keeps its row and the state inside it, such as an open tool-call list.
  return (
    <AiRunControls info={aiRunInfo} eventId={eventId} forwardedRef={baseRef}>
      {renderBody}
    </AiRunControls>
  );
}

/** A state or membership row shares its identity, highlight and slots with a message. */
export type EventProps = Pick<
  MessageProps,
  'room' | 'mEvent' | 'highlight' | 'children' | 'data-message-id' | 'ref'
> & {
  messageSpacing: MessageSpacing;
};

const ROOM_STATE_ICONS: Record<string, IconSrc> = {
  'm.room.name': Icons.Hash,
  'm.room.topic': Icons.Text,
  'm.room.avatar': Icons.Photo,
};

/**
 * A state row's icon and line, the icon in the column the membership rows keep theirs. A line
 * with a `title` (a new name or topic) stays on one line, its quoted value cut with an ellipsis,
 * and shows the whole value on hover.
 */
function StateLine({
  icon,
  title,
  children,
}: {
  icon: IconSrc;
  title?: string;
  children: ReactNode;
}) {
  return (
    <Box alignItems="Center" gap="200">
      <Icon size="100" src={icon} />
      <Text
        size="T300"
        priority="300"
        title={title}
        className={title === undefined ? undefined : stateCss.OneLine}
      >
        {children}
      </Text>
    </Box>
  );
}

/** The one-line text of a state event: membership changes, room name, topic, and avatar. */
function StateEventLine({ room, mEvent }: { room: Room; mEvent: MatrixEvent }) {
  const parseMemberEvent = useMemberEventParser();
  const type = mEvent.getType();
  if (type === 'm.room.member') {
    const parsed = parseMemberEvent(mEvent, room);
    return <StateLine icon={parsed.icon}>{parsed.body}</StateLine>;
  }
  const icon = ROOM_STATE_ICONS[type];
  const change = describeRoomStateChange(mEvent);
  if (!icon || !change) return null;
  const senderId = mEvent.getSender() ?? '';
  const sender = getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
  return (
    <StateLine icon={icon} title={change.value}>
      <RoomStateSentence change={change} sender={sender} />
    </StateLine>
  );
}

/** A state or membership event: a single compact line without a sender header. */
export function Event({
  room,
  mEvent,
  highlight,
  messageSpacing,
  children,
  ref,
  ...props
}: EventProps) {
  return (
    <MessageBase
      ref={ref}
      className={css.MessageBase}
      highlight={highlight}
      autoCollapse
      space={messageSpacing}
      {...props}
    >
      {children ?? <StateEventLine room={room} mEvent={mEvent} />}
    </MessageBase>
  );
}
