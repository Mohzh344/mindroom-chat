import React, { createRef, useEffect } from 'react';
import { Button } from 'folds';
import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStatus, type IContent, type Room } from 'matrix-js-sdk';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { UploadStatus, type TUploadItem, type Upload } from '../matrix/state/upload';
import { UserMentionAutocomplete } from '../editor/autocomplete/UserMentionAutocomplete';
import { ThreadModelPicker } from '../models/ModelPicker';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import {
  ConversationViewContext,
  composerStateKey,
  shownConversationViewsAtom,
} from '../navigation/conversationView';
import { PopOut } from '../ui/directional';
import { hasSendableStagedFiles } from './roomInputAttachmentAccess';
import { roomIdToReplyDraftAtomFamily } from './roomInputDrafts';
import { RoomInputReplyPreview } from './RoomInputReplyPreview';
import type { SlashCommand } from './commands/useCommands';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { ComposerIconButton } from './ComposerIconButton';
import { ComposerSendButton } from './ComposerSendButton';

type EditorProps = {
  className?: string;
  editableName?: string;
  placeholder?: string;
  onKeyDown?: (event: unknown) => void;
  onKeyUp?: () => void;
};

const state = vi.hoisted(() => ({
  editorProps: undefined as EditorProps | undefined,
  mentionHasSuggestions: true,
  startSendSession: vi.fn(async () => undefined),
  commands: {},
  /** The thread the composer last asked for its commands in. */
  commandThread: undefined as string | undefined,
  resetEditor: vi.fn(),
  restoreEditorContent: vi.fn(),
  restoreSentText: vi.fn(),
  plainText: '@zz',
  staged: [] as TUploadItem[],
  uploads: [] as Upload[],
  hasVoice: false,
  isPreparing: false,
  sendAtPress: vi.fn(
    (
      _takeText: () => IContent | undefined,
      _pastesMissing: boolean,
      _mode?: string
    ): Promise<void> | undefined => undefined
  ),
}));

vi.mock('./aiEdit/useComposerAiServer', () => ({ useComposerAiServer: () => undefined }));
vi.mock('./aiEdit/ComposerAiEdit.css', () => ({ Anchor: 'ai-edit-anchor' }));

