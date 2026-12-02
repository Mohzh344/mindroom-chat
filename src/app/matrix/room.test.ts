import { ClientEvent, MatrixEvent, RelationType, type MatrixClient } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  canEditEvent,
  getEditStreamFinishTs,
  getEditedEvent,
  getLatestEdit,
  getLatestMessageContent,
  getPendingEdits,
  resolveMessageEdits,
  hasUndecryptedNewerEdit,
  isEmojiRoom,
  roomHaveUnread,
  trimReplyFromBody,
} from './room';
import { EventEmitter } from 'node:events';
import { keepSyncedEdits } from './client/syncedEdits';
import { cpuNow } from '../../test/utils/cpuNow';

const makeMessageEvent = (
  eventId: string,
  ts: number,
  sender = '@alice:example.org',
  body = 'original'
) =>
  new MatrixEvent({
    content: {
      body,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    sender,
    type: 'm.room.message',
  });

const makeEditEvent = (
  eventId: string,
  ts: number,
  targetEventId: string,
  sender = '@alice:example.org'
) =>
  new MatrixEvent({
    content: {
      body: `* ${eventId}`,
      'm.new_content': {
        body: `${eventId}`,
        msgtype: 'm.text',
      },
      'm.relates_to': {
        event_id: targetEventId,
        rel_type: 'm.replace',
      },
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    sender,
    type: 'm.room.message',
  });

const makeThreadReplyEvent = (eventId: string, ts: number, sender = '@bob:example.org') =>
  new MatrixEvent({
    content: {
      'm.relates_to': {
        event_id: '$thread-root',
        'm.in_reply_to': {
          event_id: '$thread-root',
        },
        is_falling_back: true,
        rel_type: RelationType.Thread,
      },
      body: eventId,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    sender,
    type: 'm.room.message',
  });

const attachSerializedReplacement = ({
  targetEvent,
  replacementEventId,
  ts,
  sender = '@alice:example.org',
}: {
  targetEvent: MatrixEvent;
  replacementEventId: string;
  ts?: number;
  sender?: string;
}) => {
  targetEvent.event.unsigned = {
    'm.relations': {
      'm.replace': {
        content: {
          body: '* bundled',
          'm.new_content': {
            body: 'bundled',
            msgtype: 'm.text',
          },
          'm.relates_to': {
            event_id: targetEvent.getId(),
            rel_type: 'm.replace',
          },
          msgtype: 'm.text',
        },
        event_id: replacementEventId,
        ...(typeof ts === 'number' ? { origin_server_ts: ts } : {}),
        room_id: '!room:example.org',
        sender,
        type: 'm.room.message',
      },
    },
  };
};

describe('canEditEvent', () => {
  const me = '@alice:example.org';
  const mx = { getUserId: () => me } as any;
  const longTextFile = {
    msgtype: 'm.file',
    body: 'The start of a long message',
    url: 'mxc://example.org/sidecar',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  };
  const event = (content: Record<string, unknown>, sender = me) =>
    new MatrixEvent({
      content,
      event_id: '$event',
      room_id: '!room:example.org',
      sender,
      type: 'm.room.message',
    });

  it('edits your own message sent as a long-text file like text', () => {
    expect(canEditEvent(mx, event(longTextFile))).toBe(true);
  });

  it("does not edit an ordinary file or someone else's long text", () => {
    expect(
      canEditEvent(mx, event({ msgtype: 'm.file', body: 'a.txt', url: 'mxc://example.org/a' }))
    ).toBe(false);
    expect(canEditEvent(mx, event(longTextFile, '@mindroom_writer:example.org'))).toBe(false);
  });
});

describe('room edit helpers', () => {
  it('prefers the newest edit when the SDK replacement is newer than relation edits', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const sdkReplacement = makeEditEvent('$sdk-latest', 3000, '$target');
    const staleRelationEdit = makeEditEvent('$stale', 2000, '$target');

    targetEvent.makeReplaced(sdkReplacement);

    const getChildEventsForEvent = vi.fn().mockReturnValue({
      getRelations: () => [staleRelationEdit],
    });
    const timelineSet = {
      relations: {
        getChildEventsForEvent,
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(sdkReplacement);
    expect(getChildEventsForEvent).toHaveBeenCalled();
  });

  it('prefers newer relation edits over a stale SDK replacement', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const staleSdkReplacement = makeEditEvent('$sdk-stale', 2000, '$target');
    const completedRelationEdit = makeEditEvent('$completed', 3000, '$target');

    targetEvent.makeReplaced(staleSdkReplacement);

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [completedRelationEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(completedRelationEdit);
  });

  it('falls back to relation edits when SDK replacement is unavailable', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const olderEdit = makeEditEvent('$older', 2000, '$target');
    const newerEdit = makeEditEvent('$newer', 3000, '$target');
    const otherSenderEdit = makeEditEvent('$other', 4000, '$target', '@bob:example.org');

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [olderEdit, otherSenderEdit, newerEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);
    expect(editedEvent).toBe(newerEdit);
  });

  it('prefers a newer serialized replacement over stale sdk and relation edits', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const sdkReplacement = makeEditEvent('$sdk', 2000, '$target');
    const relationEdit = makeEditEvent('$relation', 3000, '$target');
    targetEvent.makeReplaced(sdkReplacement);
    attachSerializedReplacement({
      targetEvent,
      replacementEventId: '$serialized',
      ts: 4000,
    });

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [relationEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent?.getId()).toBe('$serialized');
  });

  it('breaks same-timestamp ties by event id regardless of candidate order (D12)', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const firstEdit = makeEditEvent('$edit-1', 2000, '$target');
    const secondEdit = makeEditEvent('$edit-2', 2000, '$target');

    expect(getLatestEdit(targetEvent, [firstEdit, secondEdit])).toBe(secondEdit);
    expect(getLatestEdit(targetEvent, [secondEdit, firstEdit])).toBe(secondEdit);
  });

  it('keeps the incumbent instance when timestamp and event id both tie', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const instanceA = makeEditEvent('$edit-1', 2000, '$target');
    const instanceB = makeEditEvent('$edit-1', 2000, '$target');

    expect(getLatestEdit(targetEvent, [instanceA, instanceB])).toBe(instanceA);
    expect(getLatestEdit(targetEvent, [instanceB, instanceA])).toBe(instanceB);
  });

  it('resolves a serialized-replacement/relation-edit timestamp tie by event id', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const relationEdit = makeEditEvent('$relation', 3000, '$target');
    attachSerializedReplacement({
      targetEvent,
      replacementEventId: '$serialized',
      ts: 3000,
    });

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [relationEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent?.getId()).toBe('$serialized');
  });

  it('ignores serialized replacements without origin_server_ts', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const relationEdit = makeEditEvent('$relation', 3000, '$target');
    attachSerializedReplacement({
      targetEvent,
      replacementEventId: '$serialized',
      ts: undefined,
    });

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [relationEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(relationEdit);
  });

  it('rejects sender-mismatched serialized replacements before candidate selection', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const relationEdit = makeEditEvent('$relation', 3000, '$target');
    attachSerializedReplacement({
      targetEvent,
      replacementEventId: '$serialized',
      ts: 4000,
      sender: '@mallory:example.org',
    });

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [relationEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(relationEdit);
  });

  it('preserves top-level MindRoom metadata from the replacement wrapper content', () => {
    const targetEvent = makeMessageEvent('$target', 1000, '@alice:example.org', 'Thinking...  ⋯');
    const replacementEvent = new MatrixEvent({
      content: {
        body: '* Final answer',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'completed',
        },
        'io.mindroom.stream_status': 'completed',
        'm.new_content': {
          body: 'Final answer',
          msgtype: 'm.text',
        },
        'm.relates_to': {
          event_id: '$target',
          rel_type: 'm.replace',
        },
        msgtype: 'm.text',
      },
      event_id: '$edit-final',
      origin_server_ts: 2000,
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      type: 'm.room.message',
    });

    const resolvedContent = getLatestMessageContent(targetEvent, replacementEvent);

    expect(resolvedContent).toMatchObject({
      body: 'Final answer',
      msgtype: 'm.text',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'completed',
      },
      'io.mindroom.stream_status': 'completed',
    });
  });

  it('preserves com.mindroom.* metadata when replacement new_content omits it', () => {
    const targetEvent = makeMessageEvent('$target', 1000, '@alice:example.org', 'Thinking...  ⋯');
    const replacementEvent = new MatrixEvent({
      content: {
        body: '* Final answer',
        'com.mindroom.skip_mentions': true,
        'm.new_content': {
          body: 'Final answer',
          msgtype: 'm.text',
        },
        'm.relates_to': {
          event_id: '$target',
          rel_type: 'm.replace',
        },
        msgtype: 'm.text',
      },
      event_id: '$edit-final',
      origin_server_ts: 2000,
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      type: 'm.room.message',
    });

    const resolvedContent = getLatestMessageContent(targetEvent, replacementEvent);

    expect(resolvedContent['com.mindroom.skip_mentions']).toBe(true);
  });

  it('uses newer replacement events as MindRoom metadata fallbacks for streaming edits', () => {
    const targetEvent = makeMessageEvent('$target', 1000, '@alice:example.org', 'Thinking...  ⋯');
    const traceMetadata = {
      version: 2,
      events: [
        {
          type: 'tool_call_completed',
          tool_name: 'run_shell_command',
          result_preview: 'Done',
        },
      ],
    };
    const priorReplacementEvent = new MatrixEvent({
      content: {
        body: '* Prior',
        'm.new_content': {
          body: 'Prior\n\n🔧 `run_shell_command` [1]',
          'io.mindroom.tool_trace': traceMetadata,
          msgtype: 'm.text',
        },
        'm.relates_to': {
          event_id: '$target',
          rel_type: 'm.replace',
        },
        msgtype: 'm.text',
      },
      event_id: '$edit-prior',
      origin_server_ts: 2000,
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      type: 'm.room.message',
    });
    const latestReplacementEvent = new MatrixEvent({
      content: {
        body: '* Latest',
        'm.new_content': {
          body: 'Latest\n\n🔧 `run_shell_command` [1]\n\n🔧 `run_shell_command` [2] ⏳',
          'io.mindroom.stream_status': 'streaming',
          msgtype: 'm.text',
        },
        'm.relates_to': {
          event_id: '$target',
          rel_type: 'm.replace',
        },
        msgtype: 'm.text',
      },
      event_id: '$edit-latest',
      origin_server_ts: 3000,
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      type: 'm.room.message',
    });

    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [priorReplacementEvent, latestReplacementEvent],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);
    const resolvedContent = getLatestMessageContent(targetEvent, editedEvent);

    expect(resolvedContent.body).toBe(
      'Latest\n\n🔧 `run_shell_command` [1]\n\n🔧 `run_shell_command` [2] ⏳'
    );
    expect(resolvedContent['io.mindroom.stream_status']).toBe('streaming');
    expect(resolvedContent['io.mindroom.tool_trace']).toEqual(traceMetadata);
  });

  it("never takes MindRoom metadata from another sender's edit", () => {
    const targetEvent = makeMessageEvent('$target', 1000, '@mindroom_research:example.org');
    const agentEdit = makeEditEvent(
      '$agent-edit',
      2000,
      '$target',
      '@mindroom_research:example.org'
    );
    const foreignEdit = makeEditEvent('$foreign-edit', 3000, '$target', '@mallory:example.org');
    foreignEdit.getContent()['m.new_content']['com.mindroom.skip_mentions'] = true;
    const timelineSet = {
      relations: {
        getChildEventsForEvent: vi.fn().mockReturnValue({
          getRelations: () => [agentEdit, foreignEdit],
        }),
      },
    } as any;

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);
    const resolvedContent = getLatestMessageContent(targetEvent, editedEvent);

    expect(editedEvent).toBe(agentEdit);
    expect(resolvedContent.body).toBe('$agent-edit');
    expect(resolvedContent['com.mindroom.skip_mentions']).toBeUndefined();
    expect(agentEdit.getContent()['m.new_content']['com.mindroom.skip_mentions']).toBeUndefined();
  });
});

