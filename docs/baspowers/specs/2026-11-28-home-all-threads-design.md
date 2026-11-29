# Home All Threads, `/threads/` Replacement & Upgraded Filters Design

**Date:** 2026-11-28
**Branch:** `feat/home-all-threads`

## Intent & Problem

MindRoom Chat has a rich Space-scoped "All threads" view (`SpaceThreadsPage`), while `/home/` still renders `WelcomePage` (greeting + Ask field + a 4-row `HomeRecentThreads` preview) and `/threads/` renders the older narrow `ThreadsNav` + `ThreadsEmpty` column. Users need one app-wide All Threads view covering **every visible conversation room** (Spaces + sub-spaces, unspaced Rooms, human DMs, Agent DMs), live on `/home/` and replacing `/threads/`, paired with better cross-app filters and performance safe for 100–200+ rooms.

## Architecture

### 1. Unified Multi-Room Engine (`src/app/threads/all/`)
Generalize `SpaceThreadsPage` into a scope-parameterized engine (every file <450 lines, zero duplicated list/filter/composer logic):

```ts
export type AllThreadsScope =
  | { kind: 'all' }                 // scopeKey = 'all-threads'
  | { kind: 'space'; space: Room }; // scopeKey = space.roomId
```

- **Room catalog (`roomCatalog.ts`)**:
  - For `kind: 'all'`: source visible conversation rooms from `navigationRoomsAtom` (excludes archived & replaced rooms), filtering out Space rooms (`!isSpace(r)`) and non-conversation emoji rooms (`!isEmojiRoom(r)`). Covers all Space/sub-space rooms, unspaced rooms, human DMs, and Agent DMs.
  - Classify each room (`kind: 'room' | 'dm' | 'agent-dm'`) reusing `mDirectAtom` and `getOneToOneAgentPartnerId` (`sidebar/home/homeDirectSections.ts`).
  - Compute stable, catalog-wide `badgeLabel` on `ThreadRoomItem`:
    - `dm` -> `DM · <name>`
    - `agent-dm` -> `Agent · <name>`
    - `room` -> `<name>` when unique across the catalog, or `<Space> / <name>` when multiple rooms share the same name (falling back to alias/ID if paths still collide).
- **Shared hooks & view**:
  - `useAllThreadsRooms(scope, passive)`: generalizes `useSpaceThreadsRooms` with app-wide performance fixes (see §3).
  - `useAllThreadsController(scope, passive)`: filter atom (`roomThreadFilterAtomFamily(myUserId, scopeKey)`), debounced search, `useSnoozeNow`, quiet-clock timer, sort freeze, pins, preset/saved-view actions, navigation callbacks.
  - `AllThreadsView.tsx`: thin `<Page>` assembling `AllThreadsHeader` (with extracted `SpaceSwitcher`), optional inline `onboardingSlot`, `RoomThreadOverview`, `ActiveFilterChips`, `AllThreadsList` (splitting out `AllThreadCardRow.tsx`), and `AllThreadsComposer` (generalized `SpaceThreadComposer` with searchable destination menu when `eligibleRooms.length > 10` and safe destination resolution that never silently falls back to an excluded room).
  - `SpaceThreadsPage.tsx`: becomes a thin wrapper around `<ErrorBoundary><AllThreadsView scope={{ kind: 'space', space }} /></ErrorBoundary>`.

### 2. Routing, Home Fallback, `/threads/` Replacement & Mobile
- **`/home/` (`HOME_PATH`)**:
  - Keeps `<SectionPage navId="home" nav={<Home />}>`.
  - Replaces its `<Route index>` page with `<SectionIndex page={<HomeAllThreadsPage />} />`.
  - Add an **"All threads"** nav row at the top of `Home.tsx` above Rooms/Spaces (on desktop targets `/home/` highlighted via `useHomeIndexSelected()`; on phone targets `/threads/` so tapping it closes the phone drawer naturally).
  - **Anti-flash `WelcomePage` fallback**: `HomeAllThreadsPage` shows `<WelcomePage />` only when the account has never shown rooms/threads in this session, initial server sync/catch-up & thread-index bootstrap have completed, and there are zero visible conversation rooms (or zero threads with no active composer draft). While still loading on cold start, render `<AllThreadsView>` in loading state — zero flash.
  - **Inline onboarding nudges**: Extract `UnverifiedDeviceCard`, `KeyBackupNudge`, and compact `LocalMindroomSetup` (+ `useWelcomeSetupPrompt`) into a shared `HomeOnboardingNudges` component mounted once inline above the toolbar on `/home/` (never duplicated on Space pages).
