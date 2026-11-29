# Roaming Left-Sidebar Fold State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with `baspowers:subagent-driven-development`. Steps use checkbox (`- [ ]`) syntax.

**Execution:** `baspowers:subagent-driven-development` — implement on `sol@xhigh` with `minimal=True` and review with Opus + Astra.

**Goal:** Sync left-sidebar section folds (`closedNavCategories`) across devices via Matrix global account data (`io.mindroom.client.sidebar_folds`) while keeping `INIT_CLOSED` strictly local.

**Architecture:** Dedicated client-owned account-data event `io.mindroom.client.sidebar_folds` (`{ version: 1, folds: Record<string, boolean> }`) resolved through a 3-layer overlay (pending local manual edits -> synced account data -> local default-closed set). Keep `ClosedNavCategoriesAtom`'s public API unchanged so sidebar consumers require zero edits.

**Tech Stack:** TypeScript, React, Jotai, `matrix-js-sdk`, Vitest.

**Spec:** `docs/baspowers/specs/2026-11-28-roaming-sidebar-folds-design.md`

## Global Constraints
- Event type: `io.mindroom.client.sidebar_folds` (`version: 1`).
- `INIT_CLOSED` MUST NEVER write to pending edits or Matrix account data.
- Preserve unknown top-level keys on write; no-op read/write when `version > 1`.
- Preserve `mindroom|threads|snoozed` -> `mindroom|threads|later` migration.
- Logout removes local cache/pending/legacy keys, NEVER clears the Matrix account-data event.
- Keep `ClosedNavCategoriesAtom` external interface (`Set<string>`, `PUT | DELETE | INIT_CLOSED`) unchanged.
- Soft size target: ~180–260 prod LOC, ~1:1 test:prod ratio.

## Review Focus
1. Device A expands a default-closed category (`home|space|!work` -> `false`); fresh Device B runs `INIT_CLOSED` before sync settles, then sync delivers `false`: Device B MUST end up expanded and MUST NOT send a write overwriting Device A.
2. Offline manual fold toggle followed by page reload before reconnect: pending edit persists in `sidebarFoldsPending:<userId>:<deviceId>` and flushes on first live sync.
3. Legacy migration runs once on first live sync (`!fromCache`) after snapshotting pre-init `closedNavCategories<userId>` + `initializedNavCategories<userId>`, uploading only keys absent from server `folds`, and writing nothing on a fresh device with no legacy storage.
4. Future schema (`version: 2`) in account data: client treats remote as empty and refuses writes so newer clients are never clobbered.
5. Account switch (`accountState.ts`) and sign-out (`clearClosedNavCategoriesStore`) isolate accounts cleanly without leaking folds across users.

---

### Task 1: Pure Sidebar Folds Model, Storage Keys & Account Data Type

**Files:**
- Modify: `src/app/matrix/types/accountData.ts`
- Modify: `src/app/preferences/accountStorageKeys.ts`
- Create: `src/app/preferences/roamingSidebarFolds.ts`
- Test: `src/app/preferences/roamingSidebarFolds.test.ts`

**Interfaces:**
- Produces in `src/app/preferences/roamingSidebarFolds.ts`:
  - `SIDEBAR_FOLDS_EVENT_TYPE = 'io.mindroom.client.sidebar_folds'`
  - `SIDEBAR_FOLDS_VERSION = 1`
  - `type SidebarFoldsMap = Record<string, boolean>`
  - `readSidebarFolds(content: unknown): SidebarFoldsMap`
  - `mergeSidebarFolds(content: unknown, patch: SidebarFoldsMap): Record<string, unknown> | undefined`
  - `computeLegacySidebarFoldsMigration(legacyClosed: readonly string[], legacyInitialized: readonly string[], defaultClosedIds: ReadonlySet<string>, serverFolds: SidebarFoldsMap): SidebarFoldsMap`
  - `sidebarFoldsAccountAtom`, `pendingSidebarFoldsAtom`
  - `loadSidebarFoldsCache(userId)`, `saveSidebarFoldsCache(userId, folds)`, `loadPendingSidebarFolds(userId, deviceId)`, `savePendingSidebarFolds(userId, deviceId, pending)`, `clearSidebarFoldsLocalStorage(userId)`, `forgetOrphanedPendingSidebarFolds(keepKeys)`

