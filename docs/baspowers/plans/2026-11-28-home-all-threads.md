# Home All Threads, `/threads/` Replacement & Upgraded Filters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with `baspowers:subagent-driven-development`. Steps use checkbox (`- [ ]`) syntax.

**Execution:** `baspowers:subagent-driven-development` — implement in 3 cohesive commits on `feat/home-all-threads` via `sol@xhigh` (`minimal=True`), reviewing with Opus + Astra.

**Goal:** Make app-wide All Threads the live `/home/` experience (with WelcomePage fallback for empty accounts) and full-width `/threads/` replacement, paired with app-wide performance fixes and upgraded Scope include/exclude, active filter chips, disambiguated card badges, Activity recency, Presets + Saved Views, and cross-room Search DSL.

**Architecture:** Extract `SpaceThreadsPage` into a scope-parameterized shared engine under `src/app/threads/all/` (`AllThreadsScope = { kind: 'all' } | { kind: 'space'; space: Room }`), keeping every module focused (<450 lines) and preserving 100% single-room `RoomThreadOverview` compatibility.

**Tech Stack:** TypeScript, React, Jotai, `matrix-js-sdk`, vanilla-extract, i18next, Vitest, Playwright.

**Spec:** `docs/baspowers/specs/2026-11-28-home-all-threads-design.md`

## Global Constraints
- Never regress single-room `RoomThreadOverview` or `SpaceThreadsPage` behavior (`SpaceSectionPage` 2-layer `<Activity>` parking stays intact).
- Never flash `WelcomePage` on `/home/` before initial sync/catch-up and index bootstrap settle.
- Preserve `/direct/` index `WelcomePage` and `/threads/:roomIdOrAlias/:eventId?/` deep-link routing.
- Preserve mobile Home phone drawer contract (`SectionIndex` on `/home/`, uncovered `/threads/` for explicit "All threads" navigation + `<PhoneBackButton to={HOME_PATH} />`).
- Keep every new/modified file cleanly modular (<450 lines) and avoid runtime import cycles (CI rejects cycles).
- Update `en` (and check i18n parity tests across locales if required by test suite).
- Never use real user/chat data in tests or screenshots; placeholder data only.

## Review Focus
1. Cold load / fresh login on `/home/` with an active account: shows loading state -> All Threads, NEVER flashes `WelcomePage`; empty account (0 rooms or 0 threads after live sync settles) cleanly falls back to `WelcomePage`.
2. Excluding every room (or non-empty `scope.include` with 0 surviving rooms): displays 0 threads with visible Active Filter Chips and Reset button, NEVER silently snapping back to "All rooms", and composer never silently sends to an excluded room.
3. Duplicate room names across Spaces (e.g. `Engineering / #general` vs `Personal / #general`), Human DMs (`DM · Name`), and Agent DMs (`Agent · Name`): badges disambiguate consistently from catalog (not changing while typing) and `in:` DSL matches Space names, room names, and aliases.
4. Phone Home drawer -> tap "All threads" -> lands on `/threads/` with drawer closed -> open a thread -> tap Back -> returns to `/threads/` (and desktop `/home/` -> open thread -> Back returns to `/home/`).
5. Single-room `RoomThreadOverview` (both agent and agentless rooms): `is:`/`tag:`/`in:`/`from:` behavior, simple mode, and info popover counts remain 100% unchanged; app-wide view with 100+ rooms does not burst unbounded `loadMembersIfNeeded()` or rescan all live timelines on every streaming tick.

---

### Commit 1: Shared Multi-Room Engine, `/home/` & `/threads/` Replacement, `SpaceSwitcher`, Mobile Back & App-Wide Perf