- **`/threads/` (`THREADS_PATH`)**:
  - Replace `<SectionPage nav={<ThreadsNav />}>` with full-width `<PageMain><Outlet /></PageMain>`:
    - Index renders `<AllThreadsView scope={{ kind: 'all' }} />` (no `SectionIndex`, so mobile opens uncovered with `<PhoneBackButton to={HOME_PATH} />`).
    - `THREADS_ROOM_PATH` (`/threads/:roomIdOrAlias/:eventId?/`) continues rendering `<RoomPage />` so existing bookmarks, notifications, and Universal Links keep working.
  - Remove `onSelect={onPageNavSelect}` from `<ThreadsTab />` in `SidebarNav.tsx` (matching `CanvasesTab`/`UsageTab`).
  - Delete obsolete legacy files: `ThreadsNav.tsx` (+ `.css.ts`, `.test.tsx`), `ThreadsEmpty.tsx`, `useThreadListItems.ts` (+ `.test.tsx`), `threadGroups.ts` (+ `.test.ts`), `threadsScope.ts` (keep logout cleanup of legacy `threadsScope:${userId}` key). Keep `HomeRecentThreads.tsx` + `WelcomePage.tsx` intact for `/direct/` index and `/home/` empty fallback.
- **`SpaceSwitcher` (extracted from `SpaceThreadsHeader.tsx`)**:
  - Put **"Everything (All threads)"** first, targeting `/home/` on desktop (or `/threads/` when already on `/threads/` or on phone).
  - Change visibility guard from `joinedSpaces.size <= 1` to `joinedSpaces.size === 0` so single-space accounts can switch between that Space and Everything.
  - Hide the Space Overview button when `scope.kind === 'all'`.
- **Thread Back navigation (`historyStack.ts` + `useRoomViewThreadState.ts`)**:
  - Add `isAllThreadsPage(page)` (exact `/home/` or `/threads/`) and `isThreadOverviewPage(page) = isAllThreadsPage(page) || isSpaceThreadsPage(page)`.
  - Use `isThreadOverviewPage` in `useRoomViewThreadState.ts` so threads opened with `{ returnToOrigin: true }` from `/home/` or `/threads/` return there cleanly. Keep `isSpaceThreadsPage` narrow for `SpaceSectionPage`'s 2-layer `<Activity>` parking; global origins do not park a 200-room under-layer.

### 3. App-Wide Performance Fixes (100–200+ Rooms)
1. **Bounded, visible-first member hydration (`useLoadedRoomMembers.ts` & `useAllThreadsRooms.ts`)**:
   - Do not eagerly call `loadMembersIfNeeded()` for all 200 rooms on mount. Hydrate only rooms represented in the top/visible thread entries (plus lazily on `ThreadPeopleFilter` open), with a concurrency cap (`MAX_PARALLEL = 4`) and trailing 250ms state coalescing.
   - Decouple `loadedMembersVersion` from `roomsById` so member loads don't rebuild the catalog or re-run `filterAndSortMultiRoomThreads`.
2. **Incremental per-room standalone 0-reply root cache**:
   - Track dirty `roomId`s on timeline/local-echo/receipt/decrypt/reveal events and rescan only dirty rooms into a `Map<roomId, CrossRoomThreadIndexEntry[]>`, merging with `crossRoomThreadIndexAtom` in O(entries) with stable object identity.
3. **Client-level listeners**:
   - Replace per-room `room.on(...)` fan-out in `useAllThreadsRooms` with single client-level `mx.on(...)` listeners guarded by `roomIdsRef.current.has(roomId)` and 150ms debounced metadata bumps.
4. **Prioritized thread list paging (`useJoinedRoomThreadLists.ts`)**:
   - Order waiting rooms by most-recently-active first, coalesce state updates so React re-renders only when settled status changes, and avoid blocking first paint on the slowest room's deep history.
5. **Debounced search (`useDebouncedThreadSearch`)**:
   - Debounce search input by 250ms in `AllThreadsView` (flushing immediately on discrete filter changes), preventing per-keystroke re-filtering of thousands of threads.

### 4. Upgraded Filters, Scope Include/Exclude, Presets, Saved Views & DSL

#### A. Canonical `ThreadFilterState` Extensions (Backwards-Compatible `v: 2`)
Keep `THREAD_FILTER_KEYS` unchanged so single-room `RoomThreadOverview` has zero regressions. Add optional fields:

```ts
export type ScopeCategoryToken = 'unspaced' | 'dms' | 'agent-dms' | 'all-dms';
export type ScopeRuleId =
  | `room:${string}`
  | `space:${string}`
  | `cat:${ScopeCategoryToken}`;
export type ThreadRecencyWindow = 'today' | '7d' | '30d';
export type DslTextFilter = { value: string; state: Exclude<TriState, 'any'> };

// Optional additions to ThreadFilterState / SerializedThreadFilterState:
scope?: { include?: ScopeRuleId[]; exclude?: ScopeRuleId[] };
recency?: ThreadRecencyWindow;
waiting?: TriState;           // is:waiting / -is:waiting (evaluates isWaitingOnYou)
dm?: TriState;                // is:dm / -is:dm
agent?: TriState;             // include = Agents only, exclude = Humans only
inTerms?: DslTextFilter[];    // symbolic in: / -in: search tokens
fromTerms?: DslTextFilter[];  // symbolic from: / -from: search tokens
```

