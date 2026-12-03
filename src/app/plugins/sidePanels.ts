import { type ComponentType, createContext, useContext, useMemo } from 'react';
import type { IconSrc } from 'folds';
import { atom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { ClientConfig } from '../config/useClientConfig';
import { isRecord } from '../lib/isRecord';
import { PLACEMENTS, type HeaderAction } from './headerActions';
import { isPluginEnabled } from './pluginDeploymentConfig';
import { pluginNamespace } from './pluginTranslations';
import type { RegisteredPlugin } from './registry';

/** The placements a plugin may give a side panel's toggle: a header action's, `row` and `none`. */
const PANEL_PLACEMENTS: readonly unknown[] = [...PLACEMENTS, 'row', 'none'];

/**
 * A panel a plugin adds beside a room. It is one of the room's side panels: one shows at a time,
 * and opening one closes the others (src/app/ui/panels/roomPanels.ts).
 */
export type SidePanel = {
  /** Names it among its plugin's panels. */
  id: string;
  /**
   * Its title, and the name of its toggle in the room header, which shows and hides it: a key of the
   * plugin's strings (`translations`), shown in the app's language, or any other text, shown as given.
   */
  label: string;
  /** Its toggle's icon, as folds draws one, such as `Icons.Star`; a bulb by default. */
  icon?: IconSrc;
  /**
   * Where its toggle shows: `row` in the header's row on every screen, phones included; `auto` in
   * the header's row, except on phones, where it goes in the room menu; `menu`, the default, always
   * in the room menu; `none` leaves out the header button, the room menu entry and the command
   * palette entry, for panels opened only from code (such as {@link useRoomSidePanel}, message links
   * or thread header slots). The toggle is pressed while the room shows the panel, not folded to its
   * tab; folded, choosing it unfolds the panel.
   */
  placement?: HeaderAction['placement'] | 'row' | 'none';
  /**
   * What it shows, for the room it is open in. `request` is what the plugin's code asked it to show
   * when it last opened it ({@link useRoomSidePanel}), or undefined after its toggle opened it.
   */
  Component: ComponentType<{ roomId: string; request?: unknown }>;
  /**
   * Whether the signed-in account keeps it open, with its request, in each room it opened in,
   * across reloads and room switches, until it closes there (its Close, its toggle, another
   * panel) or the account's last login leaves this browser.
   */
  remember?: boolean;
  /**
   * Whether it may take the members list's place, which then closes as when the person opens the
   * panel: as it opens again when its room shows, with `remember` (the list over the page never keeps
   * it closed), and as `openBesideThread` ({@link useRoomSidePanel}) opens it. Without it, the list
   * keeps it closed then.
   */
  opensOverMembers?: true;
  /**
   * `own`: its `Component` draws its own frame, such as a card with its own Fill and Hide, and the
   * room draws none: no title, Close, splitter or folded edge tab. The component reads and sets its
   * layout with `usePanelFrame`, on phones too; folded, it covers nothing, there either. Over a
   * phone's conversation it hides the room header and the panel's toggle with it, so the component
   * offers a way out of its own: Hide, or a Close that calls `close` of {@link useRoomSidePanel}.
   */
  frame?: 'own';
  /**
   * `own`: its `Component` renders its own title row and Close (which calls `close` of
   * {@link useRoomSidePanel}), and the room draws no title row above it. Unlike `frame: 'own'`, the
   * room still keeps its box: the splitter, the remembered width, the folded edge tab on desktop,
   * and the phone cover. Unless `frameControls: 'own'` is also set, the room keeps its 40 px open
   * frame strip (Fill, Fold) beside the conversation so existing `title: 'own'` panels do not lose
   * frame controls. While its code loads and after it failed, the room draws the title row with
   * Close, so it can always be closed. With `frame: 'own'` too, `frame` wins.
   */
  title?: 'own';
  /**
   * `own`: with `title: 'own'`, tells the room that `Component` renders Fill and Fold via
   * `usePanelFrame()` inside its own header, so the room omits the 40 px open frame strip while
   * keeping the folded edge tab, splitter, remembered width, and phone cover. Ignored without
   * `title: 'own'` or when `frame: 'own'` is set.
   */
  frameControls?: 'own';
};

/** Whether a plugin's contribution is a side panel; the build does not type-check plugins. */
export const isSidePanel = (value: unknown): value is SidePanel =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  value.id !== '' &&
  typeof value.label === 'string' &&
  (typeof value.Component === 'function' || isRecord(value.Component)) &&
  (value.icon === undefined || typeof value.icon === 'function') &&
  (value.placement === undefined || PANEL_PLACEMENTS.includes(value.placement)) &&
  (value.opensOverMembers === undefined || value.opensOverMembers === true) &&
  (value.frame === undefined || value.frame === 'own') &&
  (value.title === undefined || value.title === 'own') &&
  (value.frameControls === undefined || value.frameControls === 'own');

/** A plugin's side panel in a room: `id` is `<plugin id>/<panel id>`, `tag` names its plugin. */
export type RoomSidePanel = SidePanel & { tag: string };

/**
 * The side panels of the plugins config.json leaves on, in build order, with their labels in the
 * app's language: a new list when the language changes and once a plugin's strings arrive, else
 * the same one.
 */
export const usePluginSidePanels = (
  plugins: readonly RegisteredPlugin[],
  config: ClientConfig | undefined
): RoomSidePanel[] => {
  const enabled = useMemo(
    () =>
      plugins.filter(
        (plugin) => plugin.sidePanels.length > 0 && isPluginEnabled(config, plugin.id)
      ),
    [config, plugins]
  );
  // A new `t` with each change of language and each plugin's strings that arrive.
  const { t, i18n } = useTranslation(enabled.map(({ id }) => pluginNamespace(id)) as never);
  return useMemo(() => {
    // The app's typed keys and namespaces cover its own catalog only.
    const translate = t as unknown as (key: string, options: never) => unknown;
    return enabled.flatMap(({ id, tag, sidePanels }) => {
      // Only the plugin's own strings: a label's `:` names no other namespace, and a group of
      // strings comes back as such.
      const options = { ns: pluginNamespace(id), nsSeparator: false, returnObjects: true } as never;
      return sidePanels.map((panel) => {
        // Looked up first, as i18next would read a label that is no key as a template (`$t(…)`).
        const text = i18n.exists(panel.label, options) && translate(panel.label, options);
        return {
          ...panel,
          id: `${id}/${panel.id}`,
          tag,
          label: typeof text === 'string' ? text : panel.label,
        };
      });
    });
  }, [enabled, i18n, t]);
};

/** A one-shot panel request handed from SDK navigation to the destination room. */
export type PendingPluginPanel = {
  roomId: string;
  threadId?: string;
  id: string;
  request?: unknown;
};
export const pendingPluginPanelAtom = atom<PendingPluginPanel | undefined>(undefined);

/** What the open room lets plugin code do with its plugins' panels, and the thread it shows. */
export type PluginPanelControls = {
  /** The id of the panel the room shows. */
  shown: string | undefined;
  /** The thread the room shows, as the client SDK's `useShownThread` gives it. */
  thread: string | undefined;
  /** Opens a plugin's panel by its rule and hands it `request`; nothing for an unknown panel. */
  open: (id: string, request: unknown) => void;
  /** Opens a plugin's panel beside the thread `threadId`, as {@link RoomSidePanelControl} says. */
  openBesideThread: (id: string, threadId: string, request: unknown) => void;
  /** Closes a plugin's panel if the room shows it. */
  close: (id: string) => void;
  /**
   * Whether the room shows the plugin's panel `id` with `request`, compared as JSON, beside the
   * conversation or filling the room; folded to a tab it does not count. It keeps its identity
   * while the room shows.
   */
  showsRequest: (id: string, request: unknown) => boolean;
};

/** Given by the room's page (src/app/room/Room.tsx) to what it renders. */
export const PluginPanelControlsContext = createContext<PluginPanelControls | undefined>(undefined);

/** A plugin's side panel in the open room, for the plugin's code. */
export type RoomSidePanelControl = {
  /** Whether the room shows it (beside the conversation, across the room or folded to a tab). */
  isOpen: boolean;
  /**
   * Opens it as its toggle does, taking the side panel from any other, or keeps it open, and
   * hands its `Component` `request`. A panel that `remember`s keeps the request as JSON in this
   * browser, so the request should hold only what the panel needs to open again, never secrets or
   * message text. `open` keeps its identity while the room shows. Call it in answer to something
   * the person does, such as a click, never as a component mounts: the conversation's components
   * mount again whenever it shows another thread or view. To open as one mounts, see
   * `openBesideThread`.
   */
  open: (request?: unknown) => void;
  /**
   * Opens it beside the thread `threadId` with `request`, as a renderer of that thread's root
   * message may ask from an effect that depends on it: it takes a new identity whenever the room
   * shows another thread or its own timeline, so the effect asks again then, also in a card that
   * stays mounted as its thread opens. Only the first call since the room began to show that thread
   * counts, so a component that mounts again does not open a panel the person closed; once another
   * thread or the room's own timeline has shown, the thread's next call counts again. That call
   * does something only while the room shows that thread and not on a phone: it opens the panel
   * when no other side panel shows, or only the members list and the panel has `opensOverMembers`,
   * and when the panel itself shows, it hands it `request` and leaves it folded or filling the room.
   * Otherwise it does nothing.
   */
  openBesideThread: (threadId: string, request?: unknown) => void;
  /** Closes it, if the room shows it; it keeps its identity as `open` does. */
  close: () => void;
};

/**
 * The side panel `panelId` of plugin `pluginId` in the room open where this renders, such as a
 * message renderer's card in the room's timeline; undefined outside a room's page (the search
 * page).
 */
export const useRoomSidePanel = (
  pluginId: string,
  panelId: string
): RoomSidePanelControl | undefined => {
  const controls = useContext(PluginPanelControlsContext);
  const id = `${pluginId}/${panelId}`;
  const roomOpen = controls?.open;
  const roomOpenBeside = controls?.openBesideThread;
  const roomClose = controls?.close;
  const actions = useMemo(
    () =>
      roomOpen &&
      roomClose && {
        open: (request?: unknown) => roomOpen(id, request),
        close: () => roomClose(id),
      },
    [id, roomClose, roomOpen]
  );
  // Its own memo: it changes with each thread the room shows, `open` and `close` do not.
  const openBesideThread = useMemo(
    () =>
      roomOpenBeside &&
      ((threadId: string, request?: unknown) => roomOpenBeside(id, threadId, request)),
    [id, roomOpenBeside]
  );
  const isOpen = controls?.shown === id;
  return useMemo(
    () => actions && openBesideThread && { ...actions, openBesideThread, isOpen },
    [actions, isOpen, openBesideThread]
  );
};