/** An encrypted edit of `targetEventId` whose decryption failed, as a missing key leaves it. */
const makeUndecryptableEdit = async (eventId: string, ts: number, targetEventId: string) => {
  const edit = new MatrixEvent({
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'unreadable',
      'm.relates_to': { event_id: targetEventId, rel_type: 'm.replace' },
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.encrypted',
  });
  await edit.attemptDecryption({
    decryptEvent: async () => {
      throw new Error('missing key');
    },
  } as never);
  return edit;
};

const relationsOf = (...edits: MatrixEvent[]) =>
  ({
    relations: { getChildEventsForEvent: vi.fn().mockReturnValue({ getRelations: () => edits }) },
  }) as any;

describe('resolveMessageEdits', () => {
  it('returns a copy with borrowed metadata, with the same result as the row wrappers', async () => {
    const target = makeMessageEvent('$target', 1000);
    const older = makeEditEvent('$older', 2000, '$target');
    older.getContent()['m.new_content']['io.mindroom.stream_status'] = 'completed';
    const newest = makeEditEvent('$newest', 3000, '$target');
    const pending = await makeUndecryptableEdit('$pending', 4000, '$target');
    const candidates = [older, newest, pending];
    const result = resolveMessageEdits(target, candidates);
    expect(result.shown).toBe(newest);
    expect(result.content).toMatchObject({
      body: '$newest',
      'io.mindroom.stream_status': 'completed',
    });
    expect(result.pending).toEqual([pending]);
    expect(newest.getContent()['m.new_content']).toEqual({ body: '$newest', msgtype: 'm.text' });
    expect(resolveMessageEdits(target, [newest]).content).not.toHaveProperty([
      'io.mindroom.stream_status',
    ]);

    const rows = relationsOf(...candidates);
    const shown = getEditedEvent('$target', target, rows);
    expect(shown).toBe(result.shown);
    expect(newest.getContent()['m.new_content']).toEqual(result.content);
    expect(getLatestMessageContent(target, shown)).toEqual(result.content);
    expect(getPendingEdits('$target', target, rows)).toEqual(result.pending);
  });

  it('does not inspect the synced or applied edit unless supplied', () => {
    const mx = Object.assign(new EventEmitter(), { getRoom: () => undefined });
    const stop = keepSyncedEdits(mx as unknown as MatrixClient);
    try {
      const target = makeMessageEvent('$explicit-only', 1000);
      const edit = makeEditEvent('$sync', 2000, '$explicit-only');
      mx.emit(ClientEvent.Event, edit);
      expect(getEditedEvent('$explicit-only', target, undefined)).toBe(edit);
      target.makeReplaced(edit);
      expect(resolveMessageEdits(target, [])).toEqual({
        shown: undefined,
        aiRunSource: undefined,
        content: target.getOriginalContent(),
        pending: [],
      });
    } finally {
      mx.emit(ClientEvent.DeleteRoom, '!room:example.org');
      stop();
    }
  });
});

