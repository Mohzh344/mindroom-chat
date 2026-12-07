import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { Editor, Range, type RangeRef } from 'slate';
import { ReactEditor } from 'slate-react';
import { MindroomServerError } from '../../computer/clientSessions';
import { toPlainText } from '../../editor/output';
import { matchesShortcut } from '../../shortcuts/shortcuts';
import { liveCaptureAtom } from '../capture/liveCapture';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { rewrite, type Rewrite } from './api';
import { aiSelection, applyAiText, prepareAiTarget } from './slateAiEdit';
import { useComposerAiServer } from './useComposerAiServer';
import { voiceInstruction } from './voiceInstruction';

export const presets = {
  shorter: 'Make this shorter and more concise while keeping the key meaning.',
  clearer: 'Make this clearer, smoother, and easier to read.',
  bullets: 'Convert this into a concise bulleted list.',
};

type Action = 'fix' | 'custom' | 'voice' | keyof typeof presets;
type Validation = 'targetLimit' | 'instructionLimit' | 'noTarget' | 'uneditable';
type Problem = Validation | 'noSpeech' | 'micError' | 'rewriteError';
type Panel =
  | { kind: 'prompt'; selection: boolean; problem?: Validation }
  | { kind: 'listening' | 'transcribing' | 'rewriting' }
  | { kind: 'error'; problem: Problem; retry?: 'voice' | 'rewrite'; keepOnDisable?: boolean }
  | { kind: 'review'; action: Action; selection: boolean; before: string; after: string };

type Job = {
  request: Rewrite;
  action: Action;
  range: Range;
  selection: boolean;
  batch?: ReturnType<typeof applyAiText>['batch'];
};
type Session = {
  selection: RangeRef | null;
  controller?: AbortController;
  expected?: Editor['children'];
  job?: Job;
  applyVoice?: () => void;
};

