// `@mindroom/client-sdk/room`, the client SDK's subpath for rooms and threads (docs/client-plugins.md
// "room"): it opens them, links to them, names the thread a room's page shows, creates
// sub-rooms and names the rooms a room is a sub-room of, shows a person's profile card in a room,
// names the floating one that is open and closes it, and shows a thread, or a room's threads as a
// board by state, on a plugin's own surface.
// Like `/core` it only grows, and each addition raises CLIENT_PLUGIN_API_VERSION in
// scripts/client-plugins.mjs.
import { createElement, lazy, Suspense, useCallback, useContext, useMemo } from 'react';
import { useHref } from 'react-router-dom';
import type { Position, RectCords } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { getClientConfig } from '../app/config/useClientConfig';
import {
  getPendingPinnedEventIds,
  getPinnedEventIds,
} from '../app/event-store/threads/threadPinning';
import { useThreadSummaryStateMap } from '../app/event-store/threads/threadSummaryState';
import {
  aggregateThreadTagEvents,
  isThreadResolved,
  MINDROOM_THREAD_TAGS_EVENT,
} from '../app/event-store/threads/threadTags';
import { useMatrixClient } from '../app/matrix/hooks/useMatrixClient';
import { getStateEvent } from '../app/matrix/room';
import { useActiveSession } from '../app/matrix/session/useSessionStore';
import { StateEvent } from '../app/matrix/types/room';
import { useRoomNavigate as useAppRoomNavigate } from '../app/navigation/useRoomNavigate';
import { UserRoomProfile } from '../app/members/profile/UserRoomProfile';
import {
  useCloseUserRoomProfile,
  useOpenUserRoomProfile,
  useUserRoomProfileState,
} from '../app/navigation/useUserRoomProfileState';
import { PluginPanelControlsContext } from '../app/plugins/sidePanels';
import { withSearchParam } from '../app/routes/pathUtils';
import { createSubRoom as createAppSubRoom } from '../app/rooms/create/createSubRoom';
import type { ThreadBoardProps } from '../app/threads/board/ThreadBoard';
import { useThreadTitle as useAppThreadTitle } from '../app/threads/fork/ThreadForkDivider';
import {
  getPendingThreadTagRootIds,
  withPendingThreadTags,
} from '../app/threads/tags/threadTagPending';

export { getParentRooms, offersSubRooms, useParentRooms } from '../app/matrix/state/subRooms';

/** Where in the room `navigateRoom` and `navigateRoomThread` open it, and how. */
type RoomNavigateOptions = {
  /** The event to open it at, scrolled to and marked, as the app's own message links open one. */
  eventId?: string;
  /** Replaces the current history entry instead of adding one, so Back skips the page it leaves. */
  replace?: boolean;
};

/**
 * What `useRoomNavigate` gives. Each function also has a call without options, so it fits a callback
 * type that passes more arguments.
 */
export type RoomNavigate = {
  /** Opens the room `roomId` where the app opens it: in its space, in Direct, or in Home. */
  navigateRoom: {
    (roomId: string): void;
    (roomId: string, options?: RoomNavigateOptions): void;
  };
  /**
   * Opens the thread `threadId` (its root's event ID) of the room; its back button leads to the
   * room. Opened from the room's own page, it steps back to it; from any other page, the room
   * takes the thread's place in the history, so the browser's back then returns to that page (or,
   * with `replace`, to the page before it). It opens where the app's own thread links open it: in
   * the room page's thread column, beside the room's messages once the person chose that on this
   * device and the page has room for both, else filling the page.
   */
  navigateRoomThread: {
    (roomId: string, threadId: string): void;
    (roomId: string, threadId: string, options?: RoomNavigateOptions): void;
  };
};

/**
 * The app's event ID and router options for `options`. Only an `eventId` and `replace: true` count,
 * so a callback's extra arguments (an index, a name, a click event) still open the room itself.
 */
const appArguments = (options: RoomNavigateOptions | undefined) => {
  const { eventId, replace } = options ?? {};
  return [eventId, { replace: replace === true }] as const;
};

