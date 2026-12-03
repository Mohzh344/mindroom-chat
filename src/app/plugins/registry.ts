import type { ComponentType, RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { isHeaderAction, type HeaderAction } from './headerActions';
import { isConversationCover, type ConversationCover } from './conversationCovers';
import type { MessageBodyFormatter } from './messageBodyFormatters';
import { isMessageLink, type MessageLink } from './messageLinks';
import type { MessageRenderer } from './messageRenderers';
import type { PluginPage } from './pluginPages';
import { pluginEntries, type PluginEntry } from './pluginEntries';
import { isSidePanel, type SidePanel } from './sidePanels';
import { isPluginRailTab, type PluginRailTab } from './railTabs';
import { isPluginRoomAction, type PluginRoomAction } from './roomActions';
import { isPluginSlashCommand, type PluginSlashCommand } from './slashCommands';
import { isThreadCardBadge, type ThreadCardBadge } from './threadCardBadges';
import { isThreadDetail, type ThreadDetail } from './threadDetails';
import { registerPluginTranslations, type PluginTranslations } from './pluginTranslations';

/**
 * A component shown under the room header, given the open room and the header's element (its row
 * and the slot), which it may read and listen on, never change; it renders there or nothing.
 */
export type RoomHeaderSlotComponent = ComponentType<{
  room: Room;
  headerRef: RefObject<HTMLElement | null>;
}>;

/**
 * A control in the open thread's banner, given the thread's room and the ID of its root, which the
 * server confirmed; it renders there, icon-sized, or nothing.
 */
export type ThreadHeaderSlotComponent = ComponentType<{ room: Room; threadId: string }>;

/** What the entry module of a client plugin exports by default: its contributions, by kind. */
export type ClientPlugin = {
  conversationCovers?: readonly ConversationCover[];
  messageRenderers?: readonly MessageRenderer[];
  messageBodyFormatters?: readonly MessageBodyFormatter[];
  pages?: readonly PluginPage[];
  railTabs?: readonly PluginRailTab[];
  /** Deletes what the plugin keeps for `userId` outside its storage (`pluginStorage.ts`). */
  forgetAccount?: (userId: string) => void | Promise<void>;
  roomHeaderSlot?: readonly RoomHeaderSlotComponent[];
  sidePanels?: readonly SidePanel[];
  headerActions?: readonly HeaderAction[];
  slashCommands?: readonly PluginSlashCommand[];
  roomActions?: readonly PluginRoomAction[];
  messageLinks?: readonly MessageLink[];
  threadCardBadges?: readonly ThreadCardBadge[];
  threadDetails?: readonly ThreadDetail[];
  threadHeaderSlot?: readonly ThreadHeaderSlotComponent[];
  translations?: PluginTranslations;
};

/** A plugin of this build; `tag` (`<id>@<version>`) names it in logs and error reports. */
export type RegisteredPlugin = {
  readonly id: string;
  readonly tag: string;
  readonly displayName: string;
  readonly description?: string;
  readonly defaultEnabled: boolean;
  readonly conversationCovers: readonly ConversationCover[];
  readonly messageRenderers: readonly MessageRenderer[];
  readonly messageBodyFormatters: readonly MessageBodyFormatter[];
  readonly pages: readonly PluginPage[];
  readonly railTabs: readonly PluginRailTab[];
  readonly forgetAccount?: ClientPlugin['forgetAccount'];
  readonly roomHeaderSlot: readonly RoomHeaderSlotComponent[];
  readonly sidePanels: readonly SidePanel[];
  readonly headerActions: readonly HeaderAction[];
  readonly slashCommands: readonly PluginSlashCommand[];
  readonly roomActions: readonly PluginRoomAction[];
  readonly messageLinks: readonly MessageLink[];
  readonly threadCardBadges: readonly ThreadCardBadge[];
  readonly threadDetails: readonly ThreadDetail[];
  readonly threadHeaderSlot: readonly ThreadHeaderSlotComponent[];
};

const optionalText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** Formats a kebab-case plugin ID into Title Case when no explicit display name is provided. */
const formatPluginId = (id: string): string =>
  id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

/** Checks unchecked plugin entries here so the registry does not import the formatter hook. */
export const isMessageBodyFormatter = (value: unknown): value is MessageBodyFormatter =>
  isRecord(value) && typeof value.format === 'function';

const registerRailTabs = (value: unknown): readonly PluginRailTab[] => {
  const tabs = new Map<string, PluginRailTab>();
  if (Array.isArray(value)) {
    for (const tab of value) {
      if (isPluginRailTab(tab) && !tabs.has(tab.id)) tabs.set(tab.id, Object.freeze({ ...tab }));
    }
  }
  return Object.freeze([...tabs.values()]);
};

const register = ({
  id,
  version,
  name,
  description,
  defaultEnabled,
  plugin,
}: PluginEntry): RegisteredPlugin => {
  const displayName = optionalText(name) ?? formatPluginId(id);
  const trimmedDescription = optionalText(description);
  const renderers = isRecord(plugin) ? plugin.messageRenderers : undefined;
  const formatters = isRecord(plugin) ? plugin.messageBodyFormatters : undefined;
  const pages = isRecord(plugin) ? plugin.pages : undefined;
  const tabs = isRecord(plugin) ? plugin.railTabs : undefined;
  const headerSlot = isRecord(plugin) ? plugin.roomHeaderSlot : undefined;
  const panels = isRecord(plugin) ? plugin.sidePanels : undefined;
  const actions = isRecord(plugin) ? plugin.headerActions : undefined;
  const covers = isRecord(plugin) ? plugin.conversationCovers : undefined;
  const commands = isRecord(plugin) ? plugin.slashCommands : undefined;
  const roomActions = isRecord(plugin) ? plugin.roomActions : undefined;
  const links = isRecord(plugin) ? plugin.messageLinks : undefined;
  const badges = isRecord(plugin) ? plugin.threadCardBadges : undefined;
  const details = isRecord(plugin) ? plugin.threadDetails : undefined;
  const threadSlot = isRecord(plugin) ? plugin.threadHeaderSlot : undefined;
  registerPluginTranslations(id, isRecord(plugin) ? plugin.translations : undefined);
  return Object.freeze({
    id,
    tag: `${id}@${version}`,
    displayName,
    ...(trimmedDescription !== undefined ? { description: trimmedDescription } : {}),
    defaultEnabled: defaultEnabled !== false,
    // The build does not type-check plugins: anything but a list of renderers counts as none.
    messageRenderers: Object.freeze(
      Array.isArray(renderers)
        ? renderers.filter((renderer) => isRecord(renderer) && typeof renderer.match === 'function')
        : []
    ),
    messageBodyFormatters: Object.freeze(
      Array.isArray(formatters) ? formatters.filter(isMessageBodyFormatter) : []
    ),
    pages: Object.freeze(
      Array.isArray(pages)
        ? pages.filter(
            (page) => isRecord(page) && typeof page.path === 'string' && !!page.Component
          )
        : []
    ),
    // Keep each mounted tab's hook fixed, even if the plugin mutates its contribution.
    railTabs: registerRailTabs(tabs),
    forgetAccount:
      isRecord(plugin) && typeof plugin.forgetAccount === 'function'
        ? (plugin.forgetAccount.bind(plugin) as ClientPlugin['forgetAccount'])
        : undefined,
    // Its slot renders each entry in a boundary, so one that is no component only fails there.
    roomHeaderSlot: Object.freeze(Array.isArray(headerSlot) ? [...headerSlot] : []),
    sidePanels: Object.freeze(Array.isArray(panels) ? panels.filter(isSidePanel) : []),
    headerActions: Object.freeze(Array.isArray(actions) ? actions.filter(isHeaderAction) : []),
    conversationCovers: Object.freeze(
      Array.isArray(covers) ? covers.filter(isConversationCover) : []
    ),
    slashCommands: Object.freeze(
      Array.isArray(commands) ? commands.filter(isPluginSlashCommand) : []
    ),
    roomActions: Object.freeze(
      Array.isArray(roomActions) ? roomActions.filter(isPluginRoomAction) : []
    ),
    messageLinks: Object.freeze(Array.isArray(links) ? links.filter(isMessageLink) : []),
    threadCardBadges: Object.freeze(Array.isArray(badges) ? badges.filter(isThreadCardBadge) : []),
    threadDetails: Object.freeze(Array.isArray(details) ? details.filter(isThreadDetail) : []),
    // As the room header slot's: its slot renders each entry in a boundary.
    threadHeaderSlot: Object.freeze(Array.isArray(threadSlot) ? [...threadSlot] : []),
  });
};

/** Whether the address of this page load turns every plugin off. */
const pluginsOff = (): boolean =>
  typeof window !== 'undefined' &&
  // A test's stand-in window may have no location.
  new URLSearchParams(window.location?.search).get('plugins') === 'off';

/**
 * The plugins of this build, in the order MINDROOM_CLIENT_PLUGINS lists them, built and frozen when
 * this module loads; none for a load whose address has `?plugins=off`. src/index.tsx loads it first,
 * so a redirect (to sign in, say) cannot drop that parameter before it is read.
 */
export const registeredPlugins: readonly RegisteredPlugin[] = Object.freeze(
  pluginsOff() ? [] : pluginEntries.map(register)
);