**Files:**
- Create: `src/app/threads/all/roomCatalog.ts` (+ `.test.ts`)
- Create: `src/app/threads/all/useAllThreadsRooms.ts` (+ `.test.tsx`)
- Create: `src/app/threads/all/allThreadsModel.ts` (+ `.test.ts`)
- Create: `src/app/threads/all/useAllThreadsController.ts`
- Create: `src/app/threads/all/SpaceSwitcher.tsx`
- Create: `src/app/threads/all/AllThreadsHeader.tsx`
- Create: `src/app/threads/all/AllThreadCardRow.tsx`
- Create: `src/app/threads/all/AllThreadsList.tsx`
- Create: `src/app/threads/all/AllThreadsComposer.tsx`
- Create: `src/app/threads/all/AllThreadsView.tsx`
- Create: `src/app/threads/all/HomeAllThreadsPage.tsx` (+ `.test.tsx`)
- Create: `src/app/account/onboarding/HomeOnboardingNudges.tsx`
- Modify: `src/app/spaces/threads/SpaceThreadsPage.tsx` (thin wrapper over `AllThreadsView`), `src/app/spaces/threads/SpaceThreadsHeader.tsx` (re-export/adapt), `src/app/spaces/threads/spaceThreadsModel.ts` (re-export/delegate to `allThreadsModel.ts` where needed)
- Modify: `src/app/matrix/hooks/useLoadedRoomMembers.ts` (bounded `MAX_PARALLEL = 4` + 250ms coalescing)
- Modify: `src/app/threads/page/useJoinedRoomThreadLists.ts` (most-recently-active sort + settled-only state updates)
- Modify: `src/app/shell/WelcomePage.tsx` (reuse `HomeOnboardingNudges`)
- Modify: `src/app/sidebar/home/Home.tsx` (add top "All threads" nav row: `/home/` desktop, `/threads/` mobile)
- Modify: `src/app/sidebar/SidebarNav.tsx` (drop `onSelect={onPageNavSelect}` on `ThreadsTab`)
- Modify: `src/app/shell/Router.tsx`, `src/app/shell/clientPages.tsx` (`/home/` index -> `HomeAllThreadsPage`; `/threads/` -> full-width `<PageMain>` with `AllThreadsView` index + `RoomPage` on `THREADS_ROOM_PATH`)
- Modify: `src/app/routes/historyStack.ts`, `src/app/room/useRoomViewThreadState.ts` (`isAllThreadsPage` / `isThreadOverviewPage` for `returnToOrigin`)
- Delete legacy files & update references: `ThreadsNav.tsx`/`.css.ts`/`.test.tsx`, `ThreadsEmpty.tsx`, `useThreadListItems.ts`/`.test.tsx`, `threadGroups.ts`/`.test.ts`, `threadsScope.ts` (keep logout key cleanup in `sessionCleanup.ts`, update `ActivityEmpty.test.tsx`, `Router.activity.test.tsx`, `crossRoomThreadIndex.test.ts`).

- [ ] **Step 1:** Build `roomCatalog.ts` (catalog from `navigationRoomsAtom` excluding spaces/emoji rooms, DM vs Agent DM classification via `mDirectAtom` + `getOneToOneAgentPartnerId`, disambiguated `badgeLabel`: `Space / #room`, `DM · Name`, `Agent · Name`) with unit tests.
- [ ] **Step 2:** Optimize `useLoadedRoomMembers.ts` & `useJoinedRoomThreadLists.ts`, build `useAllThreadsRooms.ts` (client-level `mx.on` listeners, dirty-room incremental standalone 0-reply cache, visible-first member hydration decoupled from `roomsById`), and build `allThreadsModel.ts`.
- [ ] **Step 3:** Extract `SpaceSwitcher.tsx` (adds **"Everything (All threads)"** at top, guard `joinedSpaces.size === 0`), `AllThreadsHeader.tsx`, `AllThreadCardRow.tsx`, `AllThreadsList.tsx`, `AllThreadsComposer.tsx` (searchable destination menu when >10 rooms), `useAllThreadsController.ts` (250ms debounced search), and `AllThreadsView.tsx`. Thin out `SpaceThreadsPage.tsx`.
- [ ] **Step 4:** Extract `HomeOnboardingNudges.tsx` from `WelcomePage.tsx`, implement `HomeAllThreadsPage.tsx` (anti-flash gate + latched non-empty ref + `WelcomePage` fallback + inline onboarding nudges).
- [ ] **Step 5:** Wire `/home/` index, `/threads/` full-width `<PageMain>`, Home sidebar "All threads" link, `ThreadsTab`, `historyStack.ts` + `useRoomViewThreadState.ts` Back navigation, and remove obsolete `ThreadsNav`/`ThreadsEmpty`/`threadGroups`/`threadsScope`/`useThreadListItems`.
- [ ] **Step 6:** Run targeted + affected Vitest suites and `tsc` on `m5` via `remote-test.sh`; commit Commit 1.

---

### Commit 2: Hierarchical Include/Exclude Scope Picker, Disambiguated Badges & Active Filter Chips

