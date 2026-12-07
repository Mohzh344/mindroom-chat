import { pendingRoamingSettingsKeyPrefix } from './roamingSettings';

/**
 * The localStorage keys the app keeps per account. The module that writes a key builds it here,
 * and signing out (`clearUserUiState`) removes the same keys, so each key is stated once.
 */

/** Retired per-device space order key; kept so sign-out still removes leftovers from earlier versions. */
const legacySpaceOrderStorageKey = (userId: string): string =>
  `mindroom.sidebar.spaceOrder:${userId}`;

/** The account's choice to collapse the page navigation (room list) panel. */
export const getDesktopPageNavCollapsedStorageKey = (userId: string): string =>
  `mindroom.pageNav.desktopCollapsed:${userId}`;

/** When the account first saw the Local MindRoom setup steps on the welcome page. */
export const getWelcomeSetupFirstSeenStorageKey = (userId: string): string =>
  `mindroom_welcome_setup_first_seen_at::${userId}`;

/** Until when the start prompt for the recovery password stays closed, after Not now. */
export const recoveryPromptSnoozeStorageKey = (userId: string): string =>
  `mindroom.recoveryPrompt.snoozedUntil:${userId}`;

/** The widths of the account's resizable panels. */
export const pageNavWidthStorageKey = (userId: string): string =>
  `mindroom.pageNav.width:${userId}`;
export const membersWidthStorageKey = (userId: string): string =>
  `mindroom.members.width:${userId}`;
export const canvasWidthStorageKey = (userId: string): string => `mindroom.canvas.width:${userId}`;
export const callWidthStorageKey = (userId: string): string => `mindroom.call.width:${userId}`;
export const computerWidthStorageKey = (userId: string): string =>
  `mindroom.computer.width:${userId}`;
export const callTranscriptWidthStorageKey = (userId: string): string =>
  `mindroom.callTranscript.width:${userId}`;
export const subagentsWidthStorageKey = (userId: string): string =>
  `mindroom.subagents.width:${userId}`;

export const workflowRunWidthStorageKey = (userId: string): string =>
  `mindroom.workflowRun.width:${userId}`;

/** The second thread shown beside the open one, by room (`{ [roomId]: threadId }`), and its width. */
export const secondThreadStorageKey = (userId: string): string => `mindroom.secondThread:${userId}`;
export const secondThreadWidthStorageKey = (userId: string): string =>
  `mindroom.secondThread.width:${userId}`;

/** The start of the width keys of the account's plugin side panels. */
export const pluginPanelWidthStorageKeyPrefix = (userId: string): string =>
  `mindroom.panel.width:${userId}:`;
export const pluginPanelWidthStorageKey = (userId: string, panelId: string): string =>
  `${pluginPanelWidthStorageKeyPrefix(userId)}${panelId}`;

/** Room model catalogs last reported to this Matrix user. */
export const modelCatalogStorageKey = (userId: string): string =>
  `mindroom_client_model_catalogs::${userId}`;

/** Room command catalogs last reported to this Matrix user. */
export const commandCatalogStorageKey = (userId: string): string =>
  `mindroom_client_command_catalogs::${userId}`;

/** The account's override for the MindRoom server used on this device. */
export const computerServiceStorageKey = (userId: string): string =>
  `mindroom.computerService:${userId}`;

/** Last known per-room streaming dictation availability (`{ [roomKey]: boolean }`). */
export const dictationAvailabilityStorageKey = (userId: string): string =>
  `mindroom.dictation.availability:${userId}`;

/** Which compact Home sidebar sections (Direct messages, Agents) are expanded via Show all. */
export const homeExpandedDirectSectionsStorageKey = (userId: string): string =>
  `mindroom.home.expandedDirectSections:${userId}`;

/** Original local-only saved views, cleared by the saved-view migration and sign-out. */
export const savedThreadViewsStorageKey = (userId: string): string =>
  `mindroom.savedThreadViews:${userId}`;