describe('undecryptable edits', () => {
  it('keeps the last readable edit shown when a newer edit cannot be decrypted', async () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const readable = makeEditEvent('$readable', 2000, '$target');
    const undecryptable = await makeUndecryptableEdit('$undecryptable', 3000, '$target');
    // The SDK applies the newest edit whatever its decryption gave.
    targetEvent.makeReplaced(undecryptable);
    const timelineSet = relationsOf(readable, undecryptable);

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(readable);
    expect(getLatestMessageContent(targetEvent, editedEvent).body).toBe('$readable');
    expect(hasUndecryptedNewerEdit('$target', targetEvent, timelineSet, editedEvent)).toBe(true);
  });

  it('shows the original when the only edit cannot be decrypted', async () => {
    const targetEvent = makeMessageEvent('$target', 1000, '@alice:example.org', 'first words');
    const undecryptable = await makeUndecryptableEdit('$undecryptable', 2000, '$target');
    targetEvent.makeReplaced(undecryptable);

    const editedEvent = getEditedEvent('$target', targetEvent, undefined);

    expect(editedEvent).toBeUndefined();
    expect(getLatestMessageContent(targetEvent, editedEvent)).toMatchObject({
      msgtype: 'm.text',
      body: 'first words',
    });
    expect(hasUndecryptedNewerEdit('$target', targetEvent, undefined, editedEvent)).toBe(true);
  });

  it('applies the edit once its key arrives', async () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const edit = await makeUndecryptableEdit('$late', 2000, '$target');
    targetEvent.makeReplaced(edit);
    expect(getEditedEvent('$target', targetEvent, undefined)).toBeUndefined();

    await edit.attemptDecryption(
      {
        decryptEvent: async () => ({
          clearEvent: {
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: '* now readable',
              'm.new_content': { msgtype: 'm.text', body: 'now readable' },
              'm.relates_to': { event_id: '$target', rel_type: 'm.replace' },
            },
          },
        }),
      } as never,
      { isRetry: true }
    );

    const editedEvent = getEditedEvent('$target', targetEvent, undefined);
    expect(editedEvent).toBe(edit);
    expect(getLatestMessageContent(targetEvent, editedEvent).body).toBe('now readable');
    expect(hasUndecryptedNewerEdit('$target', targetEvent, undefined, editedEvent)).toBe(false);
  });

  it('notes no undecryptable edit for an older one or one still being decrypted', async () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const older = await makeUndecryptableEdit('$older', 2000, '$target');
    const newer = makeEditEvent('$newer', 3000, '$target');
    const pending = new MatrixEvent({
      content: {
        ciphertext: 'not tried yet',
        'm.relates_to': { event_id: '$target', rel_type: 'm.replace' },
      },
      event_id: '$pending',
      origin_server_ts: 4000,
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      type: 'm.room.encrypted',
    });
    const timelineSet = relationsOf(older, newer, pending);

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);

    expect(editedEvent).toBe(newer);
    expect(hasUndecryptedNewerEdit('$target', targetEvent, timelineSet, editedEvent)).toBe(false);
  });

  it('skips allocating a bundled replacement when a matching readable edit exists', async () => {
    const attachTrackedBundled = (targetEvent: MatrixEvent, eventId: string) => {
      let contentReads = 0;
      const bundled: Record<string, unknown> = {
        event_id: eventId,
        origin_server_ts: 3000,
        room_id: '!room:example.org',
        sender: '@alice:example.org',
        type: 'm.room.message',
      };
      Object.defineProperty(bundled, 'content', {
        enumerable: true,
        get() {
          contentReads += 1;
          return {
            body: '* bundled',
            'm.new_content': { body: 'bundled', msgtype: 'm.text' },
            'm.relates_to': { event_id: '$target', rel_type: 'm.replace' },
            msgtype: 'm.text',
          };
        },
      });
      targetEvent.event.unsigned = { 'm.relations': { 'm.replace': bundled } };
      return () => contentReads;
    };

    // Readable applied edit with matching event ID skips bundled MatrixEvent allocation.
    const withApplied = makeMessageEvent('$target', 1000);
    const applied = makeEditEvent('$same', 3000, '$target');
    withApplied.makeReplaced(applied);
    const readsWithApplied = attachTrackedBundled(withApplied, '$same');
    expect(getEditedEvent('$target', withApplied, undefined)).toBe(applied);
    expect(readsWithApplied()).toBe(0);

    // Missing applied edit still uses the bundled replacement.
    const withoutApplied = makeMessageEvent('$target', 1000);
    const readsWithoutApplied = attachTrackedBundled(withoutApplied, '$same');
    expect(getEditedEvent('$target', withoutApplied, undefined)?.getId()).toBe('$same');
    expect(readsWithoutApplied()).toBeGreaterThan(0);

    // Unreadable applied edit with matching event ID still falls back to a readable bundle.
    const withUnreadable = makeMessageEvent('$target', 1000);
    withUnreadable.makeReplaced(await makeUndecryptableEdit('$same', 3000, '$target'));
    const readsWithUnreadable = attachTrackedBundled(withUnreadable, '$same');
    expect(getEditedEvent('$target', withUnreadable, undefined)?.getId()).toBe('$same');
    expect(readsWithUnreadable()).toBeGreaterThan(0);

    // When a newer edit exists alongside a same-ID wire copy lacking borrowed metadata, keep the
    // cached bundled copy so the newer edit can borrow metadata from it.
    const traceMetadata = {
      version: 2,
      events: [{ type: 'tool_call_completed', tool_name: 'search', result_preview: 'ok' }],
    };
    const withNewerEdit = makeMessageEvent('$target', 1000);
    const wireCompleted = new MatrixEvent({
      event_id: '$completed',
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      origin_server_ts: 2000,
      type: 'm.room.message',
      content: {
        body: '* Completed',
        'm.new_content': {
          body: 'Completed',
          'io.mindroom.stream_status': 'completed',
          msgtype: 'm.text',
        },
        'm.relates_to': { event_id: '$target', rel_type: 'm.replace' },
        msgtype: 'm.text',
      },
    });
    const newerTextOnly = makeEditEvent('$newer', 3000, '$target');
    withNewerEdit.event.unsigned = {
      'm.relations': {
        'm.replace': {
          event_id: '$completed',
          room_id: '!room:example.org',
          sender: '@alice:example.org',
          origin_server_ts: 2000,
          type: 'm.room.message',
          content: {
            body: '* Completed',
            'm.new_content': {
              body: 'Completed',
              'io.mindroom.stream_status': 'completed',
              'io.mindroom.tool_trace': traceMetadata,
              msgtype: 'm.text',
            },
            'm.relates_to': { event_id: '$target', rel_type: 'm.replace' },
            msgtype: 'm.text',
          },
        },
      },
    };
    const resolved = getEditedEvent(
      '$target',
      withNewerEdit,
      relationsOf(wireCompleted, newerTextOnly)
    );
    expect(resolved).toBe(newerTextOnly);
    expect(getLatestMessageContent(withNewerEdit, resolved)['io.mindroom.tool_trace']).toEqual(
      traceMetadata
    );
  });
});

