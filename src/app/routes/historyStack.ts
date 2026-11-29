import { useEffect } from 'react';
import { useLocation, useNavigationType, type NavigationType, type Path } from 'react-router-dom';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isRecord } from '../lib/isRecord';
import { decodeRouteParam, isRoomIdOrAliasSegment, matchesIndexPath } from './pathUtils';
import { ACTIVITY_PATH, DIRECT_PATH, HOME_PATH, THREADS_PATH } from './paths';
import { getRoomThreadExitTargetFromHistoryState } from './roomNavigateState';

/** A page of this tab's history: its path and its query. */
export type HistoryPage = { pathname: string; search: string };

/** An entry, with the account active when it was shown. */
type HistoryEntry = HistoryPage & {
  key: string;
  hash: string;
  sessionId?: string;
  returnToOrigin?: boolean;
};

/** The entries of this tab's history the app has shown, and which one is current. */
export type HistoryStack = { entries: HistoryEntry[]; index: number };

export const emptyHistoryStack: HistoryStack = { entries: [], index: -1 };

/**
 * The navigation state of a page opened from outside the app, such as by a tapped push: what was
 * on screen before is only where the app was left, so the page's back buttons lead to its own
 * parents instead (a thread's room), as they do after a reload.
 */
export const OPENED_FROM_OUTSIDE_STATE = { openedFromOutside: true } as const;

/**
 * The navigation state of a room page the app's Back put in its thread's place (where it does not
 * step back in history: the iOS app): a return to the room as it was left, not a new visit.
 */
export const RETURN_TO_ROOM_STATE = { returnedToRoom: true } as const;

export const isReturnToRoom = (state: unknown): boolean =>
  isRecord(state) && state.returnedToRoom === true;

const isOpenedFromOutside = (state: unknown): boolean =>
  isRecord(state) && state.openedFromOutside === true;

/**
 * The stack after the router moved to `entry` by `action`, which `openedFromOutside` says came
 * from outside the app.
 */
export const advanceHistoryStack = (
  stack: HistoryStack,
  entry: HistoryEntry,
  action: NavigationType | `${NavigationType}`,
  openedFromOutside = false
): HistoryStack => {
  // Neither the pages of another account nor the ones the app was left on are where a page was
  // opened from.
  const shown = stack.entries[stack.index];
  if (action !== 'POP' && (openedFromOutside || (shown && shown.sessionId !== entry.sessionId))) {
    return { entries: [entry], index: 0 };
  }
  if (action === 'PUSH') {
    const entries = [...stack.entries.slice(0, stack.index + 1), entry];
    return { entries, index: entries.length - 1 };
  }
  if (action === 'REPLACE' && stack.index >= 0) {
    const entries = [...stack.entries];
    entries[stack.index] = entry;
    return { entries, index: stack.index };
  }
  // A back or forward step to an entry the app has seen; anything else (the first load, a
  // reload, a step past what this page knows) starts over from here.
  const index = stack.entries.findIndex(({ key }) => key === entry.key);
  if (action === 'POP' && index >= 0) return { entries: stack.entries, index };
  return { entries: [entry], index: 0 };
};

let current = emptyHistoryStack;

/**
 * Keeps the stack up to date, with the account `sessionId` names as the one that shows each page;
 * mounted once, around every signed-in page.
 */
export const useHistoryStackRecorder = (sessionId: string | undefined): void => {
  const { key, pathname, search, hash, state } = useLocation();
  const action = useNavigationType();
  const openedFromOutside = isOpenedFromOutside(state);
  const returnToOrigin =
    getRoomThreadExitTargetFromHistoryState({ usr: state })?.returnToOrigin === true;
  // Read as a page is shown, not recorded on a change of its own: a switch of accounts also
  // moves to the new account's page, which is the first one it shows.
  const sessionRef = useLatestRef(sessionId);
  useEffect(() => {
    const entry: HistoryEntry = {
      key,
      pathname,
      search,
      hash,
      sessionId: sessionRef.current,
      ...(returnToOrigin ? { returnToOrigin: true } : {}),
    };
    current = advanceHistoryStack(current, entry, action, openedFromOutside);
  }, [key, pathname, search, hash, action, openedFromOutside, returnToOrigin, sessionRef]);
};

/**
 * The page on screen as the router has it (inside the base path, or after `#`), once the app has
 * shown one; also for a caller whose own page is gone.
 */
export const currentHistoryLocation = (): Path | undefined => current.entries[current.index];

/** The pathname of the history entry before the current one, when the app has shown it. */
export const previousHistoryPathname = (): string | undefined =>
  current.entries[current.index - 1]?.pathname;

/** Where a page that is left by stepping back in history leads, and how many steps back that is. */
export type HistoryOrigin = { steps: number; path: string; returnToOrigin?: boolean };