/** Opens rooms and threads, as the app's own room list and thread links do. */
export const useRoomNavigate = (): RoomNavigate => {
  const { navigateRoom, navigateRoomThread } = useAppRoomNavigate();
  return useMemo(
    () => ({
      navigateRoom: (roomId: string, options?: RoomNavigateOptions) =>
        navigateRoom(roomId, ...appArguments(options)),
      navigateRoomThread: (roomId: string, threadId: string, options?: RoomNavigateOptions) =>
        navigateRoomThread(roomId, threadId, ...appArguments(options)),
    }),
    [navigateRoom, navigateRoomThread]
  );
};

/**
 * The `href` of the room `roomId`, or of its thread `threadId`, where `useRoomNavigate` opens it,
 * with the base path the app is served under, or after `#` with the hash router.
 */
export const useRoomHref = (roomId: string, threadId?: string): string =>
  useHref(withSearchParam(useAppRoomNavigate().roomPath(roomId), { threadId }));

/**
 * The root event ID of the thread the room's page shows, also when its address names a reply in
 * the thread, and also while it shows beside the room's messages: the ID `openBesideThread` of
 * `useRoomSidePanel` takes. Undefined while the page shows only the room's own timeline, until the
 * room has the event the address names, while the server has not confirmed the root (a new
 * thread's first message, still sending), and outside a room's page (the search page). It renders
 * again when the room shows another thread.
 */
export const useShownThread = (): string | undefined =>
  useContext(PluginPanelControlsContext)?.thread;

/** A thread's AI summary, root message preview, or fallback, as Chat names it. */
export const useThreadTitle = (room: Room, threadId: string): string => {
  const sessionId = useActiveSession()?.sessionId;
  const summaryMap = useThreadSummaryStateMap({ roomId: room.roomId, sessionId });
  return useAppThreadTitle(room, threadId, undefined, summaryMap.get(threadId));
};

/** Reads resolved root IDs once, including this client's pending changes. Pinned threads are open. */
export const getResolvedThreadIds = (room: Room): ReadonlySet<string> => {
  const tags = aggregateThreadTagEvents(
    room.currentState.getStateEvents(MINDROOM_THREAD_TAGS_EVENT)
  );
  const pinned = new Set(
    getPendingPinnedEventIds(room) ??
      getPinnedEventIds(getStateEvent(room, StateEvent.RoomPinnedEvents)?.getContent())
  );
  const roots = new Set([...tags.keys(), ...getPendingThreadTagRootIds(room.roomId)]);
  const resolved = new Set<string>();
  for (const id of roots) {
    const content = withPendingThreadTags(room.roomId, id, tags.get(id) ?? { tags: {} });
    if (isThreadResolved(content, pinned.has(id))) resolved.add(id);
  }
  return resolved;
};

/**
 * Creates a sub-room of `parent` called `name`, as the room menu's New Sub-room does, and resolves
 * to its room ID: listed under `parent`, open only to its members, and encrypted and federated as
 * the deployment's config.json (`createRoom`) says when it is called. It refuses, creating nothing,
 * a blank name, a parent where the signed-in user may not list rooms, and a call while the app
 * provides no configuration. When the homeserver then refuses to list the new room under
 * `parent`, it leaves and forgets the room, if the homeserver lets it, and rejects with that
 * refusal. It takes spaces and direct chats too, where the room menu offers no New Sub-room
 * (`offersSubRooms`). It resolves once the server has created the room, before sync has it, and
 * does not open it; `useRoomNavigate` does.
 */
export const createSubRoom = async (parent: Room, { name }: { name: string }): Promise<string> => {
  const config = getClientConfig();
  if (!config) throw new Error('createSubRoom ran before the app provided its configuration');
  return createAppSubRoom(parent, name, config.createRoom);
};

/**
 * Opens the profile card of the person `userId` in the room `roomId`, floating at `anchor` (an
 * element's `getBoundingClientRect()`) on its `side`, below it unless given, as a mention pill opens
 * it. Escape or a click outside closes it. For a room the client does not have it opens nothing, not
 * even once sync brings the room, where the card would pop up at a stale anchor.
 */
