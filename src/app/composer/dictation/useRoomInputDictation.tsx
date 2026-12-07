import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAtomValue, useStore, type createStore } from 'jotai';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  Editor as SlateEditor,
  Transforms,
  type BaseRange,
  type Editor,
  type RangeRef,
} from 'slate';
import { ReactEditor } from 'slate-react';
import { callStartingAtom, isCallLive, useInCall } from '../../calls/callStore';
import { resolveComputerApiUrl } from '../../computer/api';
import { computerOwnsKeyboardEvent, computerOwnsKeyboardFocus } from '../../computer/computerFocus';
import { restoreEditorContent } from '../../editor/utils';
import { isLocalEchoEventId } from '../../event-store/threads/threadRouteUtils';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { prepareNativeIOSSpeech, shouldUseNativeIOSMicrophone } from '../../native/nativeAudio';
import type { TUploadItem } from '../../matrix/state/upload';
import { settingsAtom } from '../../preferences/settings';
import { useSettingValue } from '../../preferences/useSettingValue';
import { openOverlay } from '../../shortcuts/shortcutDom';
import { shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { isComposingKey, matchesShortcut } from '../../shortcuts/shortcuts';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { deleteCapture, releaseCapture } from '../capture/captureJournal';
import { DiscardCaptureDialog } from '../capture/DiscardCaptureDialog';
import {
  captureAccountGuard,
  captureDiscardsInFlightAtom,
  claimLiveDictation,
  clearLiveCapture,
  discardLiveCapture,
  liveCaptureAtom,
  instructionMicAtom,
  shouldConfirmCaptureDiscard,
  trackCaptureDiscard,
} from '../capture/liveCapture';
import { isComposerShown, pickComposerTarget } from '../composerTarget';
import { type CommandProblem, unknownCommandProblem } from '../slashCommandQuery';
import { ComposerIconButton } from '../RoomInput.css';
import {
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  roomIdToMsgDraftAtomFamily,
  voiceAutoSendPendingAtom,
  type DetachedDictationSend,
  type IReplyDraft,
} from '../roomInputDrafts';
import { voiceDraftRestoresAtom } from '../voice/savedVoiceDraft';
import { DictationClient } from './api';
import { ConnectedDictationCapsule, noopSubscribe } from './DictationCapsule';
import {
  getMountedOwner,
  mergeDictatedDoc,
  registerMountedDictationOwner,
  type CreateVoiceUploadItems,
} from './dictationSendHandoff';
import type {
  DictationPhase,
  DictationSession,
  DictationSessionOptions,
  DictationTranscriber,
} from './dictationSession';
import { insertDictatedText } from './insertDictatedText';
import {
  createNativeIOSDictationTranscriber,
  NATIVE_IOS_DICTATION_ORIGIN,
} from './nativeIOSDictationTranscriber';
import {
  dictationRestoresAtom,
  getDictationSessionId,
  startLiveDictation,
} from './startLiveDictation';
import { useDictationServer } from './useDictationServer';

export type UseRoomInputDictationOptions = {
  editor: Editor;
  roomId: string;
  threadId?: string;
  /** Whether this composer writes a thread (used to prioritize Mod+Shift+D). */
  thread?: boolean;
  /** Home and fork composers do not start a saved-voice restore of their own. */
  voiceRestoreEnabled?: boolean;
  ownerKey: string;
  /** Stable composer key across remounts for detached Finish & Send recovery; defaults to ownerKey. */
  sendKey?: string;
  /** Persisted message draft key for mid-Finish unmounted delivery; defaults to sendKey. */
  draftKey?: string;
  rootRef: RefObject<HTMLElement | null>;
  containerRef?: RefObject<HTMLElement | null>;
  createSession?: (opts: DictationSessionOptions) => DictationSession;
  onCommandProblem?: (problem: CommandProblem) => void;
  prepareVoiceUploadItems?: CreateVoiceUploadItems;
  appendAttachments?: (roomId: string, items: TUploadItem[]) => void;
  restoreAttachments?: (roomId: string, items: TUploadItem[]) => void;
  restoreReplyDraft?: (replyDraft: IReplyDraft) => void;
  saveDraft?: () => void;
};

export type RoomInputDictationFeature = {
  instructionTranscriber?: () => DictationTranscriber;
  canStartInstruction?: () => boolean;
  available: boolean;
  blocksSubmit: boolean;
  canSend: boolean;
  active: boolean;
  disabled: boolean;
  label: string;
  button: ReactNode;
  capsule: ReactNode;
  start: () => boolean;
  getLiveStatus: () => 'idle' | 'sendable' | 'blocked';
  detachForSend: () => { session: DictationSession; savedSelection: BaseRange | null } | undefined;
};

type JotaiStore = ReturnType<typeof createStore>;

type DictationComposerEntry = {
  store: JotaiStore;
  root: () => HTMLElement | null;
  container?: () => HTMLElement | null;
  thread: boolean;
  confirmed: () => boolean;
  showingLive: () => boolean;
  startFromShortcut: () => boolean;
  finish: () => void;
};

type DiscardTarget =
  | { readonly kind: 'live'; readonly session: DictationSession; readonly restoreFocus: boolean }
  | { readonly kind: 'detached'; readonly entry: DetachedDictationSend };

type SessionSelectionRef = {
  readonly session: DictationSession;
  readonly rangeRef: RangeRef;
};

const keepTextFocus = (event: MouseEvent) => event.preventDefault();

const mountedComposers = new Set<DictationComposerEntry>();

const matchesOriginApiUrl = (
  sessionOriginApiUrl: string | undefined,
  composerApiUrl: string | undefined
): boolean => {
  if (sessionOriginApiUrl === undefined) return true;
  if (composerApiUrl === NATIVE_IOS_DICTATION_ORIGIN) return sessionOriginApiUrl === composerApiUrl;
  if (composerApiUrl === undefined) return false;
  const normalizedOrigin = resolveComputerApiUrl(sessionOriginApiUrl);
  return (
    normalizedOrigin !== undefined && normalizedOrigin === resolveComputerApiUrl(composerApiUrl)
  );
};

const nativeMicrophoneBusy = (store: ReturnType<typeof createStore>): boolean =>
  shouldUseNativeIOSMicrophone() && isCallLive(store);

const onDictationShortcutCapture = (event: KeyboardEvent): void => {
  if (event.defaultPrevented || event.repeat || isComposingKey(event)) return;
  if (!matchesShortcut(event, 'dictate')) return;
  if (computerOwnsKeyboardEvent(event) || computerOwnsKeyboardFocus() || openOverlay() !== 'none') {
    return;
  }

  const visible = [...mountedComposers].reverse().filter((entry) => isComposerShown(entry.root()));
  if (visible.length === 0) return;

  const focused = document.activeElement;
  const liveOwner = visible.find((entry) => entry.store.get(liveCaptureAtom) !== undefined);
  const liveCapture = liveOwner?.store.get(liveCaptureAtom);

  if (liveOwner && liveCapture !== undefined) {
    if (liveCapture.kind !== 'dictation') return;
    const { phase } = liveCapture.session.getSnapshot();
    if (phase !== 'recording' && phase !== 'paused') return;
    const candidates = visible.filter(
      (entry) => entry.store === liveOwner.store && entry.showingLive()
    );
    const winner = pickComposerTarget(candidates, focused);
    if (!winner) return;
    event.preventDefault();
    winner.finish();
    return;
  }

  const winner = pickComposerTarget(visible, focused);
  if (!winner || !winner.confirmed()) return;
  event.preventDefault();
  winner.startFromShortcut();
};

const registerDictationComposer = (entry: DictationComposerEntry): (() => void) => {
  if (mountedComposers.size === 0 && typeof window !== 'undefined') {
    window.addEventListener('keydown', onDictationShortcutCapture, true);
  }
  mountedComposers.add(entry);
  return () => {
    mountedComposers.delete(entry);
    if (mountedComposers.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('keydown', onDictationShortcutCapture, true);
    }
  };
};

const selectEndIfUnselected = (editor: Editor): void => {
  if (editor.selection) return;
  const pendingMarks = editor.marks;
  Transforms.select(editor, SlateEditor.end(editor, []));
  if (pendingMarks) editor.marks = pendingMarks;
};

const isEditorFocused = (editor: Editor, rootRef: RefObject<HTMLElement | null>): boolean => {
  const activeEl = document.activeElement;
  try {
    if (ReactEditor.isFocused(editor)) return true;
    return Boolean(activeEl && ReactEditor.toDOMNode(editor, editor).contains(activeEl));
  } catch {
    // Editor may not be attached to a DOM tree in headless unit tests.
    return Boolean(activeEl && rootRef.current?.contains(activeEl) && !activeEl.closest('button'));
  }
};

export const useRoomInputDictation = ({
  editor,
  roomId,
  threadId,
  thread = threadId !== undefined,
  voiceRestoreEnabled = true,
  ownerKey,
  sendKey = ownerKey,
  draftKey = sendKey,
  rootRef,
  containerRef,
  createSession,
  onCommandProblem,
  prepareVoiceUploadItems,
  appendAttachments,
  restoreAttachments,
  restoreReplyDraft,
  saveDraft,
}: UseRoomInputDictationOptions): RoomInputDictationFeature => {
  const { t } = useTranslation();
  const store = useStore();
  const inCall = useInCall();
  const callStarting = useAtomValue(callStartingAtom);
  const microphonePriority = useSettingValue(settingsAtom, 'iosMicrophonePriority');
  const nativeCallBusy =
    shouldUseNativeIOSMicrophone(microphonePriority) && (inCall || !!callStarting);
  const mx = useOptionalMatrixClient();
  const userId = mx?.getUserId() ?? undefined;
  const sessionId = getDictationSessionId(mx);
  const { available, confirmed, temporarilyUnavailable, mode, nativeLocale, apiUrl, sessions } =
    useDictationServer(roomId);
  const provider = useMemo(() => {
    if (!confirmed) return undefined;
    if (mode === 'native-ios') {
      return {
        createClient: () => createNativeIOSDictationTranscriber(nativeLocale),
        originApiUrl: NATIVE_IOS_DICTATION_ORIGIN,
        warmSpeech: () => void prepareNativeIOSSpeech(nativeLocale).catch(() => undefined),
      };
    }
    if (!sessions) return undefined;
    return { createClient: () => new DictationClient(sessions), originApiUrl: apiUrl };
  }, [apiUrl, confirmed, mode, nativeLocale, sessions]);
  const detachedSends = useAtomValue(detachedDictationSendsAtom);
  const detachedEntry = detachedSends.get(sendKey);
  const liveCapture = useAtomValue(liveCaptureAtom);
  const instructionMic = useAtomValue(instructionMicAtom);
  const liveSession = liveCapture?.kind === 'dictation' ? liveCapture.session : undefined;
  const voiceAutoSendPending = useAtomValue(voiceAutoSendPendingAtom);
  const dictationRestores = useAtomValue(dictationRestoresAtom);
  const voiceDraftRestores = useAtomValue(voiceDraftRestoresAtom);
  const discardInFlight = useAtomValue(captureDiscardsInFlightAtom) > 0;
  const [localNotice, setLocalNotice] = useState<string>();
  const [voiceFallbackPending, setVoiceFallbackPending] = useState(false);
  const [voiceFallbackError, setVoiceFallbackError] = useState<string>();
  const [discardTarget, setDiscardTarget] = useState<DiscardTarget>();
  const discardTargetRef = useLatestRef(discardTarget);
  const voiceFallbackPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeSendKeyRef = useLatestRef(sendKey);

  const selectionRef = useRef<SessionSelectionRef | null>(null);
  const finishingSessionRef = useRef<DictationSession | null>(null);
  const pendingButtonFocusRef = useRef<boolean | undefined>(undefined);
  const shouldRestoreFocusRef = useRef(false);
  const callbacksRef = useLatestRef({
    createSession,
    onCommandProblem,
    prepareVoiceUploadItems,
    appendAttachments,
    restoreAttachments,
    restoreReplyDraft,
    saveDraft,
    t,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showingLive = detachedEntry === undefined && liveSession !== undefined;
  const displaySession = detachedEntry?.session ?? liveSession;
  // Only the capsule needs each tick. RoomInput needs the phase and whether to show an idle error.
  const subscribe = displaySession?.subscribe ?? noopSubscribe;
  const getPhase = (): DictationPhase => displaySession?.getSnapshot().phase ?? 'idle';
  const getHasSessionError = (): boolean =>
    displaySession?.getSnapshot().errorMessage !== undefined;
  const displayPhase = useSyncExternalStore(subscribe, getPhase, getPhase);
  const hasSessionError = useSyncExternalStore(subscribe, getHasSessionError, getHasSessionError);
  const livePhase = showingLive ? displayPhase : 'idle';

  const clearSelectionRef = useCallback(() => {
    selectionRef.current?.rangeRef.unref();
    selectionRef.current = null;
  }, []);

  const consumeSelectionRef = useCallback((targetSession: DictationSession): BaseRange | null => {
    const entry = selectionRef.current;
    selectionRef.current = null;
    if (!entry) return null;
    const range = entry.rangeRef.unref();
    return entry.session === targetSession ? range : null;
  }, []);

  const consumeRestoreFocus = useCallback((): boolean => {
    const shouldRestore = shouldRestoreFocusRef.current;
    shouldRestoreFocusRef.current = false;
    if (!shouldRestore) return false;
    const activeEl = document.activeElement;
    return !activeEl || activeEl === document.body || Boolean(rootRef.current?.contains(activeEl));
  }, [rootRef]);

  const focusEditor = useCallback(() => {
    try {
      selectEndIfUnselected(editor);
      ReactEditor.focus(editor);
    } catch {
      // Editor may not be attached to a DOM tree in headless unit tests.
    }
  }, [editor]);

  const restoresPending = useCallback(
    (dictRestores = dictationRestores, voiceRestores = voiceDraftRestores): boolean =>
      (sessionId !== undefined && dictRestores.get(sessionId) != null) ||
      (userId !== undefined && voiceRestores.get(userId) != null),
    [dictationRestores, sessionId, userId, voiceDraftRestores]
  );

  const canStartInstruction = () =>
    !store.get(liveCaptureAtom) &&
    !store.get(instructionMicAtom) &&
    !nativeMicrophoneBusy(store) &&
    !store.get(voiceAutoSendPendingAtom) &&
    !restoresPending(store.get(dictationRestoresAtom), store.get(voiceDraftRestoresAtom)) &&
    // An absent voice journal entry only implies pending startup when this composer restores it.
    (!voiceRestoreEnabled ||
      userId === undefined ||
      store.get(voiceDraftRestoresAtom).get(userId) === null);

  // Release any saved Slate RangeRef once its owning session changes or ends elsewhere.
  useEffect(() => {
    if (
      selectionRef.current &&
      selectionRef.current.session !== liveSession &&
      selectionRef.current.session !== finishingSessionRef.current
    ) {
      clearSelectionRef();
    }
    if (!liveSession && !finishingSessionRef.current && !discardTargetRef.current) {
      shouldRestoreFocusRef.current = false;
    }
    setVoiceFallbackError(undefined);
  }, [clearSelectionRef, discardTargetRef, liveSession]);

  useEffect(() => {
    if (livePhase !== 'failed') setVoiceFallbackError(undefined);
  }, [livePhase]);

  // A recovered or failed detached session can bind only to its original provider, if known.
  // Check all detached sends so opening another room can supply the matching provider.
  useEffect(() => {
    if (!provider) return;
    const bindMatchingSession = (session: DictationSession | undefined) => {
      if (
        session &&
        !session.hasClient() &&
        matchesOriginApiUrl(session.getOriginApiUrl(), provider.originApiUrl)
      ) {
        session.attachClient(provider.createClient(), roomId, provider.originApiUrl);
      }
    };
    bindMatchingSession(liveSession);
    detachedSends.forEach((entry) => {
      if (entry.status === 'failed') {
        bindMatchingSession(entry.session);
      }
    });
  }, [detachedSends, liveSession, provider, roomId]);

  // Register this mounted composer so background Finish (✓) and Finish & Send reach a live view.
  useEffect(() => {
    setLocalNotice(undefined);
    if (store.get(detachedDictationErrorAtom)?.ownerKey === sendKey) {
      store.set(detachedDictationErrorAtom, undefined);
    }
    const unregister = registerMountedDictationOwner(store, sendKey, {
      insertDictatedText: (text, focus, targetSession) => {
        const savedSelection = consumeSelectionRef(targetSession);
        const canFocus =
          focus &&
          (!document.activeElement ||
            document.activeElement === document.body ||
            Boolean(rootRef.current?.contains(document.activeElement)));
        if (insertDictatedText(editor, text, savedSelection, { focus: canFocus })) {
          callbacksRef.current.saveDraft?.();
        }
      },
      restoreText: (fragment) => {
        restoreEditorContent(editor, fragment);
        callbacksRef.current.saveDraft?.();
      },
      restoreReplyDraft: (reply) => callbacksRef.current.restoreReplyDraft?.(reply),
      restoreAttachments: (targetRoomId, items) =>
        callbacksRef.current.restoreAttachments?.(targetRoomId, items),
      onCommandProblem: (unknownCommand, explicitMode) => {
        callbacksRef.current.onCommandProblem?.(
          unknownCommandProblem(callbacksRef.current.t, unknownCommand, explicitMode)
        );
      },
      onNoSpeech: () => setLocalNotice(callbacksRef.current.t('composer.dictation.noSpeech')),
    });
    return () => {
      unregister();
      finishingSessionRef.current = null;
      shouldRestoreFocusRef.current = false;
      pendingButtonFocusRef.current = undefined;
      clearSelectionRef();
    };
  }, [callbacksRef, clearSelectionRef, consumeSelectionRef, editor, rootRef, sendKey, store]);

  const start = useCallback(
    ({ fromShortcut = false }: { fromShortcut?: boolean } = {}): boolean => {
      const pendingFocus = pendingButtonFocusRef.current;
      pendingButtonFocusRef.current = undefined;
      if (!provider) return false;
      if (nativeMicrophoneBusy(store)) return false;
      if (
        store.get(liveCaptureAtom) !== undefined ||
        store.get(instructionMicAtom) !== undefined ||
        store.get(voiceAutoSendPendingAtom) ||
        store.get(detachedDictationSendsAtom).has(sendKey) ||
        restoresPending(store.get(dictationRestoresAtom), store.get(voiceDraftRestoresAtom))
      ) {
        return false;
      }
      setLocalNotice(undefined);
      clearSelectionRef();
      if (fromShortcut) {
        try {
          selectEndIfUnselected(editor);
        } catch {
          // Editor may have an uninitialized tree in headless unit tests.
        }
      }
      const initialSelection = editor.selection;
      shouldRestoreFocusRef.current = fromShortcut
        ? true
        : (pendingFocus ?? isEditorFocused(editor, rootRef));
      const startPromise = startLiveDictation(store, {
        client: provider.createClient(),
        roomId,
        originApiUrl: provider.originApiUrl,
        sessionId,
        createSession: callbacksRef.current.createSession,
      });
      provider.warmSpeech?.();
      const startedCapture = store.get(liveCaptureAtom);
      const startedSession =
        startedCapture?.kind === 'dictation' ? startedCapture.session : undefined;
      if (startedSession && initialSelection) {
        selectionRef.current = {
          session: startedSession,
          rangeRef: SlateEditor.rangeRef(editor, initialSelection),
        };
      }
      if (fromShortcut) focusEditor();
      void startPromise.then((started) => {
        if (started) return;
        if (!startedSession || selectionRef.current?.session === startedSession) {
          clearSelectionRef();
        }
        const current = store.get(liveCaptureAtom);
        if (!current || current.session === startedSession) {
          shouldRestoreFocusRef.current = false;
        }
      });
      return true;
    },
    [
      callbacksRef,
      clearSelectionRef,
      editor,
      focusEditor,
      provider,
      restoresPending,
      roomId,
      rootRef,
      sendKey,
      sessionId,
      store,
    ]
  );

  const getLiveStatus = useCallback((): 'idle' | 'sendable' | 'blocked' => {
    const currentDetached = store.get(detachedDictationSendsAtom).get(sendKey);
    if (currentDetached) {
      return currentDetached.status === 'sending' ? 'blocked' : 'idle';
    }
    const current = store.get(liveCaptureAtom);
    if (current?.kind !== 'dictation') return 'idle';
    const phase = current.session.getSnapshot().phase;
    if (phase === 'idle') return 'idle';
    if ((phase === 'recording' || phase === 'paused') && !isLocalEchoEventId(threadId)) {
      return 'sendable';
    }
    return 'blocked';
  }, [sendKey, store, threadId]);

  const detachForSend = useCallback(() => {
    if (store.get(detachedDictationSendsAtom).has(sendKey)) return undefined;
    if (isLocalEchoEventId(threadId)) return undefined;
    const current = store.get(liveCaptureAtom);
    if (current?.kind !== 'dictation') return undefined;
    const claimed = claimLiveDictation(store, current.session);
    if (!claimed) return undefined;
    shouldRestoreFocusRef.current = false;
    pendingButtonFocusRef.current = undefined;
    const savedSelection =
      consumeSelectionRef(claimed) ?? (editor.selection ? structuredClone(editor.selection) : null);
    return { session: claimed, savedSelection };
  }, [consumeSelectionRef, editor, sendKey, store, threadId]);

  const completeLiveDictation = useCallback(
    (session: DictationSession, action: 'finish' | 'retry') => {
      if (selectionRef.current && selectionRef.current.session !== session) {
        clearSelectionRef();
      }
      if (!selectionRef.current && editor.selection) {
        selectionRef.current = {
          session,
          rangeRef: SlateEditor.rangeRef(editor, editor.selection),
        };
      }
      finishingSessionRef.current = session;
      const wantedFocus = shouldRestoreFocusRef.current;
      shouldRestoreFocusRef.current = false;
      const sameAccount = captureAccountGuard(store);
      const targetSendKey = sendKey;
      const targetDraftKey = draftKey;
      const promise = action === 'finish' ? session.finish() : session.retryFailed();
      void promise
        .then((result) => {
          if (result.status === 'completed') {
            if (!sameAccount()) {
              if (selectionRef.current?.session === session) clearSelectionRef();
              if (result.journalId) releaseCapture(result.journalId);
              return;
            }
            if (result.text.trim().length > 0) {
              const owner = getMountedOwner(store, targetSendKey);
              if (owner) {
                owner.insertDictatedText(result.text, wantedFocus, session);
              } else {
                const draftAtom = roomIdToMsgDraftAtomFamily(targetDraftKey);
                const currentDraft = store.get(draftAtom);
                const merged = mergeDictatedDoc(currentDraft, result.text, null, null);
                store.set(draftAtom, merged.children);
              }
            } else if (selectionRef.current?.session === session) {
              clearSelectionRef();
            }
            const { journalId } = result;
            if (journalId) {
              void trackCaptureDiscard(store, () =>
                deleteCapture(journalId).catch(() => undefined)
              );
            }
            clearLiveCapture(store, session);
          } else if (result.status === 'cancelled') {
            if (!sameAccount()) {
              if (selectionRef.current?.session === session) clearSelectionRef();
              return;
            }
            shouldRestoreFocusRef.current = false;
            if (selectionRef.current?.session === session) clearSelectionRef();
            clearLiveCapture(store, session);
          }
        })
        .finally(() => {
          if (finishingSessionRef.current === session) {
            finishingSessionRef.current = null;
          }
        });
    },
    [clearSelectionRef, draftKey, editor, sendKey, store]
  );

  const getLiveDictationSession = useCallback((): DictationSession | undefined => {
    const current = store.get(liveCaptureAtom);
    return current?.kind === 'dictation' ? current.session : undefined;
  }, [store]);

  const handleFinish = useCallback(() => {
    const current = getLiveDictationSession();
    if (!current) return;
    const { phase } = current.getSnapshot();
    if (phase !== 'recording' && phase !== 'paused') return;
    completeLiveDictation(current, 'finish');
  }, [completeLiveDictation, getLiveDictationSession]);

  const handleRetry = useCallback(() => {
    const current = getLiveDictationSession();
    if (!current || current.getSnapshot().phase !== 'failed') return;
    completeLiveDictation(current, 'retry');
  }, [completeLiveDictation, getLiveDictationSession]);

  const handleAttachAsVoice = async () => {
    if (voiceFallbackPendingRef.current) return;
    const prepareItems = callbacksRef.current.prepareVoiceUploadItems;
    const appendItems = callbacksRef.current.appendAttachments;
    if (!prepareItems || !appendItems) return;
    const current = getLiveDictationSession();
    if (!current || current.getSnapshot().phase !== 'failed') return;

    voiceFallbackPendingRef.current = true;
    setVoiceFallbackPending(true);
    setVoiceFallbackError(undefined);
    const sameAccount = captureAccountGuard(store);
    const isStillActiveTarget = () =>
      sameAccount() &&
      mountedRef.current &&
      activeSendKeyRef.current === sendKey &&
      store.get(liveCaptureAtom)?.session === current &&
      current.getSnapshot().phase === 'failed';
    try {
      const voiceAudio = await current.buildVoiceAudio();
      if (!isStillActiveTarget()) return;
      if (!voiceAudio) {
        setVoiceFallbackError('Could not prepare voice message.');
        return;
      }
      const items = await prepareItems(voiceAudio.file, voiceAudio.duration, voiceAudio.waveform);
      const failedItem = items.find((item) => item.prepError);
      if (failedItem?.prepError) throw failedItem.prepError;
      if (items.length === 0) throw new Error('Could not prepare voice message.');
      if (!isStillActiveTarget()) return;

      appendItems(roomId, items);
      const shouldFocus = consumeRestoreFocus();
      const savedSelection = consumeSelectionRef(current);
      if (voiceAudio.missingAudioPartialText) {
        if (
          insertDictatedText(editor, voiceAudio.missingAudioPartialText, savedSelection, {
            focus: shouldFocus,
          })
        ) {
          callbacksRef.current.saveDraft?.();
        }
      } else if (shouldFocus) {
        focusEditor();
      }

      const { journalId } = current.completeVoiceFallback();
      if (journalId) {
        void trackCaptureDiscard(store, () => deleteCapture(journalId).catch(() => undefined));
      }
      clearLiveCapture(store, current);
    } catch (error) {
      if (isStillActiveTarget()) {
        setVoiceFallbackError(
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : 'Could not prepare voice message.'
        );
      }
    } finally {
      voiceFallbackPendingRef.current = false;
      if (mountedRef.current) setVoiceFallbackPending(false);
    }
  };

  const handleInsertPartial = useCallback(() => {
    const current = getLiveDictationSession();
    if (!current) return;
    const { text, journalId } = current.takePartialText();
    if (
      insertDictatedText(editor, text, consumeSelectionRef(current), {
        focus: consumeRestoreFocus(),
      })
    ) {
      callbacksRef.current.saveDraft?.();
    }
    if (journalId) {
      void trackCaptureDiscard(store, () => deleteCapture(journalId).catch(() => undefined));
    }
    clearLiveCapture(store, current);
  }, [
    callbacksRef,
    consumeRestoreFocus,
    consumeSelectionRef,
    editor,
    getLiveDictationSession,
    store,
  ]);

  const handleRequestDiscardLive = useCallback(() => {
    const current = getLiveDictationSession();
    if (!current) return;
    const snap = current.getSnapshot();
    if (snap.phase === 'idle') return;
    if (!shouldConfirmCaptureDiscard(snap.elapsedMs)) {
      clearSelectionRef();
      const shouldFocus = consumeRestoreFocus();
      void discardLiveCapture(store, current).then(() => {
        if (shouldFocus) focusEditor();
      });
      return;
    }
    setDiscardTarget({
      kind: 'live',
      session: current,
      restoreFocus: consumeRestoreFocus(),
    });
  }, [clearSelectionRef, consumeRestoreFocus, focusEditor, getLiveDictationSession, store]);

  const handleRequestDiscardDetached = useCallback(() => {
    if (
      detachedEntry?.status !== 'failed' ||
      store.get(detachedDictationSendsAtom).get(sendKey) !== detachedEntry
    )
      return;
    if (shouldConfirmCaptureDiscard(detachedEntry.session.getSnapshot().elapsedMs)) {
      setDiscardTarget({ kind: 'detached', entry: detachedEntry });
    } else {
      void trackCaptureDiscard(store, detachedEntry.discard);
    }
  }, [detachedEntry, sendKey, store]);

  const handleCancelDiscard = useCallback(() => {
    setDiscardTarget((prev) => {
      if (prev?.kind === 'live' && prev.restoreFocus) {
        shouldRestoreFocusRef.current = true;
      }
      return undefined;
    });
  }, []);

  const handleConfirmDiscard = useCallback(async (): Promise<void> => {
    const target = discardTargetRef.current;
    if (!target) return;
    try {
      if (target.kind === 'live') {
        const current = store.get(liveCaptureAtom);
        if (current?.kind !== 'dictation' || current.session !== target.session) return;
        clearSelectionRef();
        await discardLiveCapture(store, target.session);
        if (target.restoreFocus) focusEditor();
      } else {
        if (store.get(detachedDictationSendsAtom).get(sendKey) !== target.entry) return;
        await trackCaptureDiscard(store, target.entry.discard);
      }
    } finally {
      setDiscardTarget(undefined);
    }
  }, [clearSelectionRef, discardTargetRef, focusEditor, sendKey, store]);

  const handlePause = useCallback(() => {
    void liveSession?.pause();
  }, [liveSession]);

  const handleResume = useCallback(() => {
    if (nativeMicrophoneBusy(store)) return;
    void liveSession?.resume();
  }, [liveSession, store]);

  const handleDismissError = useCallback(() => {
    setLocalNotice(undefined);
    liveSession?.clearError();
  }, [liveSession]);

  // Register this composer for single-winner Mod+Shift+D resolution.
  const composerEntryRef = useRef<DictationComposerEntry>({} as DictationComposerEntry);
  Object.assign(composerEntryRef.current, {
    store,
    root: () => rootRef.current,
    container: () => containerRef?.current ?? null,
    thread,
    confirmed: () => confirmed,
    showingLive: () =>
      !store.get(detachedDictationSendsAtom).has(sendKey) &&
      store.get(liveCaptureAtom)?.kind === 'dictation',
    startFromShortcut: () => start({ fromShortcut: true }),
    finish: handleFinish,
  });

  useEffect(() => registerDictationComposer(composerEntryRef.current), []);

  // Escape in a focused composer acts like Discard, even in rooms where dictation cannot start.
  useEffect(() => {
    if (
      !showingLive ||
      (livePhase !== 'requesting' && livePhase !== 'recording' && livePhase !== 'paused')
    ) {
      return undefined;
    }
    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented || isComposingKey(event)) return;
      if (
        event.key === 'Escape' &&
        discardTargetRef.current === undefined &&
        rootRef.current?.contains(document.activeElement) &&
        rootRef.current.querySelector('[role="listbox"]') === null &&
        openOverlay() === 'none' &&
        !computerOwnsKeyboardEvent(event)
      ) {
        event.preventDefault();
        event.stopPropagation();
        handleRequestDiscardLive();
      }
    };
    window.addEventListener('keydown', onBubbleKeyDown);
    return () => window.removeEventListener('keydown', onBubbleKeyDown);
  }, [discardTargetRef, handleRequestDiscardLive, livePhase, rootRef, showingLive]);

  const discardDialogOpen =
    discardTarget !== undefined &&
    (discardTarget.kind === 'live'
      ? liveSession === discardTarget.session
      : detachedEntry === discardTarget.entry);

  // Clear stale discard target if the session ended externally while unconfirmed.
  useEffect(() => {
    if (discardTarget !== undefined && !discardDialogOpen && !discardInFlight) {
      setDiscardTarget(undefined);
    }
  }, [discardDialogOpen, discardInFlight, discardTarget]);

  const detachedSending = detachedEntry?.status === 'sending';
  const active = livePhase !== 'idle';
  const canSend =
    !detachedEntry &&
    (livePhase === 'recording' || livePhase === 'paused') &&
    !isLocalEchoEventId(threadId);
  const blocksSubmit = detachedSending || (active && !canSend);
  const disabled =
    nativeCallBusy ||
    !provider ||
    detachedEntry !== undefined ||
    liveCapture !== undefined ||
    instructionMic !== undefined ||
    voiceAutoSendPending ||
    restoresPending();
  const label = temporarilyUnavailable
    ? t('composer.dictation.temporarilyUnavailable')
    : t('composer.dictation.label');
  const shortcut = temporarilyUnavailable ? undefined : ('dictate' as const);

  const button = available ? (
    <IconTooltip label={label} position="Top" shortcut={shortcut}>
      {(triggerRef) => (
        <IconButton
          ref={triggerRef}
          onPointerDown={() => {
            pendingButtonFocusRef.current = isEditorFocused(editor, rootRef);
          }}
          onPointerLeave={(event: PointerEvent) => {
            if (event.buttons > 0) {
              pendingButtonFocusRef.current = undefined;
            }
          }}
          onPointerCancel={() => {
            pendingButtonFocusRef.current = undefined;
          }}
          onClick={() => {
            start();
          }}
          onMouseDown={keepTextFocus}
          variant="SurfaceVariant"
          size="300"
          radii="300"
          disabled={disabled}
          aria-label={label}
          aria-pressed={active}
          {...shortcutAttributes(shortcut)}
          className={ComposerIconButton}
        >
          <Icon src={Icons.Mic} />
        </IconButton>
      )}
    </IconTooltip>
  ) : null;

  const detachedTargetMismatch = detachedEntry !== undefined && detachedEntry.roomId !== roomId;
  const showCapsule =
    detachedEntry !== undefined ||
    displayPhase !== 'idle' ||
    hasSessionError ||
    Boolean(localNotice);
  const capsule =
    showCapsule || discardTarget !== undefined ? (
      <>
        {showCapsule && (
          <ConnectedDictationCapsule
            displaySession={displaySession}
            detachedEntry={detachedEntry}
            detachedTargetMismatch={detachedTargetMismatch}
            voiceFallbackError={voiceFallbackError}
            localNotice={localNotice}
            sending={detachedEntry !== undefined}
            showingLive={showingLive}
            onCancel={handleRequestDiscardLive}
            onPause={handlePause}
            onResume={handleResume}
            resumeDisabled={nativeCallBusy}
            onFinish={handleFinish}
            onRetry={
              detachedEntry
                ? detachedTargetMismatch
                  ? undefined
                  : detachedEntry.retryAndSend
                : handleRetry
            }
            onVoiceFallback={
              detachedEntry
                ? detachedTargetMismatch
                  ? undefined
                  : detachedEntry.sendAsVoice
                : prepareVoiceUploadItems && appendAttachments
                  ? () => {
                      void handleAttachAsVoice();
                    }
                  : undefined
            }
            voiceFallbackPending={!detachedEntry && voiceFallbackPending}
            onInsertPartial={detachedEntry ? detachedEntry.insertPartial : handleInsertPartial}
            onDiscard={detachedEntry ? handleRequestDiscardDetached : handleRequestDiscardLive}
            onDismissError={handleDismissError}
          />
        )}
        {discardTarget !== undefined && (
          <DiscardCaptureDialog
            kind="dictation"
            open={discardDialogOpen}
            onCancel={handleCancelDiscard}
            onDiscard={handleConfirmDiscard}
          />
        )}
      </>
    ) : null;

  return {
    instructionTranscriber: canStartInstruction() ? provider?.createClient : undefined,
    canStartInstruction,
    available,
    blocksSubmit,
    canSend,
    active,
    disabled,
    label,
    button,
    capsule,
    start,
    getLiveStatus,
    detachForSend,
  };
};