/** Last synced saved views and pending edits specific to a login. */
export const savedThreadViewsCacheStorageKey = (userId: string): string =>
  `savedThreadViewsCache:${userId}`;
export const SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX = 'savedThreadViewsPending:';
export const savedThreadViewsPendingStorageKeyPrefix = (userId: string): string =>
  `${SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX}${userId}:`;
export const savedThreadViewsPendingStorageKey = (userId: string, deviceId: string): string =>
  `${savedThreadViewsPendingStorageKeyPrefix(userId)}${deviceId}`;

/** Original sidebar fold keys, cleared by the sidebar fold migration and sign-out. */
export const legacyClosedNavCategoriesStorageKey = (userId: string): string =>
  `closedNavCategories${userId}`;
export const legacyInitializedNavCategoriesStorageKey = (userId: string): string =>
  `initializedNavCategories${userId}`;

/** The last synced sidebar folds, and pending edits specific to a login. */
export const sidebarFoldsCacheStorageKey = (userId: string): string =>
  `sidebarFoldsCache:${userId}`;
export const SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX = 'sidebarFoldsPending:';
export const sidebarFoldsPendingStorageKeyPrefix = (userId: string): string =>
  `${SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX}${userId}:`;
export const sidebarFoldsPendingStorageKey = (userId: string, deviceId: string): string =>
  `${sidebarFoldsPendingStorageKeyPrefix(userId)}${deviceId}`;

/** Last synced ignored threads and pending edits specific to a login. */
export const ignoredThreadsCacheStorageKey = (userId: string): string =>
  `ignoredThreadsCache:${userId}`;
export const IGNORED_THREADS_PENDING_STORAGE_KEY_PREFIX = 'ignoredThreadsPending:';
export const ignoredThreadsPendingStorageKeyPrefix = (userId: string): string =>
  `${IGNORED_THREADS_PENDING_STORAGE_KEY_PREFIX}${userId}:`;
export const ignoredThreadsPendingStorageKey = (userId: string, deviceId: string): string =>
  `${ignoredThreadsPendingStorageKeyPrefix(userId)}${deviceId}`;

/** The exact keys removed by generic account cleanup. */
export const accountStorageKeys = (userId: string): string[] => [
  legacySpaceOrderStorageKey(userId),
  getDesktopPageNavCollapsedStorageKey(userId),
  getWelcomeSetupFirstSeenStorageKey(userId),
  recoveryPromptSnoozeStorageKey(userId),
  pageNavWidthStorageKey(userId),
  membersWidthStorageKey(userId),
  canvasWidthStorageKey(userId),
  callWidthStorageKey(userId),
  computerWidthStorageKey(userId),
  callTranscriptWidthStorageKey(userId),
  subagentsWidthStorageKey(userId),
  workflowRunWidthStorageKey(userId),
  secondThreadStorageKey(userId),
  secondThreadWidthStorageKey(userId),
  modelCatalogStorageKey(userId),
  commandCatalogStorageKey(userId),
  computerServiceStorageKey(userId),
  dictationAvailabilityStorageKey(userId),
  homeExpandedDirectSectionsStorageKey(userId),
  savedThreadViewsStorageKey(userId),
  savedThreadViewsCacheStorageKey(userId),
  sidebarFoldsCacheStorageKey(userId),
  ignoredThreadsCacheStorageKey(userId),
];

/** The starts of the account's keys that hold one value per panel or device. */
export const accountStorageKeyPrefixes = (userId: string): string[] => [
  pluginPanelWidthStorageKeyPrefix(userId),
  pendingRoamingSettingsKeyPrefix(userId),
  sidebarFoldsPendingStorageKeyPrefix(userId),
  ignoredThreadsPendingStorageKeyPrefix(userId),
  savedThreadViewsPendingStorageKeyPrefix(userId),
];