- [ ] **Step 1:** Add `MindroomClientSidebarFolds = 'io.mindroom.client.sidebar_folds'` to `AccountDataEvent` and add `sidebarFoldsCacheStorageKey` / `sidebarFoldsPendingStorageKey` / prefix helpers to `accountStorageKeys.ts` (update `accountStorageKeys.test.ts` if needed).
- [ ] **Step 2:** Write unit tests in `roamingSidebarFolds.test.ts` covering `readSidebarFolds`, `mergeSidebarFolds` (unknown key preservation + `version > 1` no-op), `snoozed` -> `later` normalization, and `computeLegacySidebarFoldsMigration` (never overwrites server keys, skips untouched defaults, detects explicit closes and explicit opens).
- [ ] **Step 3:** Implement `src/app/preferences/roamingSidebarFolds.ts` and verify tests pass via `remote-test.sh m5 <sha> vitest` (or focused test run).

### Task 2: Upgrade `closedNavCategories.ts`, Bind Matrix Sync (`useBindSidebarFolds.ts`) & Lifecycle Wiring

**Files:**
- Modify: `src/app/ui/nav/closedNavCategories.ts`
- Create: `src/app/matrix/hooks/useBindSidebarFolds.ts`
- Modify: `src/app/shell/useBindAtoms.ts`
- Modify: `src/app/shell/accountState.ts`
- Modify: `src/app/ui/nav/closedNavCategories.test.ts`
- Create: `src/app/matrix/hooks/useBindSidebarFolds.test.ts`

**Interfaces:**
- Consumes: `roamingSidebarFolds.ts`
- Produces:
  - `bindSidebarFolds(mx: MatrixClient, store: Store): () => void`
  - `useBindSidebarFolds(mx: MatrixClient): void`
  - `makeClosedNavCategoriesAtom(userId, initiallyClosedCategoryIds)` reading 3-layer overlay (`pending -> account -> defaultClosed`) and writing only manual `PUT`/`DELETE` into `pendingSidebarFoldsAtom` (plus local cache fallback when unbound in unit tests).

- [ ] **Step 1:** Update `closedNavCategories.ts` so:
  - `makeClosedNavCategoriesAtom` reads `pendingSidebarFoldsAtom` (for matching `userId`), `sidebarFoldsAccountAtom` (for matching `userId`), and local `defaultClosedIds` + legacy cache fallback when unbound (keeping all existing `closedNavCategories.test.ts` and sidebar tests passing!).
  - `INIT_CLOSED` updates only `defaultClosedIds` (and never writes to `pendingSidebarFoldsAtom` or Matrix account data).
  - `PUT`/`DELETE` writes `true`/`false` to `pendingSidebarFoldsAtom` (when bound) and updates local cache so unbound unit tests & offline reloads keep working seamlessly.
  - `clearClosedNavCategoriesStore(userId)` clears legacy keys AND calls `clearSidebarFoldsLocalStorage(userId)`.
- [ ] **Step 2:** Implement `useBindSidebarFolds.ts` (`bindSidebarFolds` + `useBindSidebarFolds`):
  - Seeds `sidebarFoldsAccountAtom` from `mx.getAccountData(SIDEBAR_FOLDS_EVENT_TYPE)` (falling back to `loadSidebarFoldsCache(userId)`) and `pendingSidebarFoldsAtom` from `loadPendingSidebarFolds(userId, deviceId)`.
  - Cleans orphaned pending keys for removed sessions (`listSessions()`).
  - Watches `pendingSidebarFoldsAtom` changes and flushes via debounced (200ms) per-client serialized `mx.setAccountData` patching over latest server/client content; retains only edits that changed while in-flight.
  - Listens to `ClientEvent.AccountData` to update `sidebarFoldsAccountAtom`, refresh read-cache, and drop confirmed pending entries without triggering writes.
  - Runs one-time legacy migration on first live sync (`!data?.fromCache`), snapshotting legacy keys before init and uploading only keys missing from server `folds`.
- [ ] **Step 3:** Wire `useBindSidebarFolds(client)` into `useBindAtoms.ts` and register `sidebarFoldsAccountAtom` + `pendingSidebarFoldsAtom` in `src/app/shell/accountState.ts`.
- [ ] **Step 4:** Write comprehensive tests in `useBindSidebarFolds.test.ts` and `closedNavCategories.test.ts` covering all 5 Review Focus items.
- [ ] **Step 5:** Commit with Sol trailer, run `vitest`, `tsc`, `just lint`, `npx vite build` on `m5` via `remote-test.sh`.
