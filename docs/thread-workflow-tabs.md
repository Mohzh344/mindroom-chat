# Thread filters and workflow sections

Compact rooms, Threads, and Space All threads share a toolbar. The count opens statistics. For me,
Time, Filters, and search each have their own control. Filters contains People, Tags, Visibility,
and in Spaces, Rooms. Its badge counts only its own active facets. Active filter chips can be
removed independently. Clear returns to the view's defaults.

Room Overview, Thread Board, All Threads, and Sidebar Sections share one classifier,
`event-store/threads/threadWorkflow.ts`. Thread Board labels Needs you as Open. The first
match wins:

1. Resolved: Done.
2. A thread background job awaiting approval: Needs you.
3. Streaming or a live thread background job: Working.
4. Currently snoozed (`isSnoozedAt`): Later.
5. Read and idle, with pending scheduled tasks or active triggers targeting this thread: Later.
6. Otherwise: Needs you, including read, idle threads.

Unread replies and pending foreground approvals or questions keep otherwise idle automation
threads in Needs you (Open on the Board), unless the thread is snoozed.
Later sorts by the active snooze's end, otherwise by the next scheduled run. Threads with only
triggers have no known return time, so they follow timed entries. A trigger is not a schedule:
it does not match the Scheduled filter. The explicit Waiting filter in All Threads still finds
waiting threads across the selected rooms, independently of workflow grouping.
A foreground approval after resolve still appears in Waiting and Activity, but the thread stays in Done.

All four views use active thread-targeted triggers from the same client trigger cache. All Threads
also shows them on standalone threads with no replies. A trigger is attributed only to a room
served by the responding MindRoom server. The room header and thread banner share this cache.
Older servers fall back to per-room triggers for room views and contribute no cross-room triggers.
Live trigger wakes (including encrypted wakes after decryption) and finished runs debounce
invalidation; streaming edits and run heartbeats do not. Trigger expiry updates workflow and
indicators without a new event.

In grouped views (Compact room Sections and sidebar Group mode), read, unpinned, non-waiting
(no pending approval, question, background-job approval, mention, unread, pending send, or failed
send) Needs you threads inactive for 5 days fold into Quiet. The threshold counts expired snooze
wake time via `threadQuietActivityTs`.

Only published live jobs whose `thread_id` matches the root count; room-wide jobs do not.
Completion removes a job from the published list. `finished` is only an internal jobs-bar display
status, not an incoming job status. All published statuses except `awaiting_approval` count as
live work. In the sidebar Group layout, sections appear in order: Idle (Needs you), Working, Later,
Quiet, and Resolved (Done). Unknown Later return times sort by latest activity. Idle and Quiet sort newest-first by
`threadQuietActivityTs`. Working and Idle share the 50-row cap (Working first, Idle taking the
remainder), while Later, Quiet, and Resolved each have their own 20-row cap with uncapped header
totals. Quiet and Resolved start collapsed by default (`ClientInitStorageAtom`). Pins still lead
their section, and tie ordering is unchanged. Pending sends alone do not constitute Working.

## Layouts

List is the default. In agent rooms and Spaces, Group organizes cards into Needs you, Working,
Later, Quiet, and Done. On a wide pane, Columns presents them side by side. Group and Columns
have their own ordering, so the sort and its lock are only available in List. Compact List hides
Done and Snoozed by default. Compact Group and Columns include both and group them by workflow.
An explicit status inclusion from search or a migrated filter still narrows the list.

Working goes by when each thread started, Needs you and Quiet by recent activity, Later by the
same return time as the sidebar (`threadReturnTs`), and Done by when it was resolved. Pins lead
each section. Layout, section order and folds are stored per account (`compactRoomSections:<userId>`).
Quiet and Done are initially folded. All sections can be folded and opened, even if only one is
visible. A change to the filter scope starts from the live order. Moving the mouse over the list
holds background reorders until the mouse leaves or rests for 700 ms. Your own changes, such as
resolving or pinning a thread, can move that card as soon as the click ends or its menu closes,
without releasing the rest of the list. Pressing on a card holds its place through the click,
and an open card menu holds the order until it closes. Keyboard focus alone does not hold it.

## Saved filters and search

Room and Space filters keep their existing per-user, per-room keys and storage version. A stored
workflow tab is read as a status filter and is not written back. All shows all statuses; Needs you
excludes done and snoozed; Done includes only done; Working includes streaming while excluding
done and snoozed; Later excludes done but permits snoozed. These mappings are approximate: live
workflow sections still use the classifier, which has more context. Migration preserves people,
tags, rooms, text, unsupported query text, sort, For me, and Time.

`is:` and `-is:` status tokens still work in agent rooms, including OR expressions. Plain
agentless rooms in Threads view stay chronological without a toolbar. In Compact, agentless
rooms retain the toolbar and plain-text search, without agent-only status dimensions. Time uses
each thread's latest activity (or its known root timestamp). While
Time is active, the list refreshes at the next cutoff even if no new events arrive.

## Updates and cost

Room Overview overlays live jobs, active runs and triggers onto memoized base records. Live-only
updates do not rebuild base records or reread timeline history, and unchanged overlays keep their
identity. Thread Board reads live jobs, active runs and schedules from the same cross-room index
as All Threads and Sidebar. Background-job and membership state events refresh only cross-room
entries whose job flags changed; repeated lazy membership state does not rebuild records.

Scheduled tasks use the same trusted sender rule as the room schedule controls. The cross-room
index reads schedules once per room per flush, not per root. State changes refresh only roots
whose scheduled status changed, including a task's former root if it moved. One-time schedules
stop contributing at their execution time even without a state event, including when a recurring
task or more one-time tasks remain on the same thread. Room Overview and standalone All Threads
entries also refresh at schedule deadlines.

All four views share the room signal cache to check foreground requests on threads that would
otherwise go to Later. Background-job approval is included independently. In grouped layouts,
Quiet also reads the signal cache so waiting, mentioned, or unread threads stay in Needs you.
Activity, reason chips and inline approval are unchanged.