export const useOpenUserProfile = () => {
  const client = useMatrixClient();
  const open = useOpenUserRoomProfile();
  return useCallback(
    (roomId: string, userId: string, anchor: RectCords, side?: Position) => {
      if (client.getRoom(roomId)) open(roomId, undefined, userId, anchor, side);
    },
    [client, open]
  );
};

/**
 * The floating profile card that is open, the one `useOpenUserProfile` opened or the app's own
 * mention pills, member rows and senders' names did: the room and the person it shows, or undefined
 * while none is open. It renders again when the card closes or shows another person or room. The
 * card closes on an Escape that reaches the document without `preventDefault`, so a plugin that
 * closes its own surface on Escape leaves it alone while a card is open.
 */
export const useShownUserProfile = (): { roomId: string; userId: string } | undefined => {
  const { roomId, userId } = useUserRoomProfileState() ?? {};
  return useMemo(
    () => (roomId !== undefined && userId !== undefined ? { roomId, userId } : undefined),
    [roomId, userId]
  );
};

/** Closes the floating profile card, if one is open; the function stays the same. */
export const useCloseUserProfile: () => () => void = useCloseUserRoomProfile;

/**
 * The profile card of the person `userId` in `room`, as the floating card shows it, for a plugin's
 * own surface; `onDone` runs when the card has done its job, such as before it opens the direct chat.
 * Like the floating card, it starts afresh for another room or person, so what one began there (a
 * ban and its reason) never goes to the next.
 */
export const UserProfileCard = (props: { room: Room; userId: string; onDone: () => void }) =>
  createElement(UserRoomProfile, { ...props, key: `${props.room.roomId}:${props.userId}` });

// Plugin entries load with the app, so the thread's timeline and composer load only once a
// `ThreadView` renders. A load that fails throws to the plugin's surface, as a side panel's own
// failure does.
const LazyThreadView = lazy(() =>
  import('../app/room/ThreadView').then((module) => ({ default: module.ThreadView }))
);

/**
 * The thread `threadId` (its root's event ID) of `room` as the room's page shows it, for a plugin's
 * own surface such as its side panel: the root and its replies with the app's message actions, and
 * under them, floating over the timeline's end, the thread's background jobs and tool approvals,
 * the typing notice, the composer while the signed-in account may post in the room (else why not)
 * and read receipts. It fills its parent, a flex column, and scrolls inside it; it shows nothing
 * while its code loads. It may show a thread of the room whose page is open, also the one that page
 * shows: its composer has a reply and staged files of its own, which go with it as it unmounts,
 * shares the thread's unsent text with the page's, and records voice messages into its thread (one
 * recorder is open in the app at a time, and a failed send comes back in a view of that thread).
 * Read receipts and notifications count the thread as seen while the view shows it, also while the
 * room's page is behind the panel, but not while its side panel is folded or under a phone's
 * navigation drawer. Its menus, and the profile card its rows open, take their Escape at the
 * document, after it bubbled through the plugin's elements; so a plugin that closes its surface on
 * Escape listens on the window, which only an Escape nothing took reaches (one that is not
 * `defaultPrevented`).
 */
export const ThreadView = (props: { room: Room; threadId: string }) =>
  createElement(Suspense, { fallback: null }, createElement(LazyThreadView, props));

const LazyThreadBoard = lazy(() =>
  import('../app/threads/board/ThreadBoard').then((module) => ({ default: module.ThreadBoard }))
);

/**
 * The threads of `room` as a board, for a plugin's own surface such as its side panel: a column per
 * state, Working (a reply streams, or a live background job names the thread), Later (snoozed, or
 * a schedule is pending), Open and Done (resolved), each thread in the first of those that applies,
 * in the order Working, Done, Later, Open. Its threads are the room's threads with at least one
 * reply, or one of the signed-in user's sending, as the app's thread index holds them, in any view
 * of the room and with or without its page open; a message nobody replied to is no card. Each shows
 * as its Compact card, with its actions, and a card opens its thread in the room's page, first
 * calling `onOpenThread` with the thread's root. A thread moves to its column as its state changes.
 * It fills its parent and scrolls inside it; it shows nothing while its code loads.
 */
export const ThreadBoard = (props: ThreadBoardProps) =>
  createElement(Suspense, { fallback: null }, createElement(LazyThreadBoard, props));