describe('roomHaveUnread', () => {
  it('ignores hidden thread-only activity when no visible main-timeline unread remains', () => {
    const threadReply = makeThreadReplyEvent('$thread-reply', 1000);
    const room = {
      findEventById: vi.fn(() => undefined),
      getEventReadUpTo: vi.fn(() => null),
      getLiveTimeline: vi.fn(() => ({
        getEvents: () => [threadReply],
      })),
    } as any;
    const mx = {
      getUserId: vi.fn(() => '@alice:example.org'),
    } as any;

    expect(roomHaveUnread(mx, room)).toBe(false);
  });

  it("ignores another member's reference, such as a canvas's shared state, even when its target is not loaded", () => {
    const sharedState = new MatrixEvent({
      content: { version: 1, 'm.relates_to': { rel_type: 'm.reference', event_id: '$canvas' } },
      event_id: '$copy',
      origin_server_ts: 1000,
      room_id: '!room:example.org',
      sender: '@bob:example.org',
      type: 'io.mindroom.canvas_state',
    });
    const room = {
      findEventById: vi.fn(() => undefined),
      getEventReadUpTo: vi.fn(() => '$older'),
      getLiveTimeline: vi.fn(() => ({
        getEvents: () => [sharedState],
      })),
    } as any;
    const mx = {
      getUserId: vi.fn(() => '@alice:example.org'),
    } as any;

    expect(roomHaveUnread(mx, room)).toBe(false);
  });

  it("counts another member's message that carries a reference as unread", () => {
    const message = new MatrixEvent({
      content: {
        body: 'hello',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.reference', event_id: '$target' },
      },
      event_id: '$message',
      origin_server_ts: 1000,
      room_id: '!room:example.org',
      sender: '@bob:example.org',
      type: 'm.room.message',
    });
    const room = {
      findEventById: vi.fn(() => undefined),
      getEventReadUpTo: vi.fn(() => '$older'),
      getLiveTimeline: vi.fn(() => ({
        getEvents: () => [message],
      })),
    } as any;
    const mx = {
      getUserId: vi.fn(() => '@alice:example.org'),
    } as any;

    expect(roomHaveUnread(mx, room)).toBe(true);
  });

  it("ignores an agent's background state, reactions and redactions when the read position is not loaded", () => {
    const agent = '@mindroom_mind:example.org';
    const backgroundJobs = new MatrixEvent({
      content: { jobs: [] },
      event_id: '$jobs',
      origin_server_ts: 1000,
      room_id: '!room:example.org',
      sender: agent,
      state_key: agent,
      type: 'io.mindroom.background_jobs',
    });
    const reaction = new MatrixEvent({
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$root', key: '👀' } },
      event_id: '$reaction',
      origin_server_ts: 1001,
      room_id: '!room:example.org',
      sender: agent,
      type: 'm.reaction',
    });
    const redaction = new MatrixEvent({
      content: { redacts: '$reaction' },
      event_id: '$redaction',
      origin_server_ts: 1002,
      redacts: '$reaction',
      room_id: '!room:example.org',
      sender: agent,
      type: 'm.room.redaction',
    });
    const room = {
      findEventById: vi.fn(() => undefined),
      getEventReadUpTo: vi.fn(() => null),
      getLiveTimeline: vi.fn(() => ({
        getEvents: () => [backgroundJobs, reaction, redaction],
      })),
    } as any;
    const mx = {
      getUserId: vi.fn(() => '@alice:example.org'),
    } as any;

    expect(roomHaveUnread(mx, room)).toBe(false);
  });

  it("counts another member's message as unread when the read position is not loaded", () => {
    const mainEvent = makeMessageEvent('$main', 1000, '@bob:example.org');
    const room = {
      findEventById: vi.fn(() => undefined),
      getEventReadUpTo: vi.fn(() => '$older'),
      getLiveTimeline: vi.fn(() => ({
        getEvents: () => [mainEvent],
      })),
    } as any;
    const mx = {
      getUserId: vi.fn(() => '@alice:example.org'),
    } as any;

    expect(roomHaveUnread(mx, room)).toBe(true);
  });
});

