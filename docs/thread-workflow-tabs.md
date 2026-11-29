# Thread filters and workflow sections

Compact rooms, Threads, and Space All threads share a toolbar. The count opens statistics. For me,
Time, Filters, and search each have their own control. Filters contains People, Tags, Visibility,
and in Spaces, Rooms. Its badge counts only its own active facets. Active filter chips can be
removed independently. Clear returns to the view's defaults.

One pure classifier, `event-store/threads/threadWorkflow.ts`, serves the room overview and the
sidebar Sections layout. The first match wins:

1. Resolved: Done.
2. Currently snoozed (`isSnoozedAt`): Later.
3. A thread background job awaiting approval: Needs you.
4. Streaming or a live thread background job: Working.
5. Read and idle, with pending scheduled tasks or active triggers targeting this thread: Later.
6. Otherwise: Needs you, including read, idle threads.

Unread replies move a scheduled or trigger-waiting thread to Needs you until read again, unless a
higher tier applies. A pending approval or question also keeps these threads out of Later: in
Needs you in the room overview, and in Open on the Thread
Board. An active snooze still wins. Trigger-only threads have no known return time and sort after
timed snoozes and schedules.

The room overview and Thread Board include active thread-targeted triggers from the room triggers
API without rebuilding base records. Sidebar and Threads are cross-room views and use the shared
rule for snoozes and schedules only, until a cross-room triggers endpoint exists. The room header
and open-thread banner share the per-room `useRoomTriggers` cache. Trigger wakes (including live
encrypted wakes after decryption) and finished runs debounce invalidation; streaming edits and run
heartbeats do not. Expiry updates the per-room views and the banner even without new events.

In grouped views (Compact room Sections and sidebar Group mode), read, unpinned, non-waiting
(no pending approval, question, background-job approval, mention, unread, pending send, or failed
send) Needs you threads inactive for 5 days fold into Quiet. The threshold counts expired snooze
wake time via `threadQuietActivityTs`.

Only published live jobs whose `thread_id` matches the root count; room-wide jobs do not.
Completion removes a job from the published list. `finished` is only an internal jobs-bar display
status, not an incoming job status. All published statuses except `awaiting_approval` count as
live work. In the sidebar Group layout, sections appear in order: Idle (Needs you), Working, Later,
Quiet, and Resolved (Done). Later sorts by active snooze end or next scheduled time, soonest first;
unknown return times follow by latest activity. Idle and Quiet sort newest-first by
`threadQuietActivityTs`. Working and Idle share the 50-row cap (Working first, Idle taking the
remainder), while Later, Quiet, and Resolved each have their own 20-row cap with uncapped header
totals. Quiet and Resolved start collapsed by default (`ClientInitStorageAtom`). Pins still lead
their section, and tie ordering is unchanged. Pending sends alone do not constitute Working.
Resolved and snoozed now precede streaming there too.

## Layouts

List is the default. In agent rooms and Spaces, Group organizes cards into Needs you, Working,
Later, Quiet, and Done. On a wide pane, Columns presents them side by side. Group and Columns
have their own ordering, so the sort and its lock are only available in List. Compact List hides
Done and Snoozed by default. Compact Group and Columns show these threads in their own sections.
An explicit status inclusion from search or a migrated filter still narrows the list.

Working goes by when each thread started, Needs you and Quiet by recent activity, Later by the
same return time as the sidebar (`threadReturnTs`), and Done by when it was resolved. Pins lead
each section. Layout, section order and folds are stored per account (`compactRoomSections:<userId>`).
Quiet and Done are initially folded. All sections can be folded and opened, even if only one is
visible. A change to the filter scope starts from the live order; otherwise, interacting with
cards temporarily holds their order, including when a run starts.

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

Room overviews subscribe through `useRoomBackgroundJobs`. Jobs are indexed once per jobs snapshot
change, then joined to memoized base records by root ID. Job-only updates do not rebuild base
records or reread timeline history. The overlay never mutates base maps; unchanged records and
unchanged job-flag overlays retain identity. Sidebar index entries share a per-room jobs index, invalidated by
trusted state content or membership changes. Background-job and membership state events refresh
only cross-room entries whose job flags changed; repeated lazy membership state does no rebuild. Scheduled tasks use the same trusted sender rule as the room schedule controls. The cross-room
index reads schedules once per room per flush, not per root. Schedule state updates refresh only
roots whose scheduled status changed, including a task's former root when moved or removed.
Neither path introduces `findEventById` calls in classification.

Room overview sections account for pending tool approvals and questions on read, idle automation
threads that would otherwise go to Later. The overview and Thread Board share the room signals
cache and read it only for those candidates, without changing the shared filtering model's
dependencies. Background-job approval is included independently. Quiet splitting in grouped
Sections and the sidebar also reads that cache so waiting, mentioned, or unread threads stay in
Needs you. Activity, reason chips and inline approval are unchanged.
