import { expect, it } from 'vitest';
import {
  accountStorageKeyPrefixes,
  accountStorageKeys,
  ignoredThreadsPendingStorageKey,
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  pluginPanelWidthStorageKey,
  sidebarFoldsPendingStorageKey,
  savedThreadViewsPendingStorageKey,
} from './accountStorageKeys';

// Browsers keep what earlier versions wrote under these names; a change would lose it.
it('builds the keys under the names the app has always used', () => {
  expect(accountStorageKeys('@alice:example.org')).toEqual([
    'mindroom.sidebar.spaceOrder:@alice:example.org',
    'mindroom.pageNav.desktopCollapsed:@alice:example.org',
    'mindroom_welcome_setup_first_seen_at::@alice:example.org',
    'mindroom.recoveryPrompt.snoozedUntil:@alice:example.org',
    'mindroom.pageNav.width:@alice:example.org',
    'mindroom.members.width:@alice:example.org',
    'mindroom.canvas.width:@alice:example.org',
    'mindroom.call.width:@alice:example.org',
    'mindroom.computer.width:@alice:example.org',
    'mindroom.callTranscript.width:@alice:example.org',
    'mindroom.subagents.width:@alice:example.org',
    'mindroom.workflowRun.width:@alice:example.org',
    'mindroom.secondThread:@alice:example.org',
    'mindroom.secondThread.width:@alice:example.org',
    'mindroom_client_model_catalogs::@alice:example.org',
    'mindroom_client_command_catalogs::@alice:example.org',
    'mindroom.computerService:@alice:example.org',
    'mindroom.dictation.availability:@alice:example.org',
    'mindroom.home.expandedDirectSections:@alice:example.org',
    'mindroom.savedThreadViews:@alice:example.org',
    'savedThreadViewsCache:@alice:example.org',
    'sidebarFoldsCache:@alice:example.org',
    'ignoredThreadsCache:@alice:example.org',
  ]);
  expect(pluginPanelWidthStorageKey('@alice:example.org', 'notes/list')).toBe(
    'mindroom.panel.width:@alice:example.org:notes/list'
  );
  expect(accountStorageKeyPrefixes('@alice:example.org')).toEqual([
    'mindroom.panel.width:@alice:example.org:',
    'roamingSettingsPending:@alice:example.org:',
    'sidebarFoldsPending:@alice:example.org:',
    'ignoredThreadsPending:@alice:example.org:',
    'savedThreadViewsPending:@alice:example.org:',
  ]);
  expect(ignoredThreadsPendingStorageKey('@alice:example.org:8448', 'DEVICE')).toBe(
    'ignoredThreadsPending:@alice:example.org:8448:DEVICE'
  );
  expect(savedThreadViewsPendingStorageKey('@alice:example.org:8448', 'DEVICE')).toBe(
    'savedThreadViewsPending:@alice:example.org:8448:DEVICE'
  );
  expect(sidebarFoldsPendingStorageKey('@alice:example.org:8448', 'DEVICE')).toBe(
    'sidebarFoldsPending:@alice:example.org:8448:DEVICE'
  );
  expect(legacyClosedNavCategoriesStorageKey('@alice:example.org')).toBe(
    'closedNavCategories@alice:example.org'
  );
  expect(legacyInitializedNavCategoriesStorageKey('@alice:example.org')).toBe(
    'initializedNavCategories@alice:example.org'
  );
});