/**
 * The newest entry of `stack` before the current one that `isElsewhere` accepts: the page a room or
 * thread was opened from, passing over the entries of the room or thread itself. Undefined when
 * the app has not shown one, such as after a reload or for a page opened from outside.
 */
export const findHistoryOrigin = (
  stack: HistoryStack,
  isElsewhere: (page: HistoryPage) => boolean
): HistoryOrigin | undefined => {
  for (let index = stack.index - 1; index >= 0; index -= 1) {
    const entry = stack.entries[index];
    if (entry && isElsewhere(entry)) {
      return {
        steps: stack.index - index,
        path: `${entry.pathname}${entry.search}`,
        ...(stack.entries[index + 1]?.returnToOrigin ? { returnToOrigin: true } : {}),
      };
    }
  }
  return undefined;
};

/** `findHistoryOrigin` in this tab's history. */
export const previousHistoryOrigin = (
  isElsewhere: (page: HistoryPage) => boolean
): HistoryOrigin | undefined => findHistoryOrigin(current, isElsewhere);

/** The sections that show a room as `/<section>/<room>`. */
const ROOM_SECTIONS = [HOME_PATH, DIRECT_PATH, ACTIVITY_PATH, THREADS_PATH];

/**
 * The rooms a page's route names: a room in Home, Direct, Activity or Threads (`/home/<room>`), and
 * a space with a room open in it (`/<space>/<room>`) or one of the space's own pages
 * (`/<space>/lobby/`). No other route names one, such as a plugin's page about a room
 * (`/p/<plugin>/rooms/<room>`).
 */
const routeRooms = (pathname: string): string[] => {
  const [section = '', room = ''] = pathname.split('/').slice(1, 3).map(decodeRouteParam);
  if (ROOM_SECTIONS.includes(`/${section}/`)) return [room];
  // A space's routes start with its ID or alias, whose sigil no other section's name has.
  return /^[!#]/.test(section) ? [section, room] : [];
};

/**
 * Whether a page shows the room: its route names it by one of `addresses` (its ID or an alias), as a
 * room's own page, an event in it, its threads and a space's own pages do. `threadIds` narrows it
 * to those threads.
 */
export const showsRoom = (page: HistoryPage, addresses: string[], threadIds?: string[]): boolean =>
  routeRooms(page.pathname).some((address) => addresses.includes(address)) &&
  (!threadIds || threadIds.includes(new URLSearchParams(page.search).get('threadId') ?? ''));

/** A top-level All Threads overview, not a room or event opened from it. */
export const isAllThreadsPage = (page: HistoryPage): boolean =>
  matchesIndexPath(page.pathname, HOME_PATH) || matchesIndexPath(page.pathname, THREADS_PATH);

/** Whether a page is a space's All threads overview (`/<space>/threads/`). */
export const isSpaceThreadsPage = (page: HistoryPage): boolean => {
  const segments = page.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  const [space = '', section] = segments;
  return (
    segments.length === 2 && isRoomIdOrAliasSegment(space) && section?.toLowerCase() === 'threads'
  );
};

export const isThreadOverviewPage = (page: HistoryPage): boolean =>
  isAllThreadsPage(page) || isSpaceThreadsPage(page);

/**
 * `historyState` (the browser's, which holds the router's navigation state as `usr`) of the entry
 * of `page`, marked as `RETURN_TO_ROOM_STATE`, when a step back to that page from a thread of the
 * room could open the thread again: it shows the room (by its ID, which a shown address has in an
 * alias's place) at an event, with no thread open and no `focusEvent`, and has no mark yet.
 */
export const returnToRoomState = (page: HistoryPage, roomId: string, historyState: unknown) => {
  const state = isRecord(historyState) ? historyState : {};
  const atEvent = showsRoom(page, [roomId], ['']) && !!page.pathname.split('/')[3];
  const inRoom = new URLSearchParams(page.search).get('focusEvent') === '1';
  if (!atEvent || inRoom || isReturnToRoom(state.usr)) return undefined;
  return { ...state, usr: { ...(isRecord(state.usr) ? state.usr : {}), ...RETURN_TO_ROOM_STATE } };
};

/**
 * The event a room page asks to focus in the room (`/<section-or-space>/<room>/<event>?focusEvent=1`),
 * or `undefined` when the page does not name a focused room event.
 */
export const roomFocusEventOf = (page: HistoryPage): string | undefined => {
  if (new URLSearchParams(page.search).get('focusEvent') !== '1') return undefined;
  const eventId = decodeRouteParam(page.pathname.split('/')[3] ?? '');
  return eventId || undefined;
};

/** The page an app path (`<pathname><search>`) opens, such as a path recorded earlier. */
export const historyPageOf = (path: string): HistoryPage => {
  const { pathname, search } = new URL(path, 'https://app.invalid');
  return { pathname, search };
};