**Files:**
- Modify: `src/app/event-store/threads/roomThreadOverviewModel.ts` (add optional `scope?: { include?: ScopeRuleId[]; exclude?: ScopeRuleId[] }`, migrate legacy `rooms[]` on deserialize, update active/empty/sort-signature/projection helpers)
- Create: `src/app/threads/all/roomScopeGroups.ts` (+ `.test.ts`)
- Modify: `src/app/threads/overview/ThreadFilterDropdown.tsx` & `.css.ts` (optional sibling `onToggleExclude` button on `ThreadFilterOption` with distinct accessible name & `aria-pressed`, never nested inside `<label>`)
- Create: `src/app/threads/all/ScopeRoomFilter.tsx` (+ `.test.tsx`) (replaces/wraps `SpaceRoomFilter.tsx` with Spaces/subspaces + Unspaced + Direct messages + Agents groups and Include + Exclude)
- Create: `src/app/threads/all/ActiveFilterChips.tsx` (+ `.test.tsx`)
- Modify: `src/app/threads/all/allThreadsModel.ts`, `useAllThreadsController.ts`, `AllThreadsView.tsx`, `AllThreadsComposer.tsx` (composer respects excluded rooms)

- [ ] **Step 1:** Add `scope` rule types and backwards-compatible serialization/migration to `roomThreadOverviewModel.ts`, and implement pure rule expansion & toggle algebra in `roomScopeGroups.ts` (including invariant: non-empty include/exclude leaving 0 rooms yields 0 matches, not All).
- [ ] **Step 2:** Extend `ThreadFilterDropdown.tsx` with accessible sibling exclude button; build `ScopeRoomFilter.tsx` with hierarchical Spaces/subspaces, Unspaced Rooms, Direct messages, and Agents groups.
- [ ] **Step 3:** Build `ActiveFilterChips.tsx` below `RoomThreadOverview` (removable single-rule chips + Reset), wire disambiguated `badgeLabel` on `AllThreadCardRow`, and ensure `AllThreadsComposer` never silently defaults to an excluded room.
- [ ] **Step 4:** Add/update unit tests; verify on `m5` via `remote-test.sh`; commit Commit 2.

---

### Commit 3: Activity Recency, Built-In Presets + Saved Views & Cross-Room Search DSL

**Files:**
- Modify: `src/app/event-store/threads/roomThreadOverviewModel.ts` (add optional `recency`, `waiting`, `dm`, `agent`, `inTerms`, `fromTerms`)
- Modify: `src/app/event-store/threads/threadFilterDsl.ts` (+ `.test.ts`) (gate `in:`, `-in:`, `from:`, `-from:`, `is:waiting`, `-is:waiting`, `is:dm`, `-is:dm` with quoted-value support behind `options?: { crossRoom?: boolean }`)
- Modify: `src/app/threads/overview/RoomThreadOverview.tsx` (optional `crossRoomDsl`, `recencyFilter` slot)
- Create: `src/app/threads/all/RecencyFilter.tsx`
- Create: `src/app/threads/all/savedViewsStore.ts` (+ `.test.ts`) (per-account localStorage `{ v: 1, views }`, max 30 views)
- Create: `src/app/threads/all/PresetsAndSavedViewsMenu.tsx` (+ `.test.tsx`) (header-right dropdown: Everything, Waiting on me, Unread, Agents only, Humans only + Save/Apply/Delete custom views)
- Modify: `src/app/account/lifecycle/sessionCleanup.ts` (clear saved views on logout)
- Modify: `src/app/threads/all/allThreadsModel.ts`, `useAllThreadsController.ts`, `AllThreadsHeader.tsx`, `AllThreadsView.tsx`, `ActiveFilterChips.tsx`
- Modify: `public/locales/en/translation.json` (and any locale parity requirements)

- [ ] **Step 1:** Extend `roomThreadOverviewModel.ts` and `threadFilterDsl.ts` (`crossRoom: true` only; keep single-room tests 100% green) and add evaluation in `allThreadsModel.ts` (`recency` local start-of-day / 7d / 30d, `isWaitingOnYou`, `dm`, `agent`, `inTerms`, `fromTerms`).
- [ ] **Step 2:** Build `RecencyFilter.tsx`, `savedViewsStore.ts`, and `PresetsAndSavedViewsMenu.tsx`, wiring into `AllThreadsHeader`, `RoomThreadOverview`, `ActiveFilterChips`, and `sessionCleanup.ts`.
- [ ] **Step 3:** Add comprehensive unit tests + Playwright e2e & before/after screenshot spec (desktop light/dark, scope include+exclude popover, columns mode, mobile Home -> All Threads).
- [ ] **Step 4:** Run full verification (`vitest`, `tsc`, `just lint`, `npx vite build`, targeted Playwright e2e + screenshots) on `m5` via `remote-test.sh`; commit Commit 3.