export const useComposerAiEdit = ({
  editor,
  roomId,
  ownerKey,
  recipientId,
  hidden,
  autocomplete,
  onOpen,
  transcriber,
  canStartInstruction,
}: {
  editor: Editor;
  roomId: string;
  ownerKey: string;
  recipientId?: string;
  hidden: boolean;
  autocomplete: boolean;
  onOpen?: () => void;
  transcriber?: () => DictationTranscriber;
  canStartInstruction?: () => boolean;
}) => {
  const server = useComposerAiServer(roomId);
  const available = Boolean(server?.status);
  const serverKey = server?.key;
  const store = useStore();
  const liveCapture = useAtomValue(liveCaptureAtom);
  const blocked = hidden || liveCapture !== undefined;
  const [panel, show] = useState<Panel>();
  const [selection, setSelection] = useState<Range | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const active = useRef<Session>(undefined);

  const dispose = useCallback(() => {
    const session = active.current;
    active.current = undefined;
    session?.controller?.abort();
    session?.selection?.unref();
  }, []);
  const clear = useCallback(() => {
    dispose();
    show(undefined);
  }, [dispose]);
  const close = () => {
    clear();
    ReactEditor.focus(editor);
  };
  const onChange = useCallback(() => {
    // Slate flushes changes asynchronously. The exact tree distinguishes our own apply from typing.
    const expected = active.current?.expected;
    if (expected && editor.children !== expected) clear();
    if (!available) return;
    setHasDraft(Boolean(toPlainText(editor.children).trim()));
    const next = aiSelection(editor);
    setSelection((prev) => (prev && next && Range.equals(prev, next) ? prev : next));
  }, [available, clear, editor]);
  useLayoutEffect(() => {
    clear();
    return dispose;
  }, [blocked, clear, dispose, editor, ownerKey, recipientId, roomId, serverKey]);
  useLayoutEffect(onChange, [onChange, ownerKey, roomId]);

  const keepDisabledError = panel?.kind === 'error' && panel.keepOnDisable;
  useLayoutEffect(() => {
    if (!available && !keepDisabledError) clear();
  }, [available, clear, keepDisabledError]);
  const usable = available && !blocked;
  const visiblePanel = blocked
    ? undefined
    : usable
      ? panel
      : keepDisabledError
        ? { ...panel, retry: undefined }
        : undefined;
  const begin = (selectionOnly: boolean) => {
    if (!usable || (selectionOnly && autocomplete)) return undefined;
    const range = aiSelection(editor);
    if (selectionOnly ? !range : !toPlainText(editor.children).trim()) return undefined;
    dispose();
    const session = {
      selection: range ? Editor.rangeRef(editor, range, { affinity: 'inward' }) : null,
    };
    active.current = session;
    return session;
  };
  const open = (selectionOnly = false) => {
    const session = begin(selectionOnly);
    if (!session) return false;
    onOpen?.();
    show({ kind: 'prompt', selection: !!session.selection });
    return true;
  };
  const fail = (problem: Problem, retry?: 'voice' | 'rewrite') =>
    show({ kind: 'error', problem, retry });
  const validation = (problem: Validation) => {
    if (panel?.kind === 'prompt') show({ ...panel, problem });
    else fail(problem);
  };
  const current = (session: Session) =>
    active.current === session && (!session.expected || editor.children === session.expected);
  const start = (session: Session) => {
    session.controller?.abort();
    const controller = new AbortController();
    session.controller = controller;
    session.expected = editor.children;
    return controller.signal;
  };
  const target = (session: Session) => {
    if (!server?.status || !current(session)) return undefined;
    const range = session.selection?.current;
    const plan =
      session.selection && !range
        ? { problem: 'noTarget' as const }
        : prepareAiTarget(editor, range ?? null);
    if (plan.problem) validation(plan.problem);
    else if ([...plan.text.target_text].length > server.status.max_text_chars)
      validation('targetLimit');
    else return plan;
    return undefined;
  };
  const run = async (session: Session, job: Job) => {
    const stillOwnsBatch = () => {
      if (!current(session)) return false;
      if (!job.batch || editor.history.undos.at(-1) === job.batch) return true;
      clear();
      return false;
    };
    if (!server?.status || !stillOwnsBatch()) return;
    session.job = job;
    const signal = start(session);
    ReactEditor.focus(editor);
    show({ kind: 'rewriting' });
    try {
      const result = await rewrite(server.key.sessions, job.request, signal);
      if (signal.aborted || !stillOwnsBatch()) return;
      if (job.batch) editor.undo();
      // Slate flushes onChange later: undo the old result and save the new tree synchronously.
      const applied = applyAiText(editor, job.range, result.text);
      job.batch = applied.batch;
      session.expected = editor.children;
      show({
        kind: 'review',
        action: job.action,
        selection: job.selection,
        before: job.request.target_text,
        after: applied.text,
      });
    } catch (error) {
      if (signal.aborted) return;
      const shouldRevalidate =
        error instanceof MindroomServerError && [403, 404, 503].includes(error.status);
      show({
        kind: 'error',
        problem: 'rewriteError',
        retry: 'rewrite',
        keepOnDisable: shouldRevalidate,
      });
      if (shouldRevalidate) server.revalidate();
    }
  };
  const submit = (session: Session, action: Action, instruction?: string) => {
    if (!server?.status) return;
    const plan = target(session);
    if (!plan) return;
    if (instruction && [...instruction].length > server.status.max_instruction_chars) {
      validation('instructionLimit');
      return;
    }
    const selection = !!session.selection;
    // The job owns the original plain Range; it must not follow the rewrite's mutations.
    session.selection?.unref();
    session.selection = null;
    void run(session, {
      ...plan,
      action,
      selection,
      request: {
        ...plan.text,
        room_id: server.key.roomId,
        ...(instruction ? { mode: 'prompt', instruction } : { mode: 'fix' }),
      },
    });
  };
  const speak = (session: Session) => {
    if (!transcriber || !target(session)) return;
    if (canStartInstruction?.() === false) {
      fail('micError', 'voice');
      return;
    }
    const signal = start(session);
    const voice = voiceInstruction(store, transcriber(), roomId, signal, () =>
      show({ kind: 'transcribing' })
    );
    if (!voice) {
      fail('micError', 'voice');
      return;
    }
    session.applyVoice = voice.apply;
    show({ kind: 'listening' });
    void voice.instruction.then(
      (instruction) => {
        if (signal.aborted || !current(session)) return;
        if (instruction === undefined) clear();
        else if (instruction) submit(session, 'voice', instruction);
        else fail('noSpeech', 'voice');
      },
      () => {
        if (!signal.aborted) fail('micError', 'voice');
      }
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !event.repeat &&
      matchesShortcut(event, 'aiEdit') &&
      event.currentTarget.contains(document.activeElement) &&
      open()
    ) {
      event.preventDefault();
      event.stopPropagation();
    } else if (visiblePanel && event.key === 'Escape' && !autocomplete) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  return {
    panel: visiblePanel,
    selection: usable && !autocomplete && !panel ? selection : null,
    showButton: usable && hasDraft,
    showVoice: !!transcriber,
    open,
    close,
    clear,
    onChange,
    onKeyDown,
    submit: (action: Action, instruction?: string) => {
      const session = active.current ?? begin(true);
      if (session) submit(session, action, instruction);
    },
    speak: () => {
      const session = active.current ?? begin(true);
      if (session) speak(session);
    },
    applyVoice: () => active.current?.applyVoice?.(),
    retry: () => {
      const session = active.current;
      if (!session) return;
      if (panel?.kind === 'error' && panel.retry === 'voice') speak(session);
      else if (session.job) void run(session, session.job);
    },
    undo: () => {
      const session = active.current;
      const batch = session?.job?.batch;
      if (session && batch && current(session) && editor.history.undos.at(-1) === batch)
        editor.undo();
      close();
    },
  };
};
