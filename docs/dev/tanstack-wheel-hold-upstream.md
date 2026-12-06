# Upstream PR drafts (`@tanstack/virtual-core` `packages/virtual-core/src/index.ts`)

## PR 1: Hold `scrollTop` writes during live WebKit wheel gestures

**Shipped upstream in `@tanstack/virtual-core@3.19.14`** ([TanStack/virtual#1400](https://github.com/TanStack/virtual/pull/1400), commit [`d40d8c8fd5`](https://github.com/TanStack/virtual/commit/d40d8c8fd5); [#1399](https://github.com/TanStack/virtual/pull/1399) was closed as superseded).

On desktop WebKit, synchronous `scrollTop` corrections during wheel input can fight the browser's scrolling tree and cause large anchor jumps when prepending history. Upstream now holds these corrections automatically on WebKit, releasing them after 150 ms without wheel input, after two animation frames at the top edge, or before an explicit scroll command. No caller option is needed.

## PR 2: Reconcile unseen live `scrollTop` moves in `applyScrollAdjustment`

**Problem & repro:** If iOS momentum scrolling during `lateFling` (`_iosGesture.inMotion() === false`) or synchronous app/driver code moves `scrollElement.scrollTop` before a `scroll` event delivers the new offset, `applyScrollAdjustment` writes from the stale cached `scrollOffset` and snaps the scroller back. Reproduce on iOS by finishing a moved touch drag into `lateFling`, advancing `el.scrollTop` from `1000` to `960` without a `scroll` event, and calling `resizeItem(aboveIdx, size + 80)` (lands at `1080` instead of `1040`); or on desktop by mutating `el.scrollTop += 200` (without a `scroll` event) then calling `resizeItem(aboveIdx, size - 20)` (lands at `old - 20` instead of `old + 180`).

```diff
-  const offset = this.getScrollOffset() // in applyScrollAdjustment() else-branch
+  const offset = this._unseenLiveOffset() ?? this.getScrollOffset()
-  if (this.pendingWrite === write) this.scrollOffset += delta
-  if (this.scrollOffset < 0) this.scrollOffset = 0
+  if (this.pendingWrite === write) this.scrollOffset = offset + delta
+  if (this._holdOffset === 0 && this.scrollOffset < 0) this.scrollOffset = 0
```

## PR 3: Clamp negative `_holdOffset` at `scrollTop = 0` only with `anchorTo: 'end'`

**Problem & repro:** While scroll writes are held (`!this._canWriteScroll()`), negative size deltas (rows above the viewport shrinking on first measurement) accumulate a negative `_holdOffset`. If the reader then scrolls upward until `live + _holdOffset < 0`, `_flushHoldIfReady` zeroes `_holdOffset` while `scrollTop` clamps at `0`, snapping every visible row upward by `-(live + _holdOffset)`. For `anchorTo: 'end'` lists, flush only the portion that fits above `0`, leaving the excess held without snapping until a prepend or downward scroll provides room. If the negative hold stays unchanged when a gesture settles or the top-edge flush runs, notify once so callers at the true start of history can clear it. Start-anchored lists are already at their true top at `0`; clear the full hold so item 0 does not stay offset below a blank gap.

```diff
   // _flushHoldIfReady(sync):
-  this._holdOffset = 0
-  if (this.scrollOffset !== null && this.scrollOffset < 0) {
-    this.scrollOffset = 0
-  }
+  const cmd = this.getCommandWrittenOffset()
+  const live = cmd === null ? this._readElementOffset() : null
+  const nextHold = this.options.anchorTo === 'end' && live !== null && live + this._holdOffset < 0 ? live + this._holdOffset : 0
+  if (nextHold === this._holdOffset) {
+    if (live !== null) this.scrollOffset = nextHold
+    return
+  }
+  this._holdOffset = nextHold
+  if (nextHold < 0) {
+    this.scrollOffset = nextHold; this._clampedAdjustment = null
+    this._scrollToOffset(nextHold); this.notify(sync); return
+  }
+  if (this.scrollOffset !== null && this.scrollOffset < 0) {
+    this.scrollOffset = 0
+  }
   this.notify(sync)
-  const target = this.getCommandWrittenOffset() ?? this.getScrollOffset()
+  const target = cmd ?? this.getScrollOffset()
```

## PR 4: Opt-in `anchorSkipLeading` to skip stable leading items in view when picking the `anchorTo: 'end'` prepend anchor

**Problem & repro:** When an `anchorTo: 'end'` list renders caller-owned stable leading items (e.g., a room `[+all]`/intro tile at index 0, or a thread "Load Older" chip and root at indices 0–1) and prepends older items after them while `scrollOffset` sits within that prefix, `getVirtualItemForOffset(scrollOffset)` returns a leading item whose key stays at its index (`merged.getItemKey(item.index) === getPreviousKey(item.index)`). `setOptions` then computes `newOffset = scrollOffset` and pushes every visible item down by the prepended height. Expose an opt-in `anchorSkipLeading?: number` option (default `0`, preserving upstream behaviour) so callers declare only their true leading prefix without accidentally skipping content rows (such as an expanding membership fold at index 1 in a room). Never advance onto an item whose `start >= scrollOffset + this.getSize() / 2`, so reading a tall leading item (such as an expanded thread root, even below a fixed-height thread header above the list) never jumps when items arrive below the top half of the viewport. Skip runs only when the list grows (`nextCount > prevCount`), because same-count reorders must anchor normally.

```diff
+  anchorSkipLeading?: number // VirtualizerOptions (default 0)
   // setOptions() inside `if (didEdgeKeysChange)` (already gated on `merged.anchorTo === 'end'`):
-  const item = prevCount > 0 ? this.getVirtualItemForOffset(this.getScrollOffset()) ?? measurements[0] : null
-  if (item) {
-    anchor = [item.key, this.getScrollOffset() - item.start]
-  }
+  const scrollOffset = this.getScrollOffset()
+  let item = prevCount > 0 ? this.getVirtualItemForOffset(scrollOffset) ?? measurements[0] : null
+  while (nextCount > prevCount && item && item.index < merged.anchorSkipLeading && item.index + 1 < prevCount && item.index < nextCount && merged.getItemKey(item.index) === getPreviousKey(item.index)) {
+    const next = measurements[item.index + 1]
+    if (!next || next.start >= scrollOffset + this.getSize() / 2) break
+    item = next
+  }
+  if (item) {
+    anchor = [item.key, scrollOffset - item.start]
+  }
```

## PR 5: Keep iOS gesture tail open while `_holdOffset !== 0` and unify live-offset rebase in `_flushHoldIfReady`

**Problem & repro:** During an iOS momentum fling, `scroll` events can pause for >=150 ms while `scrollTop` is still moving. Three issues combined to flush prematurely or from a stale offset: (1) `_iosGesture`'s `tailStillMoving()` only checked live `scrollTop` movement when a scroll command was queued (`scrollState?.phase === 'queued'`), so an active `_holdOffset` (with `scrollState === null`) flushed straight into the live fling; (2) on browsers without `scrollend`, every momentum `scroll` event schedules `observeOffset`'s 150 ms idle `fallback` debounce _before_ `_iosGesture.onScroll` re-arms the 150 ms tail timer, so at `t + 150 ms` the idle callback ran first with `isScrolling = false` and overwrote `this._lastElementOffset = elementOffset`, blinding `tailStillMoving()` to the live movement; and (3) when the iOS tail closed after unseen `scrollTop` movement (whether >=1 px checked by `tailStillMoving()` or sub-1 px quiet-tail drift), `_flushHoldIfReady` wrote from stale `scrollOffset` instead of rebasing from `live`. Extending `tailStillMoving()` to also check live movement when `this._holdOffset !== 0` (appending to `state.samples` only when `queued`), preserving `_lastElementOffset` on `isScrolling = false` debounce callbacks while an iOS gesture tail is active, and moving the live-offset rebase into `_flushHoldIfReady` (preserving any pre-gesture `_clampedAdjustment` shortfall when no intervening scroll event cleared `_clampedAdjustment`, matching desktop wheel flushes) makes `_flushHoldIfReady` the single owner for both iOS gesture and desktop WebKit wheel flushes. Reproduce on iOS by starting a touch drag, resizing an above-viewport item (+200 px) to accumulate `_holdOffset = 200`, firing `touchend` followed by a momentum `scroll` at `1880`, advancing `el.scrollTop` to `1860` without another `scroll` event, and waiting 150 ms: without this fix `observeOffset`'s idle callback overwrites `_lastElementOffset = 1860` and `_holdOffset` flushes prematurely into the fling; with this fix `_holdOffset` stays `200` while moving and flushes cleanly to `live + 200` once steady.

```diff
   // _iosGesture host tailStillMoving():
-  const state = this.scrollState
-  if (state?.phase !== 'queued' || this.pendingWrite !== null) {
+  const state = this.scrollState
+  const queued = state?.phase === 'queued'
+  if ((!queued && this._holdOffset === 0) || this.pendingWrite !== null) {
     return false
   }
   const now = this._readElementOffset()
   if (now === null || this._lastElementOffset === null || Math.abs(now - this._lastElementOffset) < 1) {
     return false
   }
   this._lastElementOffset = now
-  state.samples = [...(state.samples ?? []), { t: this.now(), offset: now }]
+  if (queued) {
+    state.samples = [...(state.samples ?? []), { t: this.now(), offset: now }]
+  }
   return true

   // observeElementOffset callback:
   const elementOffset = offset
-  this._lastElementOffset = elementOffset
+  if (isScrolling || this._lastElementOffset === null || this._iosGesture.tail() === null) {
+    this._lastElementOffset = elementOffset
+  }

   // _flushHoldIfReady(sync), before `this._holdOffset = nextHold`:
+  if (live !== null && nextHold === 0) {
+    const clamped = this._clampedAdjustment
+    const clampShortfall =
+      clamped !== null && Math.abs(live - clamped.maxAtWrite) < 1.5
+        ? clamped.target - clamped.maxAtWrite
+        : 0
+    this.scrollOffset = this._toLayoutOffset(live) + clampShortfall
+  }
```

## PR 6: Preserve the end anchor across same-edge estimate rebuilds

`getMeasurements()` invalidates its estimates when `getItemKey` changes identity, even when the count and edge keys are stable. Capture and resolve the old viewport anchor on that transition too. Only a count or edge-key change should reset `pendingMin`, bump the size cache version, or trigger append-following. At a shared start, advance past zero-height rows before choosing the anchor so folding or unfolding them keeps the first drawn row stable.

Save the anchor's original start. If that start does not move, leave the offset alone rather than clamping it to zero. Clamping an unchanged negative iOS overscroll or held layout offset manufactures a jump.

Share PR 2's `_unseenLiveOffset()` helper across `applyScrollAdjustment()`, anchor capture in `setOptions()`, and the timeline's resize policy. When the compositor moves `scrollTop` from `500` to `460` before the scroll event, a `100px` prepend should land at `560`, not `600`. Ignore known writes, holds, outstanding clamps, and commands awaiting readback. Do not repeat the check in `_willUpdate()`: by then the new DOM may have clamped `scrollTop` on shrink, or a mount ref may already have applied a measurement correction.

## Follow-up: exact DOM sizes and read-only fold classification

The app patch records a real, box-backed DOM measurement even if it equals the estimate. This
changes measurement history, not layout or notifications. Bare `resizeItem` calls and cached
estimates do not create that marker. Fold classification can also read the live logical offset
while a hold is active, even after the iOS tail sampler has seen that DOM position. Writable
adjustments and prepend anchoring still use `_unseenLiveOffset` with its nonzero-hold guard.