vi.mock('folds', () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Box: passthrough,
    Button: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Icon: () => null,
    IconButton: passthrough,
    Icons: {},
    PopOut: () => null,
    Text: passthrough,
    color: { Primary: {}, Warning: {}, Critical: {} },
    config: { space: {}, radii: {}, borderWidth: {} },
  };
});
vi.mock('../editor/utils', () => ({
  getMentions: () => ({ users: new Set<string>(), room: false }),
  getPrevWorldRange: () => ({}),
  isEmptyEditor: () => false,
  resetEditor: state.resetEditor,
  resetEditorHistory: vi.fn(),
  createEmoticonElement: vi.fn(),
  moveCursor: vi.fn(),
  restoreEditorContent: state.restoreEditorContent,
}));
vi.mock('../editor/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/output')>()),
  customHtmlEqualsPlainText: () => true,
  toMatrixCustomHTML: () => state.plainText,
  toPlainText: () => state.plainText,
  trimCustomHtml: (value: string) => value,
}));
vi.mock('../editor/Editor', () => ({
  CustomEditor: (
    props: EditorProps & {
      top?: React.ReactNode;
      before?: React.ReactNode;
      after?: React.ReactNode;
    }
  ) => {
    state.editorProps = props;
    return (
      <>
        {props.top}
        {props.before}
        {props.after}
      </>
    );
  },
}));
vi.mock('../editor/autocomplete/autocompleteQuery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor/autocomplete/autocompleteQuery')>();
  return {
    ...actual,
    AUTOCOMPLETE_PREFIXES: ['@'],
    AutocompletePrefix: { ...actual.AutocompletePrefix, UserMention: '@' },
    getAutocompleteQuery: () => ({ prefix: '@', range: {}, text: 'zz' }),
  };
});
vi.mock('../editor/autocomplete/EmoticonAutocomplete', () => ({}));
vi.mock('../editor/autocomplete/UserMentionAutocomplete', () => ({
  // Reports its suggestions the way the real mention menu does.
  UserMentionAutocomplete: ({
    onSuggestionsChange,
  }: {
    onSuggestionsChange?: (hasSuggestions: boolean) => void;
  }) => {
    useEffect(() => onSuggestionsChange?.(state.mentionHasSuggestions), [onSuggestionsChange]);
    return null;
  },
}));
vi.mock('../emoji/board/LazyEmojiBoard', () => ({ EmojiBoard: () => null }));
vi.mock('../matrix/send/msgContent', () => ({
  getAudioMsgContent: vi.fn(),
  getFileMsgContent: vi.fn(),
  getImageMsgContent: vi.fn(),
  getVideoMsgContent: vi.fn(),
}));
vi.mock('./commands/CommandAutocomplete', () => ({
  AgentCommandAutocomplete: () => null,
  CommandAutocomplete: () => null,
}));
vi.mock('./commands/useRoomMindroomCommands', async () => {
  const { LEGACY_MINDROOM_COMMANDS } = await import('./commands/agentCommands');
  return { useRoomMindroomCommands: () => LEGACY_MINDROOM_COMMANDS };
});
vi.mock('./commands/useCommands', () => ({
  useCommands: (_room: Room, _catalog: unknown, threadId?: string) => {
    state.commandThread = threadId;
    return state.commands;
  },
}));
vi.mock('../lib/hooks/useComposingCheck', () => ({ useComposingCheck: () => () => false }));
vi.mock('../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
// The room fakes have no event emitter; the composer reads their name as it is.
vi.mock('../matrix/hooks/useRoomMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/useRoomMeta')>()),
  useRoomName: (room: Room) => room.name,
}));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@alice:example.org' }),
}));
vi.mock('./useTypingStatusUpdater', () => ({
  useTypingStatusUpdater: () => vi.fn(),
}));
// Send while an agent replies defaults to Queue here, so its mode shows apart from Steer.
vi.mock('../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: string) => [key === 'midTurnSend' ? 'queue' : false],
}));
// Its hold menu has a test of its own; these read the props the composer gives it.
vi.mock('./ComposerSendButton', () => ({ ComposerSendButton: () => null }));
vi.mock('../event-store/threads/useThreadStreamingState', () => ({
  useThreadStreamingState: () => false,
}));
vi.mock('../lib/user-agent', () => ({
  mobileOrTablet: () => false,
  isMacOS: () => false,
  isIOS: () => false,
}));
vi.mock('../matrix/protocol/pasteAttachmentMarker', () => ({
  withPasteAttachmentMetadata: (content: unknown) => content,
}));
vi.mock('../models/ModelPicker', () => ({ ThreadModelPicker: () => null }));
vi.mock('../ui/IconTooltip', () => ({ IconTooltip: () => null }));
vi.mock('./commands/agentCommandQuery', () => ({ getAgentCommandQuery: () => undefined }));
vi.mock('./RoomInputExtensions', () => ({
  isRoomInputAutocompleteQuery: () => false,
  RoomInputReplyContext: () => null,
}));
vi.mock('./useRoomInputSendSessionController', () => ({
  useRoomInputSendSessionController: () => ({
    startSendSession: state.startSendSession,
    restoreText: state.restoreSentText,
  }),
}));
vi.mock('./RoomInputReplyPreview', () => ({ RoomInputReplyPreview: () => null }));
vi.mock('../matrix/send/roomInputUploadPreparation', () => ({
  createRoomUploadItems: vi.fn(),
}));
vi.mock('./useRoomInputAttachments', () => ({
  useRoomInputAttachments: () => ({
    access: {
      snapshot: () => ({ staged: state.staged, enrolled: [], uploads: state.uploads }),
    },
    board: state.staged.length > 0 ? <div data-testid="upload-board" /> : null,
    hasSendableFiles: hasSendableStagedFiles({
      staged: state.staged,
      uploads: state.uploads,
    }),
    dropZoneVisible: false,
    onEditorChange: vi.fn(),
    onPaste: vi.fn(),
    pickFiles: vi.fn(),
    lostPastes: false,
    dismissLostPastes: vi.fn(),
    settlePastes: () => true,
    isPreparing: state.isPreparing,
    isPreparingNow: () => state.isPreparing,
    prepareForSend: vi.fn(async (_room: unknown, items: unknown[] = []) => items),
  }),
}));
vi.mock('./useRoomInputDraft', () => ({ useRoomInputDraft: () => vi.fn() }));
vi.mock('./useRoomInputUploadTransport', () => ({
  getVoiceMessageContentOptions: () => ({}),
  useRoomInputUploadTransport: () => ({}),
}));
vi.mock('./useRoomInputVoice', () => ({
  useRoomInputVoice: () => ({
    blocksSubmit: () => false,
    hasVoice: state.hasVoice,
    sendAtPress: state.sendAtPress,
    renderRecorder: () => null,
    microphone: null,
    microphoneLabel: 'Record voice',
    microphoneDisabled: false,
    startRecording: () => false,
  }),
}));
vi.mock('./dictation/useRoomInputDictation', () => ({
  useRoomInputDictation: () => ({
    available: false,
    blocksSubmit: false,
    canSend: false,
    active: false,
    disabled: true,
    label: 'Dictate',
    button: null,
    capsule: null,
    start: () => false,
    getLiveStatus: () => 'idle',
    detachForSend: () => undefined,
  }),
}));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.editorProps = undefined;
  state.startSendSession.mockClear();
  state.resetEditor.mockClear();
  state.restoreEditorContent.mockClear();
  state.restoreSentText.mockClear();
  state.commands = {};
  state.commandThread = undefined;
  state.plainText = '@zz';
  state.staged = [];
  state.uploads = [];
  state.hasVoice = false;
  state.isPreparing = false;
  state.sendAtPress.mockReset();
  state.sendAtPress.mockReturnValue(undefined);
});