- **Legacy migration**: On deserialize, convert legacy `rooms: string[]` into `scope.include` (`room:<id>` entries).
- **Rule resolution (`roomScopeGroups.ts`)**:
  - Expand `include` rules against the current visible catalog (Spaces expand to their full descendant room subtree; categories expand to matching rooms); if `include` is absent/empty, start with all visible rooms.
  - Subtract expansion of `exclude` rules. Exclusion wins across overlapping branches; a rule cannot be both included and excluded.
  - **Crucial invariant**: A non-empty `include` or `exclude` that leaves 0 matching rooms yields **0 threads** (with visible active chips + Reset button), NEVER silently snapping back to "All rooms".
- **Scope UI (`ScopeRoomFilter.tsx` + `ThreadFilterPanel` extension)**:
  - Extend `ThreadFilterOption` with optional `onToggleExclude?: () => void` / `excluded?: boolean` rendered as a sibling `−` button (never nested inside the checkbox `<label>`, with distinct `aria-label` and `aria-pressed`).
  - Group rows hierarchically: Spaces (with nested sub-spaces in rail+DFS order), Unspaced Rooms, Direct messages, Agents. (In Space Threads, show that Space's root rooms + sub-spaces, keeping include+exclude!)
- **Active filter chips (`ActiveFilterChips.tsx`)**:
  - Rendered below `RoomThreadOverview` whenever scope rules, recency, people, tags, `waiting`, `dm`, `agent`, `forMe`, or `in:`/`from:` filters are active; each chip removes its single canonical rule, plus a `Reset` button.
- **Activity recency (`RecencyFilter.tsx`)**:
  - Dropdown with `Any time`, `Today` (local start of day), `Last 7 days`, `Last 30 days`, filtering `entry.lastActivityTs`.
- **Built-in Presets & Custom Saved Views (`PresetsAndSavedViewsMenu.tsx` + `savedViewsStore.ts`)**:
  - Rendered cleanly in `AllThreadsHeader` (right side) so the main filter toolbar stays uncluttered.
  - Built-in presets map 1:1 to canonical `ThreadFilterState` (no redundant preset state flag):
    - `Everything` -> `resetThreadFilterState()`
    - `Waiting on me` -> `{ ...default, waiting: 'include' }` (uses `isWaitingOnYou(signals, entry)`)
    - `Unread` -> `{ ...default, unread: 'include' }`
    - `Agents only` -> `{ ...default, agent: 'include' }` (matches `kind === 'agent-dm'` or any participant passing `isMindroomAgentUserIdForViewer`)
    - `Humans only` -> `{ ...default, agent: 'exclude' }`
  - Custom Saved Views: stored per-user in `localStorage` (`mindroom.savedThreadViews:${userId}`, `{ v: 1, views: SavedThreadView[] }`, max 30 views), with Save current filters (prompt/inline name input), Apply, and Delete; cleaned up on logout in `sessionCleanup.ts`.
- **Search DSL extensions (`threadFilterDsl.ts`)**:
  - Gated behind `options?: { crossRoom?: boolean }` (default `false`) and `crossRoomDsl?: boolean` prop on `RoomThreadOverview` so single-room behavior is 100% unchanged.
  - Support `in:<term>`, `-in:<term>`, `from:<term>`, `-from:<term>` (supporting double-quoted phrases like `in:"Platform Ops"`), `is:waiting`, `-is:waiting`, `is:dm`, `-is:dm`.
  - `in:` matches room name (ignoring leading `#`), parent/ancestor space names, alias, or roomId; `from:` matches thread participant `userId`, localpart, or display name (`from:me` -> current user).
  - Works in multi-room views even when no MindRoom agents are present (for non-agent tokens `in:`, `from:`, `is:dm`, `is:unread`).

## Verification & Size Target
- Implement in 3 clean, testable commits on `feat/home-all-threads`:
  1. **Commit 1:** Shared `src/app/threads/all/` engine, `/home/` + `/threads/` replacement, `SpaceSwitcher` "Everything", Home sidebar link, mobile Back & phone drawer contract, legacy `/threads/` cleanup, and app-wide perf fixes.
  2. **Commit 2:** Rule-based hierarchical Scope picker with Include + Exclude, disambiguated `Space / #room` / `DM · …` / `Agent · …` card badges, and Active filter chips strip.
  3. **Commit 3:** Activity recency dropdown, Built-in Presets + Saved Views, and cross-room Search DSL (`in:`, `from:`, `is:waiting`, `is:dm`).
- Before/after Playwright screenshots on `m5` (desktop light/dark, scope popover with include/exclude, columns mode, mobile Home → All Threads) inspected via `view_file` and attached to PR.
