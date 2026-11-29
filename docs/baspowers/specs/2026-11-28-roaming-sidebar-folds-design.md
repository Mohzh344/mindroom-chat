# Roaming Left-Sidebar Fold State Design

**Date:** 2026-11-28
**Branch:** `feat/roaming-sidebar-folds`

## Intent & Problem

Left-sidebar section folds (`Rooms`, Space/sub-space sections, `Direct messages`, `Agents`, `Threads`, `Recently Opened`) currently live only in browser `localStorage` (`closedNavCategories<userId>` and `initializedNavCategories<userId>` in `src/app/ui/nav/closedNavCategories.ts`). Users who collapse sections they ignore (e.g. unspaced `Rooms` when everything important lives in Spaces) lose that fold state on every other device or fresh login, while users who rely on unspaced `Rooms` still need `Rooms` open by default until they fold it.

## Architecture

### 1. Dedicated Account Data Event
Store explicit per-account fold choices in a dedicated client-owned Matrix global account-data event:

- **Event type:** `io.mindroom.client.sidebar_folds` (`AccountDataEvent.MindroomClientSidebarFolds` in `src/app/matrix/types/accountData.ts`).
- **Schema (`version: 1`):**
  ```ts
  export type SidebarFoldsContent = {
    version: 1;
    /** Explicit user choices only: true = collapsed, false = expanded. Missing = use local default. */
    folds: Record<string, boolean>;
  };
  ```
- **Forward compatibility:** Preserve unknown top-level keys when patching. Ignore content whose `version > 1` (read as `{}` and refuse writes so newer clients are never clobbered).
- **Category IDs:** Reuse all existing `closedNavCategories` IDs (`home|room`, `home|space|!id`, `!space|subspace|!id`, `mindroom|home-direct`, `mindroom|home-agents`, `mindroom|threads`, `mindroom|threads|quiet`, `mindroom|threads|resolved`, `mindroom|threads|later`, `mindroom|recently-opened`), keeping the `mindroom|threads|snoozed` -> `mindroom|threads|later` migration.

### 2. Three-Layer Overlay Resolution
Keep `ClosedNavCategoriesAtom`'s public interface (`Set<string>` read + `PUT` / `DELETE` / `INIT_CLOSED` actions) unchanged so all sidebar consumers stay untouched:

1. **Layer 1 (highest): Pending manual edits** (`pendingSidebarFoldsAtom`, persisted per `(userId, deviceId)` in `localStorage` under `sidebarFoldsPending:${userId}:${deviceId}` so offline clicks survive reload and drop cleanly on sign-out / orphan login cleanup).
2. **Layer 2: Synced account data** (`sidebarFoldsAccountAtom`, seeded from `mx.getAccountData(SIDEBAR_FOLDS_EVENT_TYPE)` in `useBindSidebarFolds`, backed by a per-user read-cache `sidebarFoldsCache:${userId}` for instant paint before first sync).
3. **Layer 3 (lowest): Local default-closed set** (`defaultClosedIds`, populated by `ClientInitStorageAtom` static defaults and `useHomeRoomSections` dynamic `INIT_CLOSED`).

**Resolution rule:** For any `categoryId`, effective closed state is `pending[id] ?? accountFolds[id] ?? defaultClosedIds.has(id)`.

**Key invariant:** `INIT_CLOSED` **only** adds to Layer 3 (`defaultClosedIds`) and **never** writes to Layer 1 or Matrix account data. Therefore, a second device running `INIT_CLOSED` can never overwrite an explicit `false` (expanded) or `true` (collapsed) synced from another device.

### 3. Serialized Writes & Legacy Migration
- **Manual clicks (`PUT` / `DELETE`):** Record `pending[categoryId] = (type === 'PUT')`, persist pending map, and schedule a debounced (~200ms) serialized server write (per `MatrixClient` via `WeakMap`).
- **Patched write:** Fetch latest account content (`mx.getAccountDataFromServer` or client copy while syncing), merge only unconfirmed pending keys into `stored.folds`, preserve unknown top-level keys, call `mx.setAccountData`, and clear only keys from pending that still match what was sent.
- **Remote updates (`ClientEvent.AccountData`):** Update `sidebarFoldsAccountAtom` + read-cache and clear any pending keys whose value now matches the account's value. Incoming remote updates never trigger writes.
- **One-time legacy migration on first live sync (`!fromCache`):**
  - Snapshot legacy `closedNavCategories${userId}` and `initializedNavCategories${userId}` **before** new initialization mutates them.
  - Infer explicit choices: any ID in `legacyClosed` not in `defaultClosedIds` -> `true`; any ID in `legacyInitialized` that is in `defaultClosedIds` and not in `legacyClosed` -> `false`. Normalize `mindroom|threads|snoozed` -> `mindroom|threads|later`.
  - Upload only keys absent from server `folds` (`!(id in serverFolds)`). Write nothing on a fresh device with no legacy data.
- **Known limit:** Matrix account data has no compare-and-swap, so two truly simultaneous writes on two devices at the exact same millisecond follow last-writer-wins; serialized local patching handles rapid toggles on one device and staggered multi-device edits cleanly without extra revision/redo state machines.

### 4. Account Lifecycle & Cleanup
- Bind via `useBindSidebarFolds(client)` inside `src/app/shell/useBindAtoms.ts` (before sidebar mounts).
- Register new module-level atoms in `ACCOUNT_STATE` (`src/app/shell/accountState.ts`).
- Register `sidebarFoldsCache:` and `sidebarFoldsPending:` keys in `src/app/preferences/accountStorageKeys.ts`.
- Keep `clearClosedNavCategoriesStore(userId)` clearing legacy keys + new cache/pending keys on sign-out (leaving the roaming Matrix account data event intact).
- Leave `homeExpandedDirectSections` ("Show all") untouched — it is a list cap toggle, not a section fold.

## Verification & Size Target
- Target ~180–260 prod LOC, ~1:1 test:prod ratio.
- Unit tests: 3-layer overlay, `INIT_CLOSED` never clobbering synced `false`/`true`, rapid-toggle debounce + serialized patch, offline pending persistence + reconnect flush, legacy localStorage migration (without overwriting server choices), future-version no-op, account-switch isolation (`accountState.test.ts`), and logout cleanup.