describe('trimReplyFromBody', () => {
  it('strips a leading reply fallback without backtracking on unclosed ones', () => {
    expect(trimReplyFromBody('> <@a:b> quoted\n> second line\n\nreply')).toBe('reply');
    expect(trimReplyFromBody('> <@a:b> > nested > quote\n\nreply\n\nmore')).toBe('reply\n\nmore');
    expect(trimReplyFromBody('> <@a:b> no blank line\n> quoted\nreply')).toBe(
      '> <@a:b> no blank line\n> quoted\nreply'
    );
    // A quote later in the body is not a fallback; slicing its length off the start garbled it.
    expect(trimReplyFromBody('hi\n> <@a:b> q\n\nr')).toBe('hi\n> <@a:b> q\n\nr');

    // Every `> ` could end the sender and every line could start a fallback, and each try
    // rescanned the rest, so these bodies froze every viewer.
    const unclosedLine = `> <${'> '.repeat(20_000)}`;
    const unclosedLines = '> <a> b\n'.repeat(8_000);
    const start = cpuNow();
    expect(trimReplyFromBody(unclosedLine)).toBe(unclosedLine);
    expect(trimReplyFromBody(unclosedLines)).toBe(unclosedLines);
    expect(cpuNow() - start).toBeLessThan(100);
  });
});