/** Another conversation view than the room page, as a plugin's thread view. */
const VIEW = 'thread-view';

type ComposerProps = {
  store?: ReturnType<typeof createStore>;
  room?: Room;
  threadId?: string;
  forkFrom?: { roomId?: string; threadId: string; eventId: string };
  threadingEnabled?: boolean;
  /** The key of the conversation view the composer is in, other than the room page. */
  view?: string;
};

/**
 * Mounts the composer holding `document` in `store`, or renders it again with new props, and lets
 * it read the query a key left.
 */
const mountComposer = async (
  document: unknown[] = [],
  {
    store = createStore(),
    room = { roomId: '!room:example.org', name: 'Room' } as unknown as Room,
    view,
    ...props
  }: ComposerProps = {}
) => {
  const { RoomInput } = await import('./RoomInput');
  const element = (
    <Provider store={store}>
      <ConversationViewContext value={view}>
        <RoomInput
          editor={{ children: document } as never}
          fileDropContainerRef={createRef()}
          roomId={room.roomId}
          room={room}
          {...props}
        />
      </ConversationViewContext>
    </Provider>
  );
  act(() => {
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });
  act(() => state.editorProps?.onKeyUp?.());
};

/** Presses Enter in the mounted composer. */
const pressEnter = async () => {
  await act(async () => {
    state.editorProps?.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
  });
};

/** Mounts the composer holding `document` and presses Enter; resolves with whether it sent. */
const pressEnterAfterMention = async (document: unknown[] = []): Promise<boolean> => {
  await mountComposer(document);
  await pressEnter();
  return state.startSendSession.mock.calls.length > 0;
};