/** A room whose m.room.create event has the given `type`, or none for an ordinary room. */
const roomOfType = (type?: string) => ({
  getLiveTimeline: () => ({
    getState: () => ({
      getStateEvents: (eventType: string) =>
        eventType === 'm.room.create' ? { getContent: () => ({ type }) } : null,
    }),
  }),
});

describe('isEmojiRoom', () => {
  it('matches the server emoji room', () => {
    expect(isEmojiRoom(roomOfType('io.mindroom.emoji') as never)).toBe(true);
  });

  it('does not match an ordinary room, a voice room or a space', () => {
    expect(isEmojiRoom(roomOfType() as never)).toBe(false);
    expect(isEmojiRoom(roomOfType('org.matrix.msc3417.call') as never)).toBe(false);
    expect(isEmojiRoom(roomOfType('m.space') as never)).toBe(false);
  });

  // Pickers list joined room IDs, and `mx.getRoom` may have no room for one; that ID stays listed.
  it('does not match a room the client does not have', () => {
    expect(isEmojiRoom(null)).toBe(false);
  });
});

describe('the finish of a stream an edit borrows its status from', () => {
  const statusEdit = (eventId: string, ts: number, status?: string) => {
    const edit = makeEditEvent(eventId, ts, '$target');
    if (status) {
      (edit.getContent()['m.new_content'] as Record<string, unknown>)['io.mindroom.stream_status'] =
        status;
    }
    return edit;
  };

  it('is the time of the edit that finished it, not of a later edit without a status', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const finish = statusEdit('$finish', 2000, 'completed');
    const manual = statusEdit('$manual', 9000);
    const later = statusEdit('$later', 12000);
    const timelineSet = relationsOf(finish, manual, later);

    const editedEvent = getEditedEvent('$target', targetEvent, timelineSet);
    expect(editedEvent).toBe(later);
    // The newest edit shows the finished status it borrowed, from the edit that carries it.
    expect(getLatestMessageContent(targetEvent, editedEvent)['io.mindroom.stream_status']).toBe(
      'completed'
    );
    expect(getEditStreamFinishTs(editedEvent!)).toBe(2000);
    // Again, after the first call wrote the borrowed status into the edit.
    expect(getEditStreamFinishTs(getEditedEvent('$target', targetEvent, timelineSet)!)).toBe(2000);
  });

  it('keeps its source when an edit that borrowed it is borrowed from in turn', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const finish = statusEdit('$finish', 2000, 'completed');
    const manual = statusEdit('$manual', 9000);
    getEditedEvent('$target', targetEvent, relationsOf(finish, manual));
    const later = statusEdit('$later', 12000);

    const editedEvent = getEditedEvent('$target', targetEvent, relationsOf(finish, manual, later));
    expect(getEditStreamFinishTs(editedEvent!)).toBe(2000);
  });

  it('is that of a newer finished stream, not of an older edit that borrowed an earlier one', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const finish = statusEdit('$finish', 2000, 'completed');
    const manual = statusEdit('$manual', 9000);
    getEditedEvent('$target', targetEvent, relationsOf(finish, manual));
    const rerun = statusEdit('$rerun', 15000, 'completed');
    const later = statusEdit('$later', 20000);

    const editedEvent = getEditedEvent(
      '$target',
      targetEvent,
      relationsOf(finish, manual, rerun, later)
    );
    expect(getEditStreamFinishTs(editedEvent!)).toBe(15000);
  });

  it('is the time of the newest edit itself when that edit finished it', () => {
    const targetEvent = makeMessageEvent('$target', 1000);
    const progress = statusEdit('$progress', 2000, 'streaming');
    const finish = statusEdit('$finish', 5000, 'completed');
    const timelineSet = relationsOf(progress, finish);

    expect(getEditStreamFinishTs(getEditedEvent('$target', targetEvent, timelineSet)!)).toBe(5000);
    expect(getEditStreamFinishTs(getEditedEvent('$target', targetEvent, timelineSet)!)).toBe(5000);
  });
});