importBeforeTests(() => import('./RoomInput'));

describe('composer', () => {
  describe('the mid-turn mode of a text message', () => {
    const text = [{ type: 'paragraph', children: [{ text: 'Tide times?' }] }];
    const sentMode = () =>
      (
        state.startSendSession.mock.calls[0] as unknown as [{ textContent: IContent }] | undefined
      )?.[0].textContent[MID_TURN_MODE_KEY];

    it('is the default from the Chats settings for Enter and a tap on Send', async () => {
      state.mentionHasSuggestions = false;
      await mountComposer(text, { threadId: '$root:example.org' });
      await pressEnter();
      expect(sentMode()).toBe('queue');
      state.startSendSession.mockClear();
      await act(async () => {
        await renderer!.root.findByType(ComposerSendButton).props.onSend();
      });
      expect(sentMode()).toBe('queue');
    });

    it("is the one picked from the Send button's menu", async () => {
      state.mentionHasSuggestions = false;
      await mountComposer(text, { threadId: '$root:example.org' });
      await act(async () => {
        await renderer!.root.findByType(ComposerSendButton).props.onSend('auto');
      });
      expect(sentMode()).toBe('auto');
    });

    it.each(['queue', 'steer', 'auto'])(
      'keeps the explicit %s choice when confirming an unknown command after keyboard navigation',
      async (mode) => {
        state.mentionHasSuggestions = false;
        state.plainText = '/bogus';
        await mountComposer([{ type: 'paragraph', children: [{ text: '/bogus' }] }], {
          threadId: '$root:example.org',
        });
        await act(async () => {
          await renderer!.root.findByType(ComposerSendButton).props.onSend(mode);
        });
        expect(state.startSendSession).not.toHaveBeenCalled();
        act(() => state.editorProps?.onKeyDown?.({ key: 'Tab', preventDefault: vi.fn() }));
        await act(async () => renderer!.root.findByType(Button).props.onClick());
        expect(state.startSendSession).toHaveBeenCalledWith(
          expect.objectContaining({ midTurnMode: mode, explicitMidTurnMode: true })
        );
        expect(sentMode()).toBe(mode);
      }
    );

    it('enables the Send button menu for staged files and distinguishes explicit picks from taps', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      const file = new File(['chart'], 'chart.png', { type: 'image/png' });
      state.staged = [
        { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
      ];
      state.uploads = [{ file, status: UploadStatus.Success, mxc: 'mxc://example.org/chart' }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(false);
      expect(sendButtonProps.hasContent()).toBe(true);
      await act(async () => {
        await sendButtonProps.onSend('steer');
      });
      expect(state.startSendSession).toHaveBeenCalledWith({
        textContent: undefined,
        midTurnMode: 'steer',
        explicitMidTurnMode: true,
      });
      state.startSendSession.mockClear();
      await act(async () => {
        await sendButtonProps.onSend();
      });
      expect(state.startSendSession).toHaveBeenCalledWith({
        textContent: undefined,
        midTurnMode: 'queue',
        explicitMidTurnMode: false,
      });
    });

    it('disables the Send button menu when staged files all have upload errors', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      const file = new File(['huge'], 'huge.bin', { type: 'application/octet-stream' });
      state.staged = [
        { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
      ];
      state.uploads = [{ file, status: UploadStatus.Error, error: new Error('too large') }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(true);
      expect(sendButtonProps.hasContent()).toBe(false);
    });

    it('enables the Send button menu for an active voice recording and passes explicit mode only when picked', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      state.hasVoice = true;
      state.sendAtPress.mockReturnValue(Promise.resolve());
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(false);
      expect(sendButtonProps.hasContent()).toBe(true);
      await act(async () => {
        await sendButtonProps.onSend('steer');
      });
      expect(state.sendAtPress).toHaveBeenCalledWith(expect.any(Function), false, 'steer');
      state.sendAtPress.mockClear();
      await act(async () => {
        await sendButtonProps.onSend();
      });
      expect(state.sendAtPress).toHaveBeenCalledWith(expect.any(Function), false, undefined);
      expect(state.startSendSession).not.toHaveBeenCalled();
    });

    it('marks the Send button empty when there is no text, staged file, or voice recording', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(true);
      expect(sendButtonProps.hasContent()).toBe(false);
    });
  });

  it('names its text box RoomInput for the timeline shortcuts', async () => {
    state.mentionHasSuggestions = true;
    await pressEnterAfterMention();
    expect(state.editorProps?.editableName).toBe('RoomInput');
    expect(state.editorProps?.placeholder).toBeTruthy();
  });

  it('closes the mention menu and the model picker as a side panel hides the conversation', async () => {
    const store = createStore();
    await mountComposer([], { store });
    const mentionMenus = () => renderer!.root.findAllByType(UserMentionAutocomplete).length;
    const pickerHidden = () =>
      renderer!.root.findByType(ThreadModelPicker).props.conversationHidden;
    expect(mentionMenus()).toBe(1);
    expect(pickerHidden()).toBe(false);
    act(() => store.set(conversationBehindPanelAtom, true));
    // Its Tab would pick a completion into the hidden draft.
    expect(mentionMenus()).toBe(0);
    expect(pickerHidden()).toBe(true);
  });

  it("keeps the mention menu and the model picker of another conversation view open as a side panel hides the room's page", async () => {
    const store = createStore();
    store.set(shownConversationViewsAtom, [{ view: VIEW, roomId: '!room:example.org' }]);
    await mountComposer([], { store, view: VIEW });
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(1);
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(false);
  });

  it('keeps @ mention autocomplete and the emoji picker open in a cross-room fork draft registered by view only', async () => {
    const store = createStore();
    // Cross-room fork drafts register their view without roomId/threadId so they do not claim the
    // source thread exists in the target room.
    store.set(shownConversationViewsAtom, [{ view: VIEW }]);
    await mountComposer([], {
      store,
      view: VIEW,
      forkFrom: { roomId: '!source:example.org', threadId: '$root', eventId: '$point' },
    });
    const { ComposerForkDraft } = await import('./RoomInput.css');
    expect(
      renderer!.root.findAll((node) => node.props['data-fork-draft-composer'] === 'true')
    ).toHaveLength(1);
    expect(state.editorProps?.className).toContain(ComposerForkDraft);
    expect(state.editorProps?.placeholder).toBe('Send first message to create fork in Room…');

    const emojiButton = renderer!.root
      .findAllByType(ComposerIconButton)
      .find((button) => String(button.props.label).toLowerCase().includes('emoji'));
    expect(emojiButton).toBeDefined();
    const rect = { x: 10, y: 20, width: 32, height: 32 };
    act(() => {
      emojiButton!.props.onPress({
        currentTarget: { getBoundingClientRect: () => rect },
      });
    });

    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(1);
    expect(renderer!.root.findByType(PopOut).props.anchor).toEqual(rect);
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(false);

    // Unregistering the view (e.g. hiding or folding the draft) clears both autocomplete and picker.
    act(() => store.set(shownConversationViewsAtom, []));
    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(0);
    expect(renderer!.root.findByType(PopOut).props.anchor).toBeUndefined();
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(true);
  });

  it("shows the reply of its own conversation view, not the room page's", async () => {
    const store = createStore();
    const reply = { userId: '@bob:example.org', eventId: '$page', body: 'On the page' };
    store.set(roomIdToReplyDraftAtomFamily('!room:example.org'), reply);
    await mountComposer([], { store, view: VIEW });
    expect(renderer!.root.findAllByType(RoomInputReplyPreview)).toHaveLength(0);
    act(() =>
      store.set(roomIdToReplyDraftAtomFamily(composerStateKey('!room:example.org', VIEW)), {
        ...reply,
        eventId: '$view',
      })
    );
    expect(renderer!.root.findByType(RoomInputReplyPreview).props.replyDraft.eventId).toBe('$view');
  });

  it('leaves Enter to the mention menu while it shows suggestions', async () => {
    state.mentionHasSuggestions = true;
    expect(await pressEnterAfterMention()).toBe(false);
  });

  it('sends on Enter when an @ mention matches nobody', async () => {
    state.mentionHasSuggestions = false;
    expect(await pressEnterAfterMention()).toBe(true);
  });

  describe('slash commands', () => {
    const typed = [
      { type: 'paragraph', children: [{ text: '/invite @bob:example.org -r come in' }] },
    ];
    const withInvite = (run: SlashCommand['run']) => {
      state.mentionHasSuggestions = false;
      state.commands = {
        invite: { name: 'invite', source: 'app', description: 'Invite user to room.', run },
      };
    };
    const alerts = () =>
      renderer?.root.findAll((node) => node.props.role === 'alert').map((node) => node.props);

    it('runs an acting command with its arguments instead of sending a message', async () => {
      const run = vi.fn(async () => undefined);
      withInvite(run);
      expect(await pressEnterAfterMention(typed)).toBe(false);
      expect(run).toHaveBeenCalledWith('@bob:example.org -r come in');
      expect(state.resetEditor).toHaveBeenCalled();
      expect(state.restoreSentText).not.toHaveBeenCalled();
      expect(alerts()).toEqual([]);
    });

    it('gives the text back with the reason when the command fails', async () => {
      withInvite(vi.fn(async () => Promise.reject(new Error('You are not allowed to invite'))));
      expect(await pressEnterAfterMention(typed)).toBe(false);
      // Through the send controller, which puts it in the editor only while that still shows the
      // conversation the command was typed in.
      expect(state.restoreSentText).toHaveBeenCalledWith(
        { roomId: expect.any(String), threadId: undefined },
        typed
      );
      expect(JSON.stringify(alerts())).toContain('You are not allowed to invite');
    });

    it('sends an unknown /word as a message', async () => {
      withInvite(vi.fn(async () => undefined));
      const path = [{ type: 'paragraph', children: [{ text: '/usr/bin is on the path' }] }];
      expect(await pressEnterAfterMention(path)).toBe(true);
    });

    it("sends a MindRoom command, which the room's agents answer, as a message", async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        schedule: {
          name: 'schedule',
          source: 'mindroom',
          description: 'Schedule a task for later execution.',
        },
        list_schedules: {
          name: 'list_schedules',
          source: 'mindroom',
          description: 'List all scheduled tasks.',
        },
      };
      const schedule = [{ type: 'paragraph', children: [{ text: '/schedule in 5 min do x' }] }];
      expect(await pressEnterAfterMention(schedule)).toBe(true);
      expect(alerts()).toEqual([]);
      state.startSendSession.mockClear();
      const list = [{ type: 'paragraph', children: [{ text: '/list_schedules' }] }];
      expect(await pressEnterAfterMention(list)).toBe(true);
    });

    it('sends a MindRoom command a phone keyboard capitalized, as typed', async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        schedule: {
          name: 'schedule',
          source: 'mindroom',
          description: 'Schedule a task for later execution.',
        },
      };
      const typedSchedule = [{ type: 'paragraph', children: [{ text: '/Schedule in 5 min x' }] }];
      expect(await pressEnterAfterMention(typedSchedule)).toBe(true);
      expect(alerts()).toEqual([]);
    });

    it('sends another spelling MindRoom reads of a command, as typed', async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        auto_approve: {
          name: 'auto_approve',
          source: 'mindroom',
          description: 'Auto-approve tool calls.',
        },
      };
      const autoApprove = [{ type: 'paragraph', children: [{ text: '/auto-approve off' }] }];
      expect(await pressEnterAfterMention(autoApprove)).toBe(true);
      expect(alerts()).toEqual([]);
    });

    it('keeps a /word that is no command unsent, with a notice', async () => {
      withInvite(vi.fn(async () => undefined));
      for (const text of ['/zz', '/list_jobs']) {
        expect(
          await pressEnterAfterMention([{ type: 'paragraph', children: [{ text }] }]),
          text
        ).toBe(false);
        expect(JSON.stringify(alerts()), text).toContain(`${text} is not a command`);
      }
    });

    describe("a plugin's command in a thread", () => {
      const greeting = [{ type: 'paragraph', children: [{ text: '/greet Hi' }] }];
      const LOCAL_ROOT = '~!room:example.org:txn-root';
      /** The threads `/greet` ran in, as the composer's commands knew them when it ran. */
      let ranIn: Array<string | undefined>;
      const invite = vi.fn(async () => undefined);
      beforeEach(() => {
        ranIn = [];
        invite.mockClear();
        state.mentionHasSuggestions = false;
        const greet = async () => {
          ranIn.push(state.commandThread);
        };
        state.commands = {
          greet: {
            name: 'greet',
            source: 'app',
            description: 'Greets.',
            run: greet,
            inThread: true,
          },
          invite: {
            name: 'invite',
            source: 'app',
            description: 'Invite user to room.',
            run: invite,
          },
        };
      });
      /** A room whose message `LOCAL_ROOT` waits for the server, which gives it `$root`. */
      const roomWithPendingRoot = () => {
        let rootId = LOCAL_ROOT;
        const root = { status: EventStatus.SENDING, getId: () => rootId };
        const room = {
          roomId: '!room:example.org',
          name: 'Room',
          findEventById: (eventId: string) => (eventId === rootId ? root : undefined),
        } as unknown as Room;
        const confirm = () => {
          rootId = '$root:example.org';
        };
        return { room, confirm };
      };

      it('runs in the thread the composer writes to, and outside it in a classic timeline', async () => {
        await mountComposer(greeting, { threadId: '$root:example.org' });
        await pressEnter();
        await mountComposer(greeting, { threadId: '$root:example.org', threadingEnabled: false });
        await pressEnter();
        expect(ranIn).toEqual(['$root:example.org', undefined]);
        expect(state.startSendSession).not.toHaveBeenCalled();
      });

      it("waits for a root the server has not confirmed, then runs once in the root's own ID", async () => {
        const { room, confirm } = roomWithPendingRoot();
        const store = createStore();
        await mountComposer(greeting, { store, room, threadId: LOCAL_ROOT });
        await pressEnter();
        await pressEnter();
        expect(ranIn).toEqual([]);
        // The text stays in the composer while it waits, as a message's does.
        expect(state.resetEditor).not.toHaveBeenCalled();

        confirm();
        await mountComposer(greeting, { store, room, threadId: '$root:example.org' });
        expect(ranIn).toEqual(['$root:example.org']);
      });

      it('leaves a built-in command that acts to run at once there', async () => {
        const { room } = roomWithPendingRoot();
        const typed = [{ type: 'paragraph', children: [{ text: '/invite @bob:example.org' }] }];
        await mountComposer(typed, { room, threadId: LOCAL_ROOT });
        await pressEnter();
        expect(invite).toHaveBeenCalledWith('@bob:example.org');
      });
    });
  });

  it('blocks Enter submit while attachments are preparing and resumes once ready', async () => {
    state.mentionHasSuggestions = false;
    state.isPreparing = true;
    const text = [{ type: 'paragraph', children: [{ text: 'Caption' }] }];
    await mountComposer(text);
    await pressEnter();
    expect(state.startSendSession).not.toHaveBeenCalled();

    state.isPreparing = false;
    await mountComposer(text);
    await pressEnter();
    expect(state.startSendSession).toHaveBeenCalledTimes(1);
  });
});
